// @effect-diagnostics nodeBuiltinImport:off - a plain Node script, so it runs before `vp i` too.
// Fork add-on(core): applies fork/addons.config.json to the registries' generated regions and
// to FORK_ADDONS, writes the landing page's add-on table from fork/addons.json, or verifies the
// manifest read-only with `--verify`. Run `node scripts/fork-addons.ts` after changing the config
// or the manifest, then rebuild. See docs/internals/fork-add-ons.md.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import {
  CAPABILITIES_PATH,
  markerIds,
  readManifest,
  README_PATH,
  readRequestedAddOns,
  resolveAddOns,
  ROOT,
  selectionBlockers,
  selectRegions,
  verifyManifest,
  withAddOnTable,
  withForkAddOns,
} from "./lib/fork-addons.ts";

const USAGE = `Usage: node scripts/fork-addons.ts
       node scripts/fork-addons.ts --verify [--base <ref>] [--overlap <range>]`;

const args = process.argv.slice(2);
let verify = false;
let base: string | undefined;
let overlapRange: string | undefined;

while (args.length > 0) {
  const arg = args.shift()!;
  if (arg === "--help" || arg === "-h") {
    console.log(USAGE);
    process.exit(0);
  } else if (arg === "--verify" && !verify) {
    verify = true;
  } else if (arg === "--base" && base === undefined) {
    base = args.shift();
    if (!base || base.startsWith("-")) {
      console.error(`--base requires a git ref.\n${USAGE}`);
      process.exit(2);
    }
  } else if (arg === "--overlap" && overlapRange === undefined) {
    overlapRange = args.shift();
    if (!overlapRange || overlapRange.startsWith("-")) {
      console.error(`--overlap requires a git range or commit.\n${USAGE}`);
      process.exit(2);
    }
  } else {
    console.error(`Unknown argument: ${arg}\n${USAGE}`);
    process.exit(2);
  }
}

if (!verify && (base !== undefined || overlapRange !== undefined)) {
  console.error(`--base and --overlap are only valid with --verify.\n${USAGE}`);
  process.exit(2);
}

if (verify) {
  const result = verifyManifest({
    ...(base === undefined ? {} : { base }),
    ...(overlapRange === undefined ? {} : { overlapRange }),
  });

  console.log(`Manifest verification against merge-base ${result.mergeBase.slice(0, 12)}:`);

  if (result.unlistedAddedFiles.length > 0) {
    console.error(
      `\nUnlisted fork-owned files (${result.unlistedAddedFiles.length}):\n${result.unlistedAddedFiles.map((file) => `  ${file}`).join("\n")}`,
    );
  }
  if (result.duplicateOwners.length > 0) {
    console.error(
      `\nFiles listed in multiple add-ons (${result.duplicateOwners.length}):\n${result.duplicateOwners.map(({ file, owners }) => `  ${file}: ${owners.join(", ")}`).join("\n")}`,
    );
  }
  if (result.missingFiles.length > 0) {
    console.error(
      `\nManifest files missing on disk (${result.missingFiles.length}):\n${result.missingFiles.map(({ file, source }) => `  ${file} (${source})`).join("\n")}`,
    );
  }
  if (result.unknownMarkers.length > 0) {
    console.error(
      `\nUnknown Fork add-on markers (${result.unknownMarkers.length}):\n${result.unknownMarkers.map(({ file, line, id }) => `  ${file}:${line} names unknown add-on "${id}"`).join("\n")}`,
    );
  }
  if (result.unmarkedModifiedFiles.length > 0) {
    console.error(
      `\nModified upstream files with no Fork add-on marker or unmarkedUpstreamEdits entry (${result.unmarkedModifiedFiles.length}):\n${result.unmarkedModifiedFiles.map((file) => `  ${file}`).join("\n")}`,
    );
  }

  if (result.ok) {
    console.log("  OK: all manifest ownership, existence, and marker checks passed.");
  }

  const rangeLabel = result.overlapRange ?? "unavailable";
  if (result.upstreamFixOverlaps.length === 0) {
    console.log(`\nUpstream fix overlap (${rangeLabel}): none.`);
  } else {
    console.log(
      `\nUpstream fix overlap (${rangeLabel}) — review for retirement (${result.upstreamFixOverlaps.length}):`,
    );
    for (const overlap of result.upstreamFixOverlaps) {
      console.log(`  ${overlap.id} (${overlap.title})`);
      console.log(`    files: ${overlap.files.join(", ")}`);
      console.log(`    upstream note: ${overlap.upstream}`);
    }
  }

  process.exit(result.ok ? 0 : 1);
}

const read = (path: string) => NodeFS.readFileSync(NodePath.join(ROOT, path), "utf8");

const manifest = readManifest();
const included = resolveAddOns(manifest, readRequestedAddOns());
const blockers = selectionBlockers(manifest, included, read);
if (blockers.length > 0) {
  console.error(
    `Nothing written. These add-ons cannot be left out yet:\n${blockers.map((line) => `  ${line}`).join("\n")}`,
  );
  process.exit(1);
}

const known = new Set(manifest.addons.map(({ id }) => id));
const registries = [...new Set(manifest.extensionPoints.map(({ registry }) => registry))];
const unknown = registries.flatMap((file) =>
  read(file)
    .split("\n")
    .flatMap((line, index) =>
      markerIds(line)
        .filter((id) => !known.has(id))
        .map((id) => `  ${file}:${index + 1} names unknown add-on "${id}"`),
    ),
);
if (unknown.length > 0) {
  console.error(`Nothing written. Fix these markers first:\n${unknown.join("\n")}`);
  process.exit(1);
}

let changed = 0;
for (const file of registries) {
  const before = read(file);
  const selected = selectRegions(before, included, "comment");
  const after =
    file === CAPABILITIES_PATH ? withForkAddOns(selected, manifest, included) : selected;
  if (after === before) continue;
  NodeFS.writeFileSync(NodePath.join(ROOT, file), after);
  changed += 1;
  console.log(`updated ${file}`);
}
// The landing page lists every add-on, whatever this build includes.
const readme = read(README_PATH);
const readmeWithTable = withAddOnTable(readme, manifest);
if (readmeWithTable !== readme) {
  NodeFS.writeFileSync(NodePath.join(ROOT, README_PATH), readmeWithTable);
  changed += 1;
  console.log(`updated ${README_PATH}`);
}
console.log(`${included.size} add-ons including core; ${changed} files changed.`);
