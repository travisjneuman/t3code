// oxlint-disable effecttsgo/node-builtin-import -- Pure Node/git merge helpers invoked before LLM fallback.
// Fork add-on(upstream-sync): deterministic pre-LLM merge conflict auto-resolvers,
// compact conflict context pack builder, and workspace install hash cache.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

const FORK_MARKER = "Fork add-on";
const GIT_MAX_BUFFER = 64 * 1024 * 1024;
const TRANSLATION_CATALOG_PATTERN =
  /^apps\/(?:web|mobile|desktop)\/src\/i18n\/translations\/[^/]+\.json$/u;
const PACKAGE_JSON_PATTERN = /(?:^|\/)package\.json$/u;
const GENERATED_ROUTE_TREE_PATH = "apps/web/src/routeTree.gen.ts";
const KNIP_CONFIG_PATH = "knip.jsonc";

const CONFLICT_HUNK_CONTEXT_LINES = 15;
const CONFLICT_HUNK_MAX_LINES_PER_FILE = 60;
const UPSTREAM_LOG_MAX_LINES = 20;
const HEAD_MARKER_MAX_LINES = 60;
const CONTEXT_PACK_MAX_CHARS = 16_000;

export const INSTALL_HASH_FILE = "node_modules/.t3-install-hash";

interface GitRunResult {
  readonly stdout: string;
  readonly exitCode: number;
}

function runGit(repo: string, args: ReadonlyArray<string>): Promise<GitRunResult> {
  return new Promise((resolve) => {
    NodeChildProcess.execFile(
      "git",
      args,
      {
        cwd: repo,
        maxBuffer: GIT_MAX_BUFFER,
        encoding: "utf8",
        env: {
          ...process.env,
          GIT_TERMINAL_PROMPT: "0",
          GCM_INTERACTIVE: "Never",
        },
      },
      (error, stdout) => {
        if (!error) {
          resolve({ stdout, exitCode: 0 });
          return;
        }
        const code =
          typeof error.code === "number" && Number.isInteger(error.code) ? error.code : 1;
        resolve({ stdout: typeof stdout === "string" ? stdout : "", exitCode: code });
      },
    );
  });
}

async function readGitStage(
  repo: string,
  stage: 1 | 2 | 3,
  filePath: string,
): Promise<string | null> {
  const result = await runGit(repo, ["show", `:${stage}:${filePath}`]);
  return result.exitCode === 0 ? result.stdout : null;
}

function normalizePosixPath(filePath: string): string {
  return filePath.replaceAll("\\", "/");
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function deepEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== typeof b || a === null || b === null) return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    for (let index = 0; index < a.length; index += 1) {
      if (!deepEqual(a[index], b[index])) return false;
    }
    return true;
  }
  if (typeof a === "object" && typeof b === "object") {
    const aObj = a as Record<string, unknown>;
    const bObj = b as Record<string, unknown>;
    const aKeys = Object.keys(aObj);
    const bKeys = Object.keys(bObj);
    if (aKeys.length !== bKeys.length) return false;
    for (const key of aKeys) {
      if (!Object.hasOwn(bObj, key) || !deepEqual(aObj[key], bObj[key])) return false;
    }
    return true;
  }
  return false;
}

