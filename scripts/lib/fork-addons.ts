// Fork add-on(core): reads fork/addons.json and the build's add-on selection, filters the
// registries' generated regions, and verifies the manifest against the checkout. Used by
// scripts/fork-addons.ts and scripts/fork-addons-export.ts.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

export const ROOT = NodePath.resolve(import.meta.dirname, "..", "..");
export const MANIFEST_PATH = "fork/addons.json";
export const CONFIG_PATH = "fork/addons.config.json";
/** Keeps every entry in every build: the migrator skips ids below the highest one run. */
export const MIGRATIONS_REGISTRY = "apps/server/src/persistence/ForkMigrations.ts";

const REGION_BEGIN = "fork-addons:begin";
const REGION_END = "fork-addons:end";
/** A region the export filters but the in-tree build keeps whole (contracts, settings). */
const EXPORT_ONLY = "export only";
const OFF = "// fork-addons:off ";
const MARKER = /Fork add-on\(([^)]*)\)/g;
export const CAPABILITIES_PATH = "packages/contracts/src/forkCapabilities.ts";
/** The public landing page, whose add-on table is written from the manifest. */
export const README_PATH = ".github/README.md";
const README_TABLE =
  /(<!-- fork-addons:table:begin -->\n\n)[\s\S]*?(\n\n<!-- fork-addons:table:end -->)/;
const FORK_ADDONS = /export const FORK_ADDONS = \[[^\]]*\] as const;/;
/** A multi-line import or export whose every name was dropped. */
const EMPTY_SPECIFIERS = /^[ \t]*(?:import|export)(?: type)? \{\n[ \t]*\} from [^\n]*\n/gm;
const TRANSLATION_CATALOG = /^apps\/(?:web|mobile)\/src\/i18n\/translations\/.+\.json$/;

export interface AddOn {
  readonly id: string;
  readonly tier: string;
  readonly title: string;
  readonly summary: string;
  /** What upstream has for the same need today. */
  readonly upstream: string;
  readonly dependsOn: ReadonlyArray<string>;
  readonly files: ReadonlyArray<string>;
  readonly tests?: ReadonlyArray<string>;
  readonly hooks: ReadonlyArray<string>;
  readonly unmarkedUpstreamEdits?: Readonly<Record<string, string>>;
  readonly upstreamDeletions?: ReadonlyArray<{ readonly file: string; readonly line: string }>;
}

export interface Manifest {
  readonly extensionPoints: ReadonlyArray<{
    readonly name: string;
    readonly registry: string;
    readonly addons: ReadonlyArray<string>;
  }>;
  readonly addons: ReadonlyArray<AddOn>;
}

const readJson = (path: string): unknown =>
  JSON.parse(NodeFS.readFileSync(NodePath.join(ROOT, path), "utf8"));

export const readManifest = () => readJson(MANIFEST_PATH) as Manifest;

/** The ids fork/addons.config.json asks for: "all", or a list. */
export function readRequestedAddOns(): "all" | ReadonlyArray<string> {
  const config = readJson(CONFIG_PATH);
  const addons =
    typeof config === "object" && config !== null && "addons" in config ? config.addons : null;
  if (addons === "all") return "all";
  if (Array.isArray(addons) && addons.every((id) => typeof id === "string")) return addons;
  throw new Error(`${CONFIG_PATH}: "addons" must be "all" or a list of add-on ids.`);
}

/** core, the requested add-ons, and everything they depend on. Unknown ids are an error. */
export function resolveAddOns(
  manifest: Manifest,
  requested: "all" | ReadonlyArray<string>,
): ReadonlySet<string> {
  const byId = new Map(manifest.addons.map((addOn) => [addOn.id, addOn]));
  const ids = requested === "all" ? [...byId.keys()] : requested;
  const unknown = ids.filter((id) => !byId.has(id));
  if (unknown.length > 0) {
    throw new Error(`Unknown add-on ids: ${unknown.join(", ")}. The ids are in ${MANIFEST_PATH}.`);
  }
  const selected = new Set<string>();
  const add = (id: string) => {
    if (selected.has(id)) return;
    selected.add(id);
    for (const dependency of byId.get(id)?.dependsOn ?? []) add(dependency);
  };
  add("core");
  for (const id of ids) add(id);
  return selected;
}