function parseJsonObject(text: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(text);
    return isPlainObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export function isTranslationCatalogPath(filePath: string): boolean {
  return TRANSLATION_CATALOG_PATTERN.test(normalizePosixPath(filePath));
}

export function isPackageJsonPath(filePath: string): boolean {
  return PACKAGE_JSON_PATTERN.test(normalizePosixPath(filePath));
}

function mergeTranslationObjects(
  base: Record<string, unknown>,
  ours: Record<string, unknown>,
  theirs: Record<string, unknown>,
): Record<string, unknown> {
  const merged: Record<string, unknown> = {};
  for (const key of Object.keys(theirs)) {
    const theirsValue = theirs[key];
    const oursValue = Object.hasOwn(ours, key) ? ours[key] : undefined;
    const baseValue = Object.hasOwn(base, key) ? base[key] : undefined;
    if (isPlainObject(theirsValue) && isPlainObject(oursValue)) {
      merged[key] = mergeTranslationObjects(
        isPlainObject(baseValue) ? baseValue : {},
        oursValue,
        theirsValue,
      );
    } else {
      // Upstream text always wins on upstream keys.
      merged[key] = theirsValue;
    }
  }
  for (const key of Object.keys(ours)) {
    if (Object.hasOwn(theirs, key)) continue;
    // Fork-only key (absent in base and theirs): preserve.
    // Upstream-deleted key (present in base, absent in theirs): omit.
    if (!Object.hasOwn(base, key)) {
      merged[key] = ours[key];
    }
  }
  return merged;
}

/**
 * 3-way key-level JSON merge for i18n translation catalogs.
 * Upstream wins on upstream keys; upstream deletions are respected; fork-only keys are preserved.
 */
export function mergeTranslationCatalogJson(
  baseText: string | null,
  oursText: string | null,
  theirsText: string | null,
): string | null {
  if (oursText === null || theirsText === null) return null;
  const ours = parseJsonObject(oursText);
  const theirs = parseJsonObject(theirsText);
  const base = baseText === null ? {} : parseJsonObject(baseText);
  if (ours === null || theirs === null || base === null) return null;
  const merged = mergeTranslationObjects(base, ours, theirs);
  return `${JSON.stringify(merged, null, 2)}\n`;
}

function mergeJsonObjects3Way(
  base: Record<string, unknown>,
  ours: Record<string, unknown>,
  theirs: Record<string, unknown>,
): Record<string, unknown> | null {
  const merged: Record<string, unknown> = {};

  for (const key of Object.keys(theirs)) {
    const inBase = Object.hasOwn(base, key);
    const inOurs = Object.hasOwn(ours, key);
    const baseValue = inBase ? base[key] : undefined;
    const oursValue = inOurs ? ours[key] : undefined;
    const theirsValue = theirs[key];

    if (inOurs) {
      if (deepEqual(oursValue, theirsValue)) {
        merged[key] = theirsValue;
      } else if (inBase && deepEqual(oursValue, baseValue)) {
        merged[key] = theirsValue;
      } else if (inBase && deepEqual(theirsValue, baseValue)) {
        merged[key] = oursValue;
      } else if (isPlainObject(oursValue) && isPlainObject(theirsValue)) {
        const child = mergeJsonObjects3Way(
          inBase && isPlainObject(baseValue) ? baseValue : {},
          oursValue,
          theirsValue,
        );
        if (child === null) return null;
        merged[key] = child;
      } else {
        // True same-leaf or array collision where both sides diverged.
        return null;
      }
    } else if (inBase) {
      // Ours deleted this key; safe only if theirs left it unchanged.
      if (!deepEqual(theirsValue, baseValue)) return null;
    } else {
      merged[key] = theirsValue;
    }
  }

  for (const key of Object.keys(ours)) {
    if (Object.hasOwn(theirs, key)) continue;
    const inBase = Object.hasOwn(base, key);
    if (inBase) {
      // Theirs deleted this key; safe only if ours left it unchanged.
      if (!deepEqual(ours[key], base[key])) return null;
    } else {
      // Fork-only script, export, or dependency.
      merged[key] = ours[key];
    }
  }

  return merged;
}

/**
 * 3-way recursive object merge for package.json files.
 * Returns null on any true same-leaf or array collision so the LLM resolves it.
 */
export function mergePackageJson(
  baseText: string | null,
  oursText: string | null,
  theirsText: string | null,
): string | null {
  if (oursText === null || theirsText === null) return null;
  const ours = parseJsonObject(oursText);
  const theirs = parseJsonObject(theirsText);
  const base = baseText === null ? {} : parseJsonObject(baseText);
  if (ours === null || theirs === null || base === null) return null;
  const merged = mergeJsonObjects3Way(base, ours, theirs);
  return merged === null ? null : `${JSON.stringify(merged, null, 2)}\n`;
}

interface JsoncArraySpan {
  readonly path: string;
  readonly openLine: number;
  readonly closeLine: number;
}

interface JsoncPropertyLine {
  readonly objectPath: string;
  readonly key: string;
  readonly line: number;
}

interface JsoncLineInfo {
  readonly containerKind: "object" | "array" | "root";
  readonly containerPath: string;
  readonly isStandaloneComment: boolean;
  readonly propertyKey: string | null;
}

interface JsoncScan {
  readonly balanced: boolean;
  readonly lines: ReadonlyArray<JsoncLineInfo>;
  readonly arrays: ReadonlyArray<JsoncArraySpan>;
  readonly properties: ReadonlyArray<JsoncPropertyLine>;
}

interface JsoncFrame {
  readonly kind: "object" | "array";
  readonly path: string;
  readonly openLine: number;
  pendingKey: string | null;
}

function scanJsoncStructure(rawLines: ReadonlyArray<string>): JsoncScan {
  const stack: Array<JsoncFrame> = [];
  const lineInfos: Array<JsoncLineInfo> = [];
  const arrays: Array<JsoncArraySpan> = [];
  const properties: Array<JsoncPropertyLine> = [];
  let inBlockComment = false;
  let balanced = true;

  for (let lineIndex = 0; lineIndex < rawLines.length; lineIndex += 1) {
    const line = rawLines[lineIndex]!;
    const trimmed = line.trim();
    const topBefore = stack.at(-1);
    const containerKind = topBefore?.kind ?? "root";
    const containerPath = topBefore?.path ?? "";
    const isStandaloneComment = !inBlockComment && trimmed.startsWith("//");
    let propertyKey: string | null = null;

    if (!inBlockComment && containerKind === "object") {
      const propMatch = /^\s*"((?:\\.|[^"\\])*)"\s*:/u.exec(line);
      if (propMatch?.[1] !== undefined) {
        propertyKey = propMatch[1];
        properties.push({ objectPath: containerPath, key: propertyKey, line: lineIndex });
      }
    }

    lineInfos.push({ containerKind, containerPath, isStandaloneComment, propertyKey });

    let inString = false;
    let stringStart = -1;
    let lastString: string | null = null;

    for (let index = 0; index < line.length; index += 1) {
      const ch = line[index]!;
      const next = line[index + 1];

      if (inBlockComment) {
        if (ch === "*" && next === "/") {
          inBlockComment = false;
          index += 1;
        }
        continue;
      }

      if (inString) {
        if (ch === "\\") {
          index += 1;
          continue;
        }
        if (ch === '"') {
          inString = false;
          lastString = line.slice(stringStart + 1, index);
        }
        continue;
      }

      if (ch === "/" && next === "/") break;
      if (ch === "/" && next === "*") {
        inBlockComment = true;
        index += 1;
        continue;
      }
      if (ch === '"') {
        inString = true;
        stringStart = index;
        continue;
      }

      const current = stack.at(-1);
      if (ch === ":" && current?.kind === "object" && lastString !== null) {
        current.pendingKey = lastString;
        lastString = null;
        continue;
      }
      if (ch === "{") {
        const key = current?.kind === "object" ? current.pendingKey : null;
        if (current?.kind === "object") current.pendingKey = null;
        const childPath = key
          ? current?.path
            ? `${current.path}/${key}`
            : key
          : (current?.path ?? "");
        stack.push({ kind: "object", path: childPath, openLine: lineIndex, pendingKey: null });
        lastString = null;
        continue;
      }
      if (ch === "[") {
        const key = current?.kind === "object" ? current.pendingKey : null;
        if (current?.kind === "object") current.pendingKey = null;
        const childPath = key
          ? current?.path
            ? `${current.path}/${key}`
            : key
          : (current?.path ?? "");
        stack.push({ kind: "array", path: childPath, openLine: lineIndex, pendingKey: null });
        lastString = null;
        continue;
      }
      if (ch === "}") {
        const popped = stack.pop();
        if (popped?.kind !== "object") balanced = false;
        lastString = null;
        continue;
      }
      if (ch === "]") {
        const popped = stack.pop();
        if (popped?.kind !== "array") {
          balanced = false;
        } else {
          arrays.push({ path: popped.path, openLine: popped.openLine, closeLine: lineIndex });
        }
        lastString = null;
        continue;
      }
      if (ch === "," && current?.kind === "object") {
        current.pendingKey = null;
        lastString = null;
      }
    }
  }

  if (stack.length !== 0 || inBlockComment) balanced = false;
  return { balanced, lines: lineInfos, arrays, properties };
}

function extractLeadingStringLiteral(line: string): string | null {
  const match = /^\s*"((?:\\.|[^"\\])*)"/u.exec(line);
  return match?.[1] ?? null;
}

function ensureTrailingCommaOnCodeLine(line: string): string {
  // Find `//` outside string literals so we place the comma before any inline comment.
  let inString = false;
  let commentIndex = -1;
  for (let index = 0; index < line.length; index += 1) {
    const ch = line[index]!;
    if (inString) {
      if (ch === "\\") {
        index += 1;
        continue;
      }
      if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      continue;
    }
    if (ch === "/" && line[index + 1] === "/") {
      commentIndex = index;
      break;
    }
  }
  const code = commentIndex >= 0 ? line.slice(0, commentIndex) : line;
  const comment = commentIndex >= 0 ? line.slice(commentIndex) : "";
  const trimmedCode = code.trimEnd();
  if (trimmedCode.length === 0 || trimmedCode.endsWith(",") || trimmedCode.endsWith("[")) {
    return line;
  }
  const trailingSpace = code.slice(trimmedCode.length);
  return `${trimmedCode},${trailingSpace}${comment}`;
}

/**
 * Takes upstream `theirs` (`knip.jsonc`) and re-inserts every `Fork add-on` line from `ours`
 * into its unambiguous matching array or property anchor. Returns null if anything is ambiguous.
 */