/** The ids in manifest order, each after the add-ons it depends on. */
export function dependencyOrder(manifest: Manifest, ids: ReadonlySet<string>): string[] {
  const byId = new Map(manifest.addons.map((addOn) => [addOn.id, addOn]));
  const order: string[] = [];
  const seen = new Set<string>();
  const visit = (id: string) => {
    if (seen.has(id) || !ids.has(id)) return;
    seen.add(id);
    for (const dependency of byId.get(id)?.dependsOn ?? []) visit(dependency);
    order.push(id);
  };
  for (const addOn of manifest.addons) visit(addOn.id);
  return order;
}

/** forkCapabilities.ts with FORK_ADDONS listing the included ids, laid out as the formatter would. */
export function withForkAddOns(text: string, manifest: Manifest, included: ReadonlySet<string>) {
  if (!FORK_ADDONS.test(text)) throw new Error(`${CAPABILITIES_PATH} has no FORK_ADDONS array.`);
  const items = manifest.addons
    .filter(({ id }) => included.has(id))
    .map(({ id }) => JSON.stringify(id));
  const oneLine = `export const FORK_ADDONS = [${items.join(", ")}] as const;`;
  const array =
    oneLine.length <= 100
      ? oneLine
      : `export const FORK_ADDONS = [\n${items.map((item) => `  ${item},\n`).join("")}] as const;`;
  return text.replace(FORK_ADDONS, () => array);
}

export const markerIds = (line: string) =>
  [...line.matchAll(MARKER)].flatMap((match) => (match[1] ?? "").split(",").map((id) => id.trim()));

export const hasRegions = (text: string) => text.includes(REGION_BEGIN);

/**
 * Applies a selection to a registry's regions. A marked line stays when any of its ids is
 * included; otherwise it is commented out with a fixed prefix ("comment", in tree, so the marker
 * count never changes) or removed ("drop", for the export). Comment lines directly above a
 * marked line go with it. Lines a previous run commented out are restored first.
 */
export function selectRegions(
  text: string,
  included: ReadonlySet<string>,
  mode: "comment" | "drop",
): string {
  const out: string[] = [];
  let region: "none" | "toggled" | "exportOnly" = "none";
  let pending: string[] = [];
  const emit = (lines: ReadonlyArray<string>, keep: boolean) => {
    for (const line of lines) {
      if (keep) out.push(line);
      else if (mode === "comment") {
        const body = line.trimStart();
        out.push(line.slice(0, line.length - body.length) + OFF + body);
      }
    }
  };
  for (const raw of text.split("\n")) {
    if (raw.includes(REGION_BEGIN) || raw.includes(REGION_END)) {
      emit(pending, true);
      pending = [];
      region = raw.includes(REGION_END)
        ? "none"
        : raw.includes(EXPORT_ONLY)
          ? "exportOnly"
          : "toggled";
      out.push(raw);
      continue;
    }
    const body = raw.trimStart();
    const line = body.startsWith(OFF)
      ? raw.slice(0, raw.length - body.length) + body.slice(OFF.length)
      : raw;
    const filtered = region === "toggled" || (region === "exportOnly" && mode === "drop");
    const ids = filtered ? markerIds(line) : [];
    if (ids.length > 0) {
      const keep = ids.some((id) => included.has(id));
      emit(pending, keep);
      emit([line], keep);
      pending = [];
    } else if (filtered && /^\s*(\/\/|\/\*|\*)/.test(line)) {
      pending.push(line);
    } else {
      emit(pending, true);
      emit([line], true);
      pending = [];
    }
  }
  emit(pending, true);
  const result = out.join("\n");
  return mode === "drop" ? result.replace(EMPTY_SPECIFIERS, "") : result;
}

/**
 * Why each left-out add-on cannot be left out by the registries alone: an upstream file still
 * calls it, or a registry without a generated region still registers it.
 */
export function selectionBlockers(
  manifest: Manifest,
  included: ReadonlySet<string>,
  readFile: (path: string) => string,
): string[] {
  const blockers: string[] = [];
  const unfiltered = manifest.extensionPoints.filter(
    ({ registry }) => registry !== MIGRATIONS_REGISTRY && !hasRegions(readFile(registry)),
  );
  for (const addOn of manifest.addons) {
    if (included.has(addOn.id)) continue;
    const where = [
      ...addOn.hooks.map((file) => `hook in ${file}`),
      ...Object.keys(addOn.unmarkedUpstreamEdits ?? {}).map((file) => `unmarked edit to ${file}`),
      ...(addOn.upstreamDeletions ?? []).map(({ file }) => `deleted line in ${file}`),
      ...unfiltered
        .filter(({ addons }) => addons.includes(addOn.id))
        .map(({ registry }) => `registered in ${registry}, which has no generated region`),
    ];
    for (const reason of new Set(where)) blockers.push(`${addOn.id}: ${reason}`);
  }
  return blockers;
}

/** GitHub's anchor for a heading: lowercase, punctuation dropped, spaces to hyphens. */
const headingAnchor = (heading: string) =>
  heading
    .toLowerCase()
    .replace(/[^a-z0-9 -]/g, "")
    .replace(/ /g, "-");

/**
 * The landing page with its add-on table rewritten from the manifest, one row per add-on in
 * manifest order, so the table cannot drift from it. A title links to its section when the
 * page has a `###` heading of the same name. Columns are padded the way the formatter pads them.
 */
export const withAddOnTable = (readme: string, manifest: Manifest): string => {
  const headings = new Set(
    readme.split("\n").flatMap((line) => (line.startsWith("### ") ? [line.slice(4).trim()] : [])),
  );
  const rows = [
    ["Id", "Tier", "Add-on", "What it does", "Upstream T3 Code today"],
    ...manifest.addons.map(({ id, tier, title, summary, upstream }) => [
      `\`${id}\``,
      tier,
      headings.has(title) ? `[${title}](#${headingAnchor(title)})` : title,
      summary.replace(/\|/g, "\\|"),
      upstream.replace(/\|/g, "\\|"),
    ]),
  ];
  const widths = rows[0]!.map((_, column) => Math.max(...rows.map((row) => row[column]!.length)));
  const line = (cells: ReadonlyArray<string>) =>
    `| ${cells.map((cell, column) => cell.padEnd(widths[column]!)).join(" | ")} |`;
  const table = [
    line(rows[0]!),
    line(widths.map((width) => "-".repeat(width))),
    ...rows.slice(1).map(line),
  ].join("\n");
  return readme.replace(README_TABLE, (_, begin: string, end: string) => `${begin}${table}${end}`);
};

export interface UpstreamOverlap {
  readonly id: string;
  readonly title: string;
  readonly upstream: string;
  readonly files: ReadonlyArray<string>;
}

export interface UnknownMarker {
  readonly file: string;
  readonly line: number;
  readonly id: string;
}

export interface DuplicateFileOwner {
  readonly file: string;
  readonly owners: ReadonlyArray<string>;
}

export interface MissingManifestFile {
  readonly file: string;
  readonly source: string;
}

export interface VerifyManifestOptions {
  readonly root?: string;
  readonly manifest?: Manifest;
  /** Upstream ref or commit to compare against (default: "upstream/main"). */
  readonly base?: string;
  /** Git commit range ("a..b") or start ref for the upstream fix-overlap report. */
  readonly overlapRange?: string;
}

export interface VerifyManifestResult {
  readonly ok: boolean;
  readonly mergeBase: string;
  readonly unlistedAddedFiles: ReadonlyArray<string>;
  readonly duplicateOwners: ReadonlyArray<DuplicateFileOwner>;
  readonly missingFiles: ReadonlyArray<MissingManifestFile>;
  readonly unknownMarkers: ReadonlyArray<UnknownMarker>;
  readonly unmarkedModifiedFiles: ReadonlyArray<string>;
  readonly overlapRange: string | null;
  readonly upstreamFixOverlaps: ReadonlyArray<UpstreamOverlap>;
}