export function mergeKnipJsonc(oursText: string, theirsText: string): string | null {
  const trailingNewline = theirsText.endsWith("\n");
  const oursLines = oursText.replace(/\r\n/gu, "\n").split("\n");
  const theirsLines = theirsText.replace(/\r\n/gu, "\n").split("\n");
  if (oursLines.at(-1) === "") oursLines.pop();
  if (theirsLines.at(-1) === "") theirsLines.pop();

  const oursScan = scanJsoncStructure(oursLines);
  const theirsScan = scanJsoncStructure(theirsLines);
  if (!oursScan.balanced || !theirsScan.balanced) return null;

  const markerIndices: Array<number> = [];
  for (let index = 0; index < oursLines.length; index += 1) {
    if (oursLines[index]!.includes(FORK_MARKER)) markerIndices.push(index);
  }
  if (markerIndices.length === 0) return null;

  // Map: line index in theirs -> lines to insert immediately BEFORE that line.
  const insertions = new Map<number, Array<string>>();
  const arrayInsertions = new Map<number, Array<string>>();

  const queueInsertion = (
    target: Map<number, Array<string>>,
    lineIndex: number,
    lineText: string,
  ) => {
    const existing = target.get(lineIndex);
    if (existing) existing.push(lineText);
    else target.set(lineIndex, [lineText]);
  };

  for (const markerIndex of markerIndices) {
    const line = oursLines[markerIndex]!;
    const info = oursScan.lines[markerIndex]!;

    if (info.containerKind === "array") {
      const oursArray = oursScan.arrays.find(
        (span) =>
          span.path === info.containerPath &&
          span.openLine < markerIndex &&
          markerIndex < span.closeLine,
      );
      if (!oursArray) return null;
      const matchingTheirsArrays = theirsScan.arrays.filter(
        (span) => span.path === info.containerPath && span.openLine < span.closeLine,
      );
      if (matchingTheirsArrays.length !== 1) return null;
      const theirsArray = matchingTheirsArrays[0]!;

      const itemLiteral = extractLeadingStringLiteral(line);
      if (itemLiteral !== null) {
        for (let i = theirsArray.openLine + 1; i < theirsArray.closeLine; i += 1) {
          if (extractLeadingStringLiteral(theirsLines[i]!) === itemLiteral) {
            // Upstream now includes the same entry; let the LLM reconcile the marker.
            return null;
          }
        }
      }
      queueInsertion(arrayInsertions, theirsArray.closeLine, line);
      continue;
    }

    if (info.containerKind === "object" && info.isStandaloneComment) {
      let anchorKey: string | null = null;
      for (let probe = markerIndex + 1; probe < oursLines.length; probe += 1) {
        const probeInfo = oursScan.lines[probe]!;
        if (probeInfo.containerPath !== info.containerPath) break;
        if (oursLines[probe]!.trim().length === 0 || probeInfo.isStandaloneComment) continue;
        anchorKey = probeInfo.propertyKey;
        break;
      }
      if (anchorKey === null) return null;
      const matchingProps = theirsScan.properties.filter(
        (prop) => prop.objectPath === info.containerPath && prop.key === anchorKey,
      );
      if (matchingProps.length !== 1) return null;
      queueInsertion(insertions, matchingProps[0]!.line, line);
      continue;
    }

    return null;
  }

  const mergedLines = [...theirsLines];
  const allTargets = new Set([...insertions.keys(), ...arrayInsertions.keys()]);
  const sortedTargets = Array.from(allTargets).sort((a, b) => b - a);

  for (const targetLine of sortedTargets) {
    const arrLines = arrayInsertions.get(targetLine);
    if (arrLines && arrLines.length > 0) {
      // Ensure the last existing element before closing `]` ends with a comma.
      for (let prev = targetLine - 1; prev >= 0; prev -= 1) {
        const prevTrimmed = mergedLines[prev]!.trim();
        if (prevTrimmed.length === 0 || prevTrimmed.startsWith("//")) continue;
        mergedLines[prev] = ensureTrailingCommaOnCodeLine(mergedLines[prev]!);
        break;
      }
      mergedLines.splice(targetLine, 0, ...arrLines);
    }
    const commentLines = insertions.get(targetLine);
    if (commentLines && commentLines.length > 0) {
      mergedLines.splice(targetLine, 0, ...commentLines);
    }
  }

  const finalScan = scanJsoncStructure(mergedLines);
  if (!finalScan.balanced) return null;
  const mergedMarkerCount = mergedLines.filter((line) => line.includes(FORK_MARKER)).length;
  const theirsMarkerCount = theirsLines.filter((line) => line.includes(FORK_MARKER)).length;
  if (mergedMarkerCount !== markerIndices.length + theirsMarkerCount) return null;

  return `${mergedLines.join("\n")}${trailingNewline ? "\n" : ""}`;
}

/**
 * Deterministically resolves conflicted translation catalogs, package.json manifests, knip.jsonc,
 * and routeTree.gen.ts on disk before falling back to an LLM. Caller stages with `git add`.
 */
export async function tryAutoResolveConflict(repo: string, filePath: string): Promise<boolean> {
  const normalized = normalizePosixPath(filePath);
  const fullPath = NodePath.join(repo, normalized);

  if (normalized === GENERATED_ROUTE_TREE_PATH) {
    const theirs = await readGitStage(repo, 3, normalized);
    if (theirs === null) return false;
    await NodeFSP.writeFile(fullPath, theirs, "utf8");
    return true;
  }

  if (isTranslationCatalogPath(normalized)) {
    const [base, ours, theirs] = await Promise.all([
      readGitStage(repo, 1, normalized),
      readGitStage(repo, 2, normalized),
      readGitStage(repo, 3, normalized),
    ]);
    const merged = mergeTranslationCatalogJson(base, ours, theirs);
    if (merged === null) return false;
    await NodeFSP.writeFile(fullPath, merged, "utf8");
    return true;
  }

  if (isPackageJsonPath(normalized)) {
    const [base, ours, theirs] = await Promise.all([
      readGitStage(repo, 1, normalized),
      readGitStage(repo, 2, normalized),
      readGitStage(repo, 3, normalized),
    ]);
    const merged = mergePackageJson(base, ours, theirs);
    if (merged === null) return false;
    await NodeFSP.writeFile(fullPath, merged, "utf8");
    return true;
  }

  if (normalized === KNIP_CONFIG_PATH) {
    const [ours, theirs] = await Promise.all([
      readGitStage(repo, 2, normalized),
      readGitStage(repo, 3, normalized),
    ]);
    if (ours === null || theirs === null) return false;
    const merged = mergeKnipJsonc(ours, theirs);
    if (merged === null) return false;
    await NodeFSP.writeFile(fullPath, merged, "utf8");
    return true;
  }

  return false;
}