/** Fix-tier add-ons whose hooked files intersect `changedFiles`, in manifest order. */
export function findUpstreamFixOverlaps(
  manifest: Manifest,
  changedFiles: ReadonlyIterable<string>,
): UpstreamOverlap[] {
  const changed = new Set(changedFiles);
  const overlaps: UpstreamOverlap[] = [];
  for (const addOn of manifest.addons) {
    if (addOn.tier !== "fix") continue;
    const files = addOn.hooks.filter((hook) => changed.has(hook));
    if (files.length > 0) {
      overlaps.push({
        id: addOn.id,
        title: addOn.title,
        upstream: addOn.upstream,
        files,
      });
    }
  }
  return overlaps;
}

function runGit(args: ReadonlyArray<string>, cwd: string): string | null {
  const result = NodeChildProcess.spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  if (result.error || result.status !== 0) return null;
  return result.stdout;
}

function requireGit(args: ReadonlyArray<string>, cwd: string): string {
  const result = NodeChildProcess.spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed:\n${result.stderr.trim()}`);
  }
  return result.stdout;
}

function resolveOverlapRange(
  root: string,
  mergeBase: string,
  upstreamCommit: string | null,
  requested?: string,
): string | null {
  if (requested !== undefined) {
    return requested.includes("..") ? requested : `${requested}..${upstreamCommit ?? mergeBase}`;
  }
  if (upstreamCommit !== null && upstreamCommit !== mergeBase) {
    return `${mergeBase.slice(0, 12)}..${upstreamCommit.slice(0, 12)}`;
  }
  // Fork is caught up with upstream: inspect the most recent upstream merge on first-parent history.
  const merges = runGit(["log", "--first-parent", "--merges", "-n", "25", "--format=%P", "HEAD"], root);
  if (merges !== null) {
    for (const line of merges.split("\n")) {
      const parents = line.trim().split(/\s+/).filter(Boolean);
      if (parents.length < 2) continue;
      const [firstParent, secondParent] = parents;
      if (!firstParent || !secondParent) continue;
      if (runGit(["merge-base", "--is-ancestor", secondParent, mergeBase], root) === null) continue;
      const prevBase = runGit(["merge-base", firstParent, secondParent], root)?.trim();
      if (prevBase && prevBase !== secondParent) {
        return `${prevBase.slice(0, 12)}..${secondParent.slice(0, 12)}`;
      }
    }
  }
  const recent = runGit(["rev-list", "-n", "20", mergeBase], root)
    ?.trim()
    .split("\n")
    .filter(Boolean);
  if (recent && recent.length > 1) {
    return `${recent.at(-1)!.slice(0, 12)}..${mergeBase.slice(0, 12)}`;
  }
  return null;
}

/**
 * Read-only governance verification of `fork/addons.json` against the git checkout:
 * 1. Every fork-owned added file (outside `fork/`) is listed in exactly one add-on's `files`/`tests`.
 * 2. Every file listed in `fork/addons.json` exists on disk.
 * 3. Zero unknown `Fork add-on(<id>)` markers in modified upstream files or registries.
 * 4. Every modified upstream non-binary/non-translation file has at least one `Fork add-on(...)`
 *    marker or is listed in `unmarkedUpstreamEdits`.
 * 5. Upstream fix overlap report for a merge range or recent upstream commits.
 */
export function verifyManifest(options: VerifyManifestOptions = {}): VerifyManifestResult {
  const root = options.root ?? ROOT;
  const manifest =
    options.manifest ??
    (JSON.parse(NodeFS.readFileSync(NodePath.join(root, MANIFEST_PATH), "utf8")) as Manifest);
  const upstreamRef = options.base ?? "upstream/main";
  const mergeBase = requireGit(["merge-base", "HEAD", upstreamRef], root).trim();
  const upstreamCommit =
    runGit(["rev-parse", "--verify", `${upstreamRef}^{commit}`], root)?.trim() ?? null;

  const ownersByFile = new Map<string, string[]>();
  const recordOwner = (file: string, id: string) => {
    const existing = ownersByFile.get(file);
    if (existing) existing.push(id);
    else ownersByFile.set(file, [id]);
  };
  for (const addOn of manifest.addons) {
    for (const file of [...addOn.files, ...(addOn.tests ?? [])]) {
      recordOwner(file, addOn.id);
    }
  }

  const duplicateOwners: DuplicateFileOwner[] = [...ownersByFile.entries()]
    .filter(([, owners]) => owners.length > 1)
    .map(([file, owners]) => ({ file, owners }))
    .sort((a, b) => a.file.localeCompare(b.file));

  const addedFiles = requireGit(
    ["diff", "--name-only", "-z", "--no-renames", "--diff-filter=A", mergeBase],
    root,
  )
    .split("\0")
    .filter(Boolean);
  const unlistedAddedFiles = addedFiles
    .filter((file) => !file.startsWith("fork/") && !ownersByFile.has(file))
    .sort();

  const missingFiles: MissingManifestFile[] = [];
  const checkExists = (file: string, source: string) => {
    if (!NodeFS.existsSync(NodePath.join(root, file))) {
      missingFiles.push({ file, source });
    }
  };
  for (const addOn of manifest.addons) {
    for (const file of addOn.files) checkExists(file, `${addOn.id}.files`);
    for (const file of addOn.tests ?? []) checkExists(file, `${addOn.id}.tests`);
    for (const file of addOn.hooks) checkExists(file, `${addOn.id}.hooks`);
    for (const file of Object.keys(addOn.unmarkedUpstreamEdits ?? {})) {
      checkExists(file, `${addOn.id}.unmarkedUpstreamEdits`);
    }
  }
  for (const point of manifest.extensionPoints) {
    checkExists(point.registry, `extensionPoints(${point.name})`);
  }

  const modifiedFiles = requireGit(
    ["diff", "--name-only", "-z", "--no-renames", "--diff-filter=M", mergeBase],
    root,
  )
    .split("\0")
    .filter(Boolean);
  const knownIds = new Set(manifest.addons.map(({ id }) => id));
  const unmarkedAllowed = new Set(
    manifest.addons.flatMap((addOn) => Object.keys(addOn.unmarkedUpstreamEdits ?? {})),
  );
  const registries = manifest.extensionPoints.map(({ registry }) => registry);

  const fileCache = new Map<string, string | null>();
  const readUtf8NonBinary = (file: string): string | null => {
    if (fileCache.has(file)) return fileCache.get(file)!;
    const fullPath = NodePath.join(root, file);
    if (!NodeFS.existsSync(fullPath)) {
      fileCache.set(file, null);
      return null;
    }
    const content = NodeFS.readFileSync(fullPath);
    if (content.includes(0)) {
      fileCache.set(file, null);
      return null;
    }
    const text = content.toString("utf8");
    fileCache.set(file, text);
    return text;
  };

  const unknownMarkers: UnknownMarker[] = [];
  for (const file of [...new Set([...registries, ...modifiedFiles])].sort()) {
    const text = readUtf8NonBinary(file);
    if (text === null) continue;
    text.split("\n").forEach((line, index) => {
      for (const id of markerIds(line)) {
        if (!knownIds.has(id)) {
          unknownMarkers.push({ file, line: index + 1, id });
        }
      }
    });
  }

  const unmarkedModifiedFiles: string[] = [];
  for (const file of [...modifiedFiles].sort()) {
    if (TRANSLATION_CATALOG.test(file) || unmarkedAllowed.has(file)) continue;
    const text = readUtf8NonBinary(file);
    if (text === null) continue;
    const hasMarker = text.split("\n").some((line) => markerIds(line).some((id) => id.length > 0));
    if (!hasMarker) unmarkedModifiedFiles.push(file);
  }

  const overlapRange = resolveOverlapRange(root, mergeBase, upstreamCommit, options.overlapRange);
  let upstreamFixOverlaps: UpstreamOverlap[] = [];
  if (overlapRange !== null) {
    const diffOut = runGit(["diff", "--name-only", "-z", overlapRange], root);
    if (diffOut !== null) {
      upstreamFixOverlaps = findUpstreamFixOverlaps(manifest, diffOut.split("\0").filter(Boolean));
    }
  }

  const ok =
    unlistedAddedFiles.length === 0 &&
    duplicateOwners.length === 0 &&
    missingFiles.length === 0 &&
    unknownMarkers.length === 0 &&
    unmarkedModifiedFiles.length === 0;

  return {
    ok,
    mergeBase,
    unlistedAddedFiles,
    duplicateOwners,
    missingFiles,
    unknownMarkers,
    unmarkedModifiedFiles,
    overlapRange,
    upstreamFixOverlaps,
  };
}