interface AddOnManifestSummary {
  readonly id: string;
  readonly tier?: string;
  readonly title?: string;
  readonly summary?: string;
  readonly files?: ReadonlyArray<string>;
  readonly hooks?: ReadonlyArray<string>;
  readonly unmarkedUpstreamEdits?: ReadonlyArray<string>;
  readonly upstream?: string;
}

interface ParsedAddOnManifest {
  readonly extensionPoints: ReadonlyArray<{ readonly registry: string }>;
  readonly addons: ReadonlyArray<AddOnManifestSummary>;
}

async function readAddOnManifest(repo: string): Promise<ParsedAddOnManifest | null> {
  try {
    const raw = await NodeFSP.readFile(NodePath.join(repo, "fork", "addons.json"), "utf8");
    const parsed: unknown = JSON.parse(raw);
    if (!isPlainObject(parsed)) return null;
    const extensionPoints: Array<{ readonly registry: string }> = [];
    if (Array.isArray(parsed.extensionPoints)) {
      for (const entry of parsed.extensionPoints) {
        if (isPlainObject(entry) && typeof entry.registry === "string") {
          extensionPoints.push({ registry: entry.registry });
        }
      }
    }
    const addons: Array<AddOnManifestSummary> = [];
    if (Array.isArray(parsed.addons)) {
      for (const entry of parsed.addons) {
        if (!isPlainObject(entry) || typeof entry.id !== "string") continue;
        addons.push({
          id: entry.id,
          ...(typeof entry.tier === "string" ? { tier: entry.tier } : {}),
          ...(typeof entry.title === "string" ? { title: entry.title } : {}),
          ...(typeof entry.summary === "string" ? { summary: entry.summary } : {}),
          ...(Array.isArray(entry.files)
            ? { files: entry.files.filter((item): item is string => typeof item === "string") }
            : {}),
          ...(Array.isArray(entry.hooks)
            ? { hooks: entry.hooks.filter((item): item is string => typeof item === "string") }
            : {}),
          ...(Array.isArray(entry.unmarkedUpstreamEdits)
            ? {
                unmarkedUpstreamEdits: entry.unmarkedUpstreamEdits.filter(
                  (item): item is string => typeof item === "string",
                ),
              }
            : {}),
          ...(typeof entry.upstream === "string" ? { upstream: entry.upstream } : {}),
        });
      }
    }
    return { extensionPoints, addons };
  } catch {
    return null;
  }
}

/** Returns the extension-point registry paths declared in fork/addons.json. */
export async function readExtensionPointRegistries(repo: string): Promise<ReadonlyArray<string>> {
  const manifest = await readAddOnManifest(repo);
  if (manifest === null) return [];
  return [...new Set(manifest.extensionPoints.map((entry) => entry.registry))];
}

function extractConflictHunks(text: string): string {
  const lines = text.split("\n");
  const intervals: Array<[number, number]> = [];
  let openStart: number | null = null;

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]!;
    if (/^<{7}(?: |$)/u.test(line)) {
      if (openStart === null) openStart = index;
    } else if (/^>{7}(?: |$)/u.test(line) && openStart !== null) {
      intervals.push([
        Math.max(0, openStart - CONFLICT_HUNK_CONTEXT_LINES),
        Math.min(lines.length - 1, index + CONFLICT_HUNK_CONTEXT_LINES),
      ]);
      openStart = null;
    }
  }
  if (openStart !== null) {
    intervals.push([
      Math.max(0, openStart - CONFLICT_HUNK_CONTEXT_LINES),
      Math.min(lines.length - 1, openStart + CONFLICT_HUNK_MAX_LINES_PER_FILE),
    ]);
  }
  if (intervals.length === 0) return "(no conflict markers found in working tree)";

  const merged: Array<[number, number]> = [];
  for (const [start, end] of intervals) {
    const prev = merged.at(-1);
    if (prev && start <= prev[1] + 1) {
      prev[1] = Math.max(prev[1], end);
    } else {
      merged.push([start, end]);
    }
  }

  const output: Array<string> = [];
  let emitted = 0;
  let omitted = 0;
  for (let rangeIndex = 0; rangeIndex < merged.length; rangeIndex += 1) {
    const [start, end] = merged[rangeIndex]!;
    if (rangeIndex > 0 && emitted < CONFLICT_HUNK_MAX_LINES_PER_FILE) {
      output.push("---");
    }
    for (let lineIndex = start; lineIndex <= end; lineIndex += 1) {
      if (emitted < CONFLICT_HUNK_MAX_LINES_PER_FILE) {
        output.push(`L${lineIndex + 1}: ${lines[lineIndex]!}`);
        emitted += 1;
      } else {
        omitted += 1;
      }
    }
  }
  if (omitted > 0) {
    output.push(`... (${omitted} more conflict/context lines omitted; read the file directly)`);
  }
  return output.join("\n");
}

function parseMarkerIdsFromLines(lines: ReadonlyArray<string>): ReadonlySet<string> {
  const ids = new Set<string>();
  const pattern = /Fork add-on\(([^)]+)\)/gu;
  for (const line of lines) {
    for (const match of line.matchAll(pattern)) {
      for (const rawId of (match[1] ?? "").split(",")) {
        const id = rawId.trim();
        if (id.length > 0) ids.add(id);
      }
    }
  }
  return ids;
}

/**
 * Builds a compact inline context appendix for conflicted files: recent upstream commit subjects,
 * intersecting HEAD Fork add-on lines with matching fork/addons.json entries, and diff3 hunks.
 */
export async function buildConflictContextPack(
  repo: string,
  paths: ReadonlyArray<string>,
): Promise<string> {
  if (paths.length === 0) return "";
  const normalizedPaths = paths.map(normalizePosixPath);
  const pathSet = new Set(normalizedPaths);

  const [logResult, markerResult, manifest, fileHunks] = await Promise.all([
    runGit(repo, [
      "log",
      "--oneline",
      "--no-merges",
      "-n",
      String(UPSTREAM_LOG_MAX_LINES),
      "HEAD..MERGE_HEAD",
      "--",
      ...normalizedPaths,
    ]),
    runGit(repo, ["grep", "-n", "-F", "-e", FORK_MARKER, "HEAD", "--", ...normalizedPaths]),
    readAddOnManifest(repo),
    Promise.all(
      normalizedPaths.map(async (filePath) => {
        try {
          const text = await NodeFSP.readFile(NodePath.join(repo, filePath), "utf8");
          return { filePath, hunks: extractConflictHunks(text) };
        } catch {
          return {
            filePath,
            hunks: "(missing in working tree; modify/delete conflict)",
          };
        }
      }),
    ),
  ]);

  const sections: Array<string> = [];

  const logLines =
    logResult.exitCode === 0
      ? logResult.stdout
          .trim()
          .split("\n")
          .filter((line) => line.length > 0)
          .slice(0, UPSTREAM_LOG_MAX_LINES)
      : [];
  if (logLines.length > 0) {
    sections.push(`### Upstream commits touching conflicted files\n${logLines.join("\n")}`);
  }

  const headMarkerLines =
    markerResult.exitCode === 0
      ? markerResult.stdout
          .trim()
          .split("\n")
          .filter((line) => line.length > 0)
      : [];
  if (headMarkerLines.length > 0) {
    const shown = headMarkerLines.slice(0, HEAD_MARKER_MAX_LINES);
    const extra = headMarkerLines.length - shown.length;
    sections.push(
      `### Intersecting HEAD ${FORK_MARKER} lines (HEAD:path:line:text)\n${shown.join("\n")}${
        extra > 0 ? `\n... (${extra} more HEAD marker lines omitted)` : ""
      }`,
    );
  }

  if (manifest !== null) {
    const markerIds = parseMarkerIdsFromLines(headMarkerLines);
    const matchingAddOns = manifest.addons.filter(
      (addon) =>
        markerIds.has(addon.id) ||
        (addon.hooks?.some((hook) => pathSet.has(hook)) ?? false) ||
        (addon.unmarkedUpstreamEdits?.some((edit) => pathSet.has(edit)) ?? false),
    );
    if (matchingAddOns.length > 0) {
      const compactAddOns = matchingAddOns.map((addon) => ({
        id: addon.id,
        tier: addon.tier,
        title: addon.title,
        summary: addon.summary,
        ...(addon.files && addon.files.length > 0 ? { files: addon.files } : {}),
        ...(addon.hooks && addon.hooks.length > 0
          ? { hooks: addon.hooks.filter((hook) => pathSet.has(hook)) }
          : {}),
        ...(addon.upstream ? { upstream: addon.upstream } : {}),
      }));
      sections.push(
        `### Matching fork/addons.json entries\n${JSON.stringify(compactAddOns, null, 2)}`,
      );
    }
  }

  const hunkBlocks = fileHunks.map(({ filePath, hunks }) => `#### ${filePath}\n${hunks}`);
  sections.push(
    `### Conflict hunks (diff3, ±${CONFLICT_HUNK_CONTEXT_LINES} lines)\n${hunkBlocks.join("\n\n")}`,
  );

  const pack = sections.join("\n\n");
  return pack.length <= CONTEXT_PACK_MAX_CHARS
    ? pack
    : `${pack.slice(0, CONTEXT_PACK_MAX_CHARS)}\n... (context pack truncated; read remaining files directly)`;
}

/**
 * Computes a fast SHA-256 over pnpm-lock.yaml, pnpm-workspace.yaml, and all tracked
 * root/workspace package.json manifests, used to skip redundant `vp i` runs.
 */
export async function computeInstallHash(repo: string): Promise<string> {
  const listed = await runGit(repo, [
    "ls-files",
    "-z",
    "--",
    "pnpm-lock.yaml",
    "pnpm-workspace.yaml",
    "package.json",
    "*/package.json",
    ":(exclude).repos",
  ]);
  const files =
    listed.exitCode === 0
      ? listed.stdout
          .split("\0")
          .filter((entry) => entry.length > 0)
          .sort()
      : ["pnpm-lock.yaml", "pnpm-workspace.yaml", "package.json"];

  const hash = NodeCrypto.createHash("sha256");
  for (const relativePath of files) {
    hash.update(relativePath);
    hash.update("\0");
    try {
      const bytes = await NodeFSP.readFile(NodePath.join(repo, relativePath));
      hash.update(bytes);
    } catch {
      hash.update("<missing>");
    }
    hash.update("\0");
  }
  return hash.digest("hex");
}
