// oxlint-disable effecttsgo/node-builtin-import -- Pure Node/git merge helpers invoked before LLM fallback.
// Fork add-on(upstream-sync): deterministic pre-LLM merge conflict auto-resolvers,
// compact conflict context pack builder, and workspace install hash cache.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

const FORK_MARKER = "Fork add-on";
const FORK_MARKER_CALL = "Fork add-on(";
const FORK_MARKER_COLON = "Fork add-on:";
const GIT_MAX_BUFFER = 64 * 1024 * 1024;
const TRANSLATION_CATALOG_PATTERN =
  /^apps\/(?:web|mobile|desktop)\/src\/i18n\/translations\/[^/]+\.json$/u;
const PACKAGE_JSON_PATTERN = /(?:^|\/)package\.json$/u;
const GENERATED_ROUTE_TREE_PATH = "apps/web/src/routeTree.gen.ts";
const KNIP_CONFIG_PATH = "knip.jsonc";

const CONFLICT_HUNK_CONTEXT_LINES = 6;
const CONFLICT_HUNK_MAX_LINES_PER_FILE = 120;
const UPSTREAM_LOG_MAX_LINES = 20;
const HEAD_MARKER_MAX_LINES = 15;
const HEAD_MARKER_HUNK_PROXIMITY_LINES = 35;
const CONTEXT_PACK_MAX_CHARS = 16_000;

const DIFF3_OURS_START = /^<{7}(?: |$)/u;
const DIFF3_BASE_START = /^\|{7}(?: |$)/u;
const DIFF3_THEIRS_START = /^={7}$/u;
const DIFF3_END = /^>{7}(?: |$)/u;
const CLEAN_STATEMENT_ENDINGS = new Set([";", "}", ")", ">"]);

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

function areDelimitersBalanced(lines: ReadonlyArray<string>): boolean {
  const stack: Array<"{" | "(" | "[" | "${"> = [];
  let inBlockComment = false;
  let inTemplate = false;

  for (const line of lines) {
    let inSingle = false;
    let inDouble = false;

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

      if (inSingle) {
        if (ch === "\\") {
          index += 1;
          continue;
        }
        if (ch === "'") inSingle = false;
        continue;
      }

      if (inDouble) {
        if (ch === "\\") {
          index += 1;
          continue;
        }
        if (ch === '"') inDouble = false;
        continue;
      }

      if (inTemplate) {
        if (ch === "\\") {
          index += 1;
          continue;
        }
        if (ch === "`") {
          inTemplate = false;
          continue;
        }
        if (ch === "$" && next === "{") {
          stack.push("${");
          inTemplate = false;
          index += 1;
        }
        continue;
      }

      if (ch === "/" && next === "/") break;
      if (ch === "/" && next === "*") {
        inBlockComment = true;
        index += 1;
        continue;
      }
      if (ch === "'") {
        inSingle = true;
        continue;
      }
      if (ch === '"') {
        inDouble = true;
        continue;
      }
      if (ch === "`") {
        inTemplate = true;
        continue;
      }

      if (ch === "{" || ch === "(" || ch === "[") {
        stack.push(ch);
      } else if (ch === "}") {
        const top = stack.pop();
        if (top === "${") {
          inTemplate = true;
        } else if (top !== "{") {
          return false;
        }
      } else if (ch === ")") {
        if (stack.pop() !== "(") return false;
      } else if (ch === "]") {
        if (stack.pop() !== "[") return false;
      }
    }

    if (inSingle || inDouble) return false;
  }

  return stack.length === 0 && !inBlockComment && !inTemplate;
}

function stripInlineCommentsFromLine(line: string): string {
  let out = "";
  let inSingle = false;
  let inDouble = false;
  let inTemplate = false;

  for (let index = 0; index < line.length; index += 1) {
    const ch = line[index]!;
    const next = line[index + 1];

    if (inSingle) {
      out += ch;
      if (ch === "\\" && next !== undefined) {
        out += next;
        index += 1;
        continue;
      }
      if (ch === "'") inSingle = false;
      continue;
    }

    if (inDouble) {
      out += ch;
      if (ch === "\\" && next !== undefined) {
        out += next;
        index += 1;
        continue;
      }
      if (ch === '"') inDouble = false;
      continue;
    }

    if (inTemplate) {
      out += ch;
      if (ch === "\\" && next !== undefined) {
        out += next;
        index += 1;
        continue;
      }
      if (ch === "`") inTemplate = false;
      continue;
    }

    if (ch === "/" && next === "/") break;
    if (ch === "/" && next === "*") {
      const close = line.indexOf("*/", index + 2);
      if (close < 0) break;
      index = close + 1;
      continue;
    }
    if (ch === "{") {
      const jsxComment = /^\{\s*\/\*[\s\S]*?\*\/\s*\}/u.exec(line.slice(index));
      if (jsxComment) {
        index += jsxComment[0].length - 1;
        continue;
      }
    }
    if (ch === "'") inSingle = true;
    else if (ch === '"') inDouble = true;
    else if (ch === "`") inTemplate = true;

    out += ch;
  }

  return out.trim();
}

function lastNonCommentCodeLine(lines: ReadonlyArray<string>): string | null {
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const stripped = stripInlineCommentsFromLine(lines[index]!);
    if (stripped.length > 0) return stripped;
  }
  return null;
}

function indentationOf(line: string): string {
  const match = /^[ \t]*/u.exec(line);
  return match ? match[0] : "";
}

function hasForkAddOnMarker(line: string): boolean {
  return line.includes(FORK_MARKER_CALL) || line.includes(FORK_MARKER_COLON);
}

function isMarkdownBulletBlock(lines: ReadonlyArray<string>, baseIndent: string): boolean {
  const nonEmpty = lines.filter((line) => line.trim().length > 0);
  if (nonEmpty.length === 0) return false;
  if (indentationOf(nonEmpty[0]!) !== baseIndent) return false;
  for (const line of nonEmpty) {
    const indent = indentationOf(line);
    if (indent === baseIndent) {
      const rest = line.slice(baseIndent.length);
      if (!/^[-*]\s+\S/u.test(rest) || rest.trimEnd().endsWith(";")) return false;
    } else if (indent.length < baseIndent.length) {
      return false;
    }
  }
  return true;
}

function isMarkedForkAddition(lines: ReadonlyArray<string>, allowMarkdownBullets = true): boolean {
  const nonEmpty = lines.filter((line) => line.trim().length > 0);
  if (nonEmpty.length === 0) return false;
  // Allow either per-line `Fork add-on(` / `Fork add-on:` markers or a multi-line
  // delimiter-balanced block whose first non-empty line carries the marker.
  const marked = nonEmpty.every(hasForkAddOnMarker) || hasForkAddOnMarker(nonEmpty[0]!);
  if (!marked) return false;
  if (allowMarkdownBullets && isMarkdownBulletBlock(lines, indentationOf(nonEmpty[0]!))) {
    return true;
  }
  return areDelimitersBalanced(lines);
}

function countLineDelimiterDelta(line: string): number {
  let delta = 0;
  let inSingle = false;
  let inDouble = false;
  let inTemplate = false;
  for (let index = 0; index < line.length; index += 1) {
    const ch = line[index]!;
    const next = line[index + 1];
    if (inSingle) {
      if (ch === "\\") {
        index += 1;
        continue;
      }
      if (ch === "'") inSingle = false;
      continue;
    }
    if (inDouble) {
      if (ch === "\\") {
        index += 1;
        continue;
      }
      if (ch === '"') inDouble = false;
      continue;
    }
    if (inTemplate) {
      if (ch === "\\") {
        index += 1;
        continue;
      }
      if (ch === "`") inTemplate = false;
      continue;
    }
    if (ch === "/" && next === "/") break;
    if (ch === "/" && next === "*") {
      const close = line.indexOf("*/", index + 2);
      if (close < 0) break;
      index = close + 1;
      continue;
    }
    if (ch === "'") inSingle = true;
    else if (ch === '"') inDouble = true;
    else if (ch === "`") inTemplate = true;
    else if (ch === "{" || ch === "(" || ch === "[") delta += 1;
    else if (ch === "}" || ch === ")" || ch === "]") delta -= 1;
  }
  return delta;
}

function isUnionMemberBlock(lines: ReadonlyArray<string>, baseIndent: string): boolean {
  if (!areDelimitersBalanced(lines)) return false;
  let depth = 0;
  let sawMember = false;
  for (const line of lines) {
    const stripped = stripInlineCommentsFromLine(line);
    if (stripped.length === 0) continue;
    if (depth === 0) {
      if (indentationOf(line) !== baseIndent) return false;
      if (!stripped.startsWith("|") || stripped.startsWith("||")) return false;
      sawMember = true;
    }
    depth += countLineDelimiterDelta(line);
    if (depth < 0) return false;
  }
  return sawMember && depth === 0;
}

function extractJsxAttributeNames(
  lines: ReadonlyArray<string>,
  baseIndent: string,
): ReadonlySet<string> | null {
  if (!areDelimitersBalanced(lines)) return null;
  const names = new Set<string>();
  let depth = 0;
  for (const line of lines) {
    const stripped = stripInlineCommentsFromLine(line);
    if (stripped.length === 0) continue;
    const nextDepth = depth + countLineDelimiterDelta(line);
    if (depth === 0) {
      if (indentationOf(line) !== baseIndent) return null;
      const match =
        /^([A-Za-z_$][\w$-]*(?::[A-Za-z_$][\w$-]*)?)=(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\{)/u.exec(
          stripped,
        );
      if (!match?.[1]) return null;
      if (nextDepth === 0 && (stripped.endsWith(",") || stripped.endsWith(";"))) return null;
      names.add(match[1]);
    }
    depth = nextDepth;
    if (depth < 0) return null;
  }
  return names.size > 0 && depth === 0 ? names : null;
}

function extractNamedImportSpecifiers(lines: ReadonlyArray<string>): ReadonlySet<string> | null {
  const bindings = new Set<string>();
  for (const line of lines) {
    const stripped = stripInlineCommentsFromLine(line);
    if (stripped.length === 0) continue;
    const match = /^(?:type\s+)?([A-Za-z_$][\w$]*)(?:\s+as\s+([A-Za-z_$][\w$]*))?,?$/u.exec(
      stripped,
    );
    if (!match?.[1]) return null;
    bindings.add(match[2] ?? match[1]);
  }
  return bindings.size > 0 ? bindings : null;
}

function isPureImportStatementsBlock(lines: ReadonlyArray<string>, baseIndent: string): boolean {
  if (!areDelimitersBalanced(lines)) return false;
  let depth = 0;
  let sawImport = false;
  for (const line of lines) {
    const stripped = stripInlineCommentsFromLine(line);
    if (stripped.length === 0) continue;
    if (depth === 0) {
      if (indentationOf(line) !== baseIndent) return false;
      if (!/^import(?:\s+|["'])/u.test(stripped)) return false;
      sawImport = true;
    }
    depth += countLineDelimiterDelta(line);
    if (depth < 0) return false;
  }
  if (!sawImport || depth !== 0) return false;
  const lastCode = lastNonCommentCodeLine(lines);
  if (lastCode === null) return false;
  const lastChar = lastCode.at(-1)!;
  return lastChar === ";" || lastChar === '"' || lastChar === "'";
}

function extractPureImportBindings(lines: ReadonlyArray<string>): ReadonlySet<string> {
  const bindings = new Set<string>();
  const joined = lines.map(stripInlineCommentsFromLine).filter(Boolean).join("\n");
  for (const match of joined.matchAll(
    /import\s+(?:type\s+)?([\s\S]*?)\s+from\s+["'][^"']+["']/gu,
  )) {
    const clause = (match[1] ?? "").trim();
    const nsMatch = /^\*\s+as\s+([A-Za-z_$][\w$]*)$/u.exec(clause);
    if (nsMatch?.[1]) {
      bindings.add(nsMatch[1]);
      continue;
    }
    const braceStart = clause.indexOf("{");
    const braceEnd = clause.lastIndexOf("}");
    const defaultPart = (braceStart >= 0 ? clause.slice(0, braceStart) : clause)
      .replace(/,/gu, "")
      .trim();
    if (/^[A-Za-z_$][\w$]*$/u.test(defaultPart)) {
      bindings.add(defaultPart);
    }
    if (braceStart >= 0 && braceEnd > braceStart) {
      const inner = clause.slice(braceStart + 1, braceEnd);
      for (const rawItem of inner.split(",")) {
        const item = rawItem.trim();
        if (item.length === 0) continue;
        const specMatch = /^(?:type\s+)?([A-Za-z_$][\w$]*)(?:\s+as\s+([A-Za-z_$][\w$]*))?$/u.exec(
          item,
        );
        if (specMatch?.[1]) bindings.add(specMatch[2] ?? specMatch[1]);
      }
    }
  }
  return bindings;
}

function hasSetOverlap<T>(a: ReadonlySet<T>, b: ReadonlySet<T>): boolean {
  for (const item of a) {
    if (b.has(item)) return true;
  }
  return false;
}

function ensureTrailingCommaOnEveryCodeLine(lines: ReadonlyArray<string>): ReadonlyArray<string> {
  return lines.map((line) =>
    stripInlineCommentsFromLine(line).length > 0 ? ensureTrailingCommaOnCodeLine(line) : line,
  );
}

function resolveEmptyBaseAdditiveHunk(
  oursLines: ReadonlyArray<string>,
  baseLines: ReadonlyArray<string>,
  theirsLines: ReadonlyArray<string>,
): ReadonlyArray<string> | null {
  // 1. Base must have 0 non-empty lines.
  if (baseLines.some((line) => line.trim().length > 0)) return null;

  // 2. Ours must be a marked fork addition (per-line or first-line-marked balanced block).
  if (!isMarkedForkAddition(oursLines, true)) return null;

  // 3. Deduplicate verbatim ours lines already present in theirs.
  const theirsSet = new Set(theirsLines);
  const remainingOurs = oursLines.filter(
    (line) => line.trim().length === 0 || !theirsSet.has(line),
  );
  const remainingOursNonEmpty = remainingOurs.filter((line) => line.trim().length > 0);
  if (remainingOursNonEmpty.length === 0) return theirsLines;

  const theirsNonEmpty = theirsLines.filter((line) => line.trim().length > 0);
  if (theirsNonEmpty.length === 0) return remainingOurs;

  const baseIndent = indentationOf(theirsNonEmpty[0]!);
  if (indentationOf(remainingOursNonEmpty[0]!) !== baseIndent) return null;

  // 4. Markdown bullets (`- ...` / `* ...`), checked before quote-strict code balance.
  if (
    isMarkdownBulletBlock(theirsLines, baseIndent) &&
    isMarkdownBulletBlock(remainingOurs, baseIndent)
  ) {
    return [...theirsLines, ...remainingOurs];
  }

  // 5. Code blocks must be delimiter-balanced on both sides.
  if (!areDelimitersBalanced(remainingOurs) || !areDelimitersBalanced(theirsLines)) return null;

  const theirsLastCode = lastNonCommentCodeLine(theirsLines);
  const oursLastCode = lastNonCommentCodeLine(remainingOurs);
  if (theirsLastCode === null || oursLastCode === null) {
    return [...theirsLines, ...remainingOurs];
  }

  // 6. Pure `import ...` statements union/dedup (when local bindings are disjoint).
  if (
    isPureImportStatementsBlock(theirsLines, baseIndent) &&
    isPureImportStatementsBlock(remainingOurs, baseIndent)
  ) {
    const theirsBindings = extractPureImportBindings(theirsLines);
    const oursBindings = extractPureImportBindings(remainingOurs);
    if (hasSetOverlap(theirsBindings, oursBindings)) return null;
    return [...theirsLines, ...remainingOurs];
  }

  // 7. Named import specifiers inside `import { ... }` (with trailing comma normalization).
  const theirsSpecifiers = extractNamedImportSpecifiers(theirsLines);
  const oursSpecifiers = extractNamedImportSpecifiers(remainingOurs);
  if (theirsSpecifiers !== null && oursSpecifiers !== null) {
    if (hasSetOverlap(theirsSpecifiers, oursSpecifiers)) return null;
    const oursWithCommas = ensureTrailingCommaOnEveryCodeLine(remainingOurs);
    return theirsLastCode.endsWith(",")
      ? [...theirsLines, ...oursWithCommas]
      : [...oursWithCommas, ...theirsLines];
  }

  // 8. TypeScript union members (`| ...`), keeping any terminating semicolon last.
  if (
    isUnionMemberBlock(theirsLines, baseIndent) &&
    isUnionMemberBlock(remainingOurs, baseIndent)
  ) {
    const theirsHasSemi = theirsLastCode.endsWith(";");
    const oursHasSemi = oursLastCode.endsWith(";");
    if (theirsHasSemi && oursHasSemi) return null;
    return theirsHasSemi ? [...remainingOurs, ...theirsLines] : [...theirsLines, ...remainingOurs];
  }

  // 9. JSX attributes (`prop="..."` / `prop='...'` / `prop={...}`) with disjoint prop names.
  const theirsAttrs = extractJsxAttributeNames(theirsLines, baseIndent);
  const oursAttrs = extractJsxAttributeNames(remainingOurs, baseIndent);
  if (theirsAttrs !== null && oursAttrs !== null) {
    if (hasSetOverlap(theirsAttrs, oursAttrs)) return null;
    return [...theirsLines, ...remainingOurs];
  }

  // 10. Trailing-comma list entries or clean statement endings.
  const theirsEnd = theirsLastCode.at(-1)!;
  const oursEnd = oursLastCode.at(-1)!;

  if (oursEnd === ",") {
    if (theirsEnd === ",") return [...theirsLines, ...remainingOurs];
    if (theirsEnd !== ";" && theirsEnd !== ":") return [...remainingOurs, ...theirsLines];
    return null;
  }

  if (CLEAN_STATEMENT_ENDINGS.has(oursEnd) && CLEAN_STATEMENT_ENDINGS.has(theirsEnd)) {
    return [...theirsLines, ...remainingOurs];
  }

  return null;
}

/**
 * Safe non-empty-base pure-append/prepend resolver: when `ours` starts or ends with
 * `base` verbatim, `theirs` is non-empty, and the extra lines (`ours - base`) are a
 * marked balanced fork addition, replays that exact prefix/suffix onto `theirs`.
 */
function resolveNonEmptyBaseAdditiveHunk(
  oursLines: ReadonlyArray<string>,
  baseLines: ReadonlyArray<string>,
  theirsLines: ReadonlyArray<string>,
): ReadonlyArray<string> | null {
  const baseNonEmpty = baseLines.filter((line) => line.trim().length > 0);
  const theirsNonEmpty = theirsLines.filter((line) => line.trim().length > 0);
  if (baseNonEmpty.length === 0 || theirsNonEmpty.length === 0) return null;
  if (oursLines.length <= baseLines.length) return null;

  const startsWithBase = baseLines.every((line, index) => oursLines[index] === line);
  const endsWithBase = baseLines.every(
    (line, index) => oursLines[oursLines.length - baseLines.length + index] === line,
  );
  let position: "append" | "prepend";
  let extraLines: ReadonlyArray<string>;
  if (startsWithBase) {
    position = "append";
    extraLines = oursLines.slice(baseLines.length);
  } else if (endsWithBase) {
    position = "prepend";
    extraLines = oursLines.slice(0, oursLines.length - baseLines.length);
  } else {
    return null;
  }

  if (!isMarkedForkAddition(extraLines, true)) return null;

  const theirsSet = new Set(theirsLines);
  const remainingExtra = extraLines.filter(
    (line) => line.trim().length === 0 || !theirsSet.has(line),
  );
  const remainingExtraNonEmpty = remainingExtra.filter((line) => line.trim().length > 0);
  if (remainingExtraNonEmpty.length === 0) return theirsLines;

  const baseIndent = indentationOf(baseNonEmpty[0]!);
  if (
    indentationOf(theirsNonEmpty[0]!) !== baseIndent ||
    indentationOf(remainingExtraNonEmpty[0]!) !== baseIndent
  ) {
    return null;
  }

  if (
    isMarkdownBulletBlock(baseLines, baseIndent) &&
    isMarkdownBulletBlock(theirsLines, baseIndent) &&
    isMarkdownBulletBlock(remainingExtra, baseIndent)
  ) {
    return position === "append"
      ? [...theirsLines, ...remainingExtra]
      : [...remainingExtra, ...theirsLines];
  }

  if (
    !areDelimitersBalanced(baseLines) ||
    !areDelimitersBalanced(theirsLines) ||
    !areDelimitersBalanced(remainingExtra)
  ) {
    return null;
  }

  const theirsLastCode = lastNonCommentCodeLine(theirsLines);
  const extraLastCode = lastNonCommentCodeLine(remainingExtra);
  if (extraLastCode === null || theirsLastCode === null) {
    return position === "append"
      ? [...theirsLines, ...remainingExtra]
      : [...remainingExtra, ...theirsLines];
  }

  // Guard against duplicate imports, specifiers, or JSX attributes when replaying.
  if (
    isPureImportStatementsBlock(theirsLines, baseIndent) &&
    isPureImportStatementsBlock(remainingExtra, baseIndent)
  ) {
    if (
      hasSetOverlap(
        extractPureImportBindings(theirsLines),
        extractPureImportBindings(remainingExtra),
      )
    ) {
      return null;
    }
    return position === "append"
      ? [...theirsLines, ...remainingExtra]
      : [...remainingExtra, ...theirsLines];
  }

  const theirsSpecifiers = extractNamedImportSpecifiers(theirsLines);
  const extraSpecifiers = extractNamedImportSpecifiers(remainingExtra);
  if (theirsSpecifiers !== null && extraSpecifiers !== null) {
    if (hasSetOverlap(theirsSpecifiers, extraSpecifiers)) return null;
    if (position === "append") {
      return theirsLastCode.endsWith(",") ? [...theirsLines, ...remainingExtra] : null;
    }
    return extraLastCode.endsWith(",") ? [...remainingExtra, ...theirsLines] : null;
  }

  if (
    isUnionMemberBlock(theirsLines, baseIndent) &&
    isUnionMemberBlock(remainingExtra, baseIndent)
  ) {
    if (position === "append") {
      return !theirsLastCode.endsWith(";") ? [...theirsLines, ...remainingExtra] : null;
    }
    return !extraLastCode.endsWith(";") ? [...remainingExtra, ...theirsLines] : null;
  }

  const theirsAttrs = extractJsxAttributeNames(theirsLines, baseIndent);
  const extraAttrs = extractJsxAttributeNames(remainingExtra, baseIndent);
  if (theirsAttrs !== null && extraAttrs !== null) {
    if (hasSetOverlap(theirsAttrs, extraAttrs)) return null;
    return position === "append"
      ? [...theirsLines, ...remainingExtra]
      : [...remainingExtra, ...theirsLines];
  }

  const theirsEnd = theirsLastCode.at(-1)!;
  const extraEnd = extraLastCode.at(-1)!;
  if (position === "append") {
    if (
      (theirsEnd === "," && extraEnd === ",") ||
      (CLEAN_STATEMENT_ENDINGS.has(theirsEnd) && CLEAN_STATEMENT_ENDINGS.has(extraEnd))
    ) {
      return [...theirsLines, ...remainingExtra];
    }
    return null;
  }

  if (
    (extraEnd === "," && theirsEnd !== ";" && theirsEnd !== ":") ||
    (CLEAN_STATEMENT_ENDINGS.has(extraEnd) && CLEAN_STATEMENT_ENDINGS.has(theirsEnd))
  ) {
    return [...remainingExtra, ...theirsLines];
  }
  return null;
}

function resolveAdditiveHunk(
  oursLines: ReadonlyArray<string>,
  baseLines: ReadonlyArray<string>,
  theirsLines: ReadonlyArray<string>,
): ReadonlyArray<string> | null {
  return (
    resolveEmptyBaseAdditiveHunk(oursLines, baseLines, theirsLines) ??
    resolveNonEmptyBaseAdditiveHunk(oursLines, baseLines, theirsLines)
  );
}

export interface PartialAdditiveDiff3Result {
  readonly content: string;
  readonly resolvedCount: number;
  readonly remainingCount: number;
}

/**
 * Per-hunk partial diff3 additive resolver. Cleanly resolves every hunk that satisfies
 * empty-base additive or non-empty-base pure-append/prepend checks while leaving any
 * remaining hunks verbatim in place. Returns null if markers are malformed or 0 hunks resolve.
 */
export function resolveAdditiveDiff3Partial(content: string): PartialAdditiveDiff3Result | null {
  const eol = content.includes("\r\n") ? "\r\n" : "\n";
  const lines = content.replace(/\r\n/gu, "\n").split("\n");
  const output: Array<string> = [];

  let state: "outside" | "ours" | "base" | "theirs" = "outside";
  let resolvedCount = 0;
  let remainingCount = 0;
  let hasBase = false;
  let rawHunkLines: Array<string> = [];
  let oursLines: Array<string> = [];
  let baseLines: Array<string> = [];
  let theirsLines: Array<string> = [];

  for (const line of lines) {
    const isOursStart = DIFF3_OURS_START.test(line);
    const isBaseStart = DIFF3_BASE_START.test(line);
    const isTheirsStart = DIFF3_THEIRS_START.test(line);
    const isEnd = DIFF3_END.test(line);

    if (state === "outside") {
      if (isOursStart) {
        state = "ours";
        hasBase = false;
        rawHunkLines = [line];
        oursLines = [];
        baseLines = [];
        theirsLines = [];
        continue;
      }
      if (isBaseStart || isTheirsStart || isEnd) return null;
      output.push(line);
      continue;
    }

    rawHunkLines.push(line);

    if (state === "ours") {
      if (isBaseStart) {
        hasBase = true;
        state = "base";
        continue;
      }
      if (isTheirsStart) {
        // 2-way conflict hunk without diff3 base: leave untouched rather than failing the whole file.
        hasBase = false;
        state = "theirs";
        continue;
      }
      if (isOursStart || isEnd) return null;
      oursLines.push(line);
      continue;
    }

    if (state === "base") {
      if (isTheirsStart) {
        state = "theirs";
        continue;
      }
      if (isOursStart || isBaseStart || isEnd) return null;
      baseLines.push(line);
      continue;
    }

    // state === "theirs"
    if (isEnd) {
      const resolved = hasBase ? resolveAdditiveHunk(oursLines, baseLines, theirsLines) : null;
      if (resolved !== null) {
        output.push(...resolved);
        resolvedCount += 1;
      } else {
        output.push(...rawHunkLines);
        remainingCount += 1;
      }
      state = "outside";
      continue;
    }
    if (isOursStart || isBaseStart || isTheirsStart) return null;
    theirsLines.push(line);
  }

  if (state !== "outside" || resolvedCount === 0) return null;
  return { content: output.join(eol), resolvedCount, remainingCount };
}

/**
 * Deterministically resolves a diff3-conflicted file when EVERY hunk passes additive
 * resolution checks. Returns null if any hunk remains unresolved or markers are malformed.
 */
export function resolveEmptyBaseAdditiveDiff3(content: string): string | null {
  const result = resolveAdditiveDiff3Partial(content);
  return result !== null && result.remainingCount === 0 ? result.content : null;
}

/**
 * Resolves additive `Fork add-on` diff3 hunks on disk, persisting partial progress when
 * some hunks resolve cleanly so a follow-up LLM pass only sees the remaining hunks.
 */
export async function tryAutoResolveAdditiveConflictsPartial(
  repo: string,
  filePath: string,
): Promise<{ readonly resolvedCount: number; readonly remainingCount: number }> {
  const normalized = normalizePosixPath(filePath);
  const fullPath = NodePath.join(repo, normalized);
  let content: string;
  try {
    content = await NodeFSP.readFile(fullPath, "utf8");
  } catch {
    return { resolvedCount: 0, remainingCount: 0 };
  }
  const result = resolveAdditiveDiff3Partial(content);
  if (result === null || result.resolvedCount === 0) {
    return { resolvedCount: 0, remainingCount: 0 };
  }
  await NodeFSP.writeFile(fullPath, result.content, "utf8");
  return { resolvedCount: result.resolvedCount, remainingCount: result.remainingCount };
}

/**
 * Resolves additive `Fork add-on` diff3 conflicts on disk. Persists partial progress when
 * some hunks resolve cleanly, and returns true only when every conflict hunk is resolved.
 */
export async function tryAutoResolveEmptyBaseAdditiveConflicts(
  repo: string,
  filePath: string,
): Promise<boolean> {
  const result = await tryAutoResolveAdditiveConflictsPartial(repo, filePath);
  return result.resolvedCount > 0 && result.remainingCount === 0;
}

interface AddOnUpstreamDeletion {
  readonly file: string;
  readonly line: string;
  readonly why?: string;
}

interface AddOnManifestSummary {
  readonly id: string;
  readonly tier?: string;
  readonly title?: string;
  readonly summary?: string;
  readonly files?: ReadonlyArray<string>;
  readonly hooks?: ReadonlyArray<string>;
  readonly unmarkedUpstreamEdits?: ReadonlyArray<string>;
  readonly upstreamDeletions?: ReadonlyArray<AddOnUpstreamDeletion>;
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
            : isPlainObject(entry.unmarkedUpstreamEdits)
              ? { unmarkedUpstreamEdits: Object.keys(entry.unmarkedUpstreamEdits) }
              : {}),
          ...(Array.isArray(entry.upstreamDeletions)
            ? {
                upstreamDeletions: entry.upstreamDeletions
                  .filter(
                    (item): item is Record<string, unknown> =>
                      isPlainObject(item) &&
                      typeof item.file === "string" &&
                      typeof item.line === "string",
                  )
                  .map((item) => ({
                    file: normalizePosixPath(item.file as string),
                    line: item.line as string,
                    ...(typeof item.why === "string" ? { why: item.why } : {}),
                  })),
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

function markdownFenceFor(content: string): string {
  let maxRun = 2;
  for (const match of content.matchAll(/`{3,}/gu)) {
    if (match[0].length > maxRun) maxRun = match[0].length;
  }
  return "`".repeat(maxRun + 1);
}

interface ExtractedConflictHunks {
  readonly rendered: string;
  /** 1-indexed inclusive [startLine, endLine] spans of conflict hunks in the working-tree file. */
  readonly spans: ReadonlyArray<readonly [number, number]>;
}

function extractConflictHunks(text: string): ExtractedConflictHunks {
  const lines = text.replace(/\r\n/gu, "\n").split("\n");
  const hunks: Array<readonly [number, number]> = [];
  let openStart: number | null = null;

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]!;
    if (DIFF3_OURS_START.test(line)) {
      if (openStart === null) openStart = index;
    } else if (DIFF3_END.test(line) && openStart !== null) {
      hunks.push([openStart, index]);
      openStart = null;
    }
  }
  if (openStart !== null) {
    hunks.push([openStart, lines.length - 1]);
  }
  const spans = hunks.map(([start, end]): readonly [number, number] => [start + 1, end + 1]);
  if (hunks.length === 0) {
    return { rendered: "(no conflict markers found in working tree)", spans };
  }

  const output: Array<string> = [];
  let emittedLines = 0;
  let omittedHunks = 0;

  for (let hunkIndex = 0; hunkIndex < hunks.length; hunkIndex += 1) {
    const [hunkStart, hunkEnd] = hunks[hunkIndex]!;
    const hunkLength = hunkEnd - hunkStart + 1;
    if (emittedLines + hunkLength > CONFLICT_HUNK_MAX_LINES_PER_FILE) {
      omittedHunks = hunks.length - hunkIndex;
      break;
    }

    const prevEnd = hunkIndex > 0 ? hunks[hunkIndex - 1]![1] : -1;
    const nextStart = hunkIndex + 1 < hunks.length ? hunks[hunkIndex + 1]![0] : lines.length;
    const beforeStart = Math.max(prevEnd + 1, hunkStart - CONFLICT_HUNK_CONTEXT_LINES);
    const beforeEnd = hunkStart - 1;
    const afterStart = hunkEnd + 1;
    const afterEnd = Math.min(nextStart - 1, hunkEnd + CONFLICT_HUNK_CONTEXT_LINES);

    const hunkParts: Array<string> = [
      `##### Hunk ${hunkIndex + 1} (lines ${hunkStart + 1}-${hunkEnd + 1})`,
    ];

    if (beforeStart <= beforeEnd) {
      const beforeLines: Array<string> = [];
      for (let i = beforeStart; i <= beforeEnd; i += 1) {
        beforeLines.push(`L${i + 1}: ${lines[i]!}`);
      }
      hunkParts.push(
        `Context before (L${beforeStart + 1}-L${beforeEnd + 1}):\n${beforeLines.join("\n")}`,
      );
      emittedLines += beforeLines.length;
    }

    const verbatimBlock = lines.slice(hunkStart, hunkEnd + 1).join("\n");
    const fence = markdownFenceFor(verbatimBlock);
    hunkParts.push(
      `Verbatim conflict block (exact \`oldText\` for \`edit\`):\n${fence}\n${verbatimBlock}\n${fence}`,
    );
    emittedLines += hunkLength;

    if (afterStart <= afterEnd) {
      const afterLines: Array<string> = [];
      for (let i = afterStart; i <= afterEnd; i += 1) {
        afterLines.push(`L${i + 1}: ${lines[i]!}`);
      }
      hunkParts.push(
        `Context after (L${afterStart + 1}-L${afterEnd + 1}):\n${afterLines.join("\n")}`,
      );
      emittedLines += afterLines.length;
    }

    output.push(hunkParts.join("\n"));
  }

  if (omittedHunks > 0) {
    output.push(
      `... (${omittedHunks} more conflict hunk${omittedHunks === 1 ? "" : "s"} omitted; read the file directly)`,
    );
  }
  return { rendered: output.join("\n\n"), spans };
}

function parseHeadMarkerLocation(
  line: string,
): { readonly filePath: string; readonly lineNumber: number } | null {
  if (!line.startsWith("HEAD:")) return null;
  const rest = line.slice("HEAD:".length);
  const firstColon = rest.indexOf(":");
  if (firstColon <= 0) return null;
  const filePath = rest.slice(0, firstColon);
  const afterPath = rest.slice(firstColon + 1);
  const secondColon = afterPath.indexOf(":");
  if (secondColon <= 0) return null;
  const lineNumber = Number(afterPath.slice(0, secondColon));
  if (!Number.isSafeInteger(lineNumber) || lineNumber <= 0) return null;
  return { filePath, lineNumber };
}

function filterHeadMarkersNearHunks(
  headMarkerLines: ReadonlyArray<string>,
  hunkSpansByFile: ReadonlyMap<string, ReadonlyArray<readonly [number, number]>>,
): ReadonlyArray<string> {
  return headMarkerLines.filter((line) => {
    const location = parseHeadMarkerLocation(line);
    if (location === null) return false;
    const spans = hunkSpansByFile.get(location.filePath);
    // Keep markers for files without working-tree conflict spans (e.g. modify/delete).
    if (!spans || spans.length === 0) return true;
    return spans.some(
      ([start, end]) =>
        location.lineNumber >= start - HEAD_MARKER_HUNK_PROXIMITY_LINES &&
        location.lineNumber <= end + HEAD_MARKER_HUNK_PROXIMITY_LINES,
    );
  });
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
 * Builds a compact inline context appendix for conflicted files: diff3 hunks first (so
 * verbatim blocks are never truncated), followed by recent upstream commit subjects,
 * nearby HEAD Fork add-on lines, and compact matching fork/addons.json entries.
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
          const extracted = extractConflictHunks(text);
          return { filePath, hunks: extracted.rendered, spans: extracted.spans };
        } catch {
          return {
            filePath,
            hunks: "(missing in working tree; modify/delete conflict)",
            spans: [] as ReadonlyArray<readonly [number, number]>,
          };
        }
      }),
    ),
  ]);

  const hunkSpansByFile = new Map<string, ReadonlyArray<readonly [number, number]>>(
    fileHunks.map(({ filePath, spans }) => [filePath, spans]),
  );

  const sections: Array<string> = [];

  // Put conflict hunks FIRST so verbatim `<<<<<<< ... >>>>>>>` blocks are never truncated.
  const hunkBlocks = fileHunks.map(({ filePath, hunks }) => `#### ${filePath}\n${hunks}`);
  sections.push(
    `### Conflict hunks (diff3, verbatim blocks + ±${CONFLICT_HUNK_CONTEXT_LINES} context lines)\n${hunkBlocks.join("\n\n")}`,
  );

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
  const nearbyHeadMarkers = filterHeadMarkersNearHunks(headMarkerLines, hunkSpansByFile);
  if (nearbyHeadMarkers.length > 0) {
    const shown = nearbyHeadMarkers.slice(0, HEAD_MARKER_MAX_LINES);
    const extra = nearbyHeadMarkers.length - shown.length;
    sections.push(
      `### Nearby HEAD ${FORK_MARKER} lines (within ±${HEAD_MARKER_HUNK_PROXIMITY_LINES} lines of conflict hunks; HEAD:path:line:text)\n${shown.join("\n")}${
        extra > 0 ? `\n... (${extra} more HEAD marker lines omitted)` : ""
      }`,
    );
  }

  if (manifest !== null) {
    const markerIds = parseMarkerIdsFromLines(
      nearbyHeadMarkers.length > 0 ? nearbyHeadMarkers : headMarkerLines,
    );
    const matchingAddOns = manifest.addons.filter(
      (addon) =>
        markerIds.has(addon.id) ||
        (addon.hooks?.some((hook) => pathSet.has(hook)) ?? false) ||
        (addon.unmarkedUpstreamEdits?.some((edit) => pathSet.has(edit)) ?? false) ||
        (addon.upstreamDeletions?.some((deletion) => pathSet.has(deletion.file)) ?? false),
    );
    if (matchingAddOns.length > 0) {
      const compactAddOns = matchingAddOns.map((addon) => {
        const relevantDeletions = addon.upstreamDeletions?.filter((deletion) =>
          pathSet.has(deletion.file),
        );
        return {
          id: addon.id,
          tier: addon.tier,
          title: addon.title,
          summary: addon.summary,
          ...(addon.hooks && addon.hooks.length > 0
            ? { hooks: addon.hooks.filter((hook) => pathSet.has(hook)) }
            : {}),
          ...(relevantDeletions && relevantDeletions.length > 0
            ? { upstreamDeletions: relevantDeletions }
            : {}),
          ...(addon.upstream ? { upstream: addon.upstream } : {}),
        };
      });
      sections.push(
        `### Matching fork/addons.json entries (keep listed upstreamDeletions deleted; do not re-introduce them)\n${JSON.stringify(compactAddOns, null, 2)}`,
      );
    }
  }

  const pack = sections.join("\n\n");
  return pack.length <= CONTEXT_PACK_MAX_CHARS
    ? pack
    : `${pack.slice(0, CONTEXT_PACK_MAX_CHARS)}\n... (context pack truncated; read remaining files directly)`;
}

export interface IndexedConflictHunk {
  readonly filePath: string;
  readonly hunkIndex: number;
  readonly rawBlock: string;
  readonly contextBefore: string;
  readonly contextAfter: string;
}

/**
 * Extracts structured, 1-indexed conflict hunks from a conflicted working-tree file,
 * preserving exact verbatim raw conflict blocks (including original line endings) and
 * surrounding context lines for single-turn structured JSON patching.
 */
export function extractIndexedConflictHunks(
  text: string,
  filePath = "",
): ReadonlyArray<IndexedConflictHunk> {
  const normalizedPath = normalizePosixPath(filePath);
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const lines = text.replace(/\r\n/gu, "\n").split("\n");
  const spans: Array<readonly [number, number]> = [];
  let openStart: number | null = null;

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]!;
    if (DIFF3_OURS_START.test(line)) {
      if (openStart === null) openStart = index;
    } else if (DIFF3_END.test(line) && openStart !== null) {
      spans.push([openStart, index]);
      openStart = null;
    }
  }
  if (openStart !== null) {
    spans.push([openStart, lines.length - 1]);
  }

  return spans.map(([hunkStart, hunkEnd], idx): IndexedConflictHunk => {
    const prevEnd = idx > 0 ? spans[idx - 1]![1] : -1;
    const nextStart = idx + 1 < spans.length ? spans[idx + 1]![0] : lines.length;
    const beforeStart = Math.max(prevEnd + 1, hunkStart - CONFLICT_HUNK_CONTEXT_LINES);
    const beforeEnd = hunkStart - 1;
    const afterStart = hunkEnd + 1;
    const afterEnd = Math.min(nextStart - 1, hunkEnd + CONFLICT_HUNK_CONTEXT_LINES);
    return {
      filePath: normalizedPath,
      hunkIndex: idx + 1,
      rawBlock: lines.slice(hunkStart, hunkEnd + 1).join(eol),
      contextBefore:
        beforeStart <= beforeEnd ? lines.slice(beforeStart, beforeEnd + 1).join("\n") : "",
      contextAfter: afterStart <= afterEnd ? lines.slice(afterStart, afterEnd + 1).join("\n") : "",
    };
  });
}

const DELIMITER_CHECKED_EXTENSIONS = new Set([
  ".ts",
  ".tsx",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
  ".mts",
  ".cts",
  ".css",
  ".jsonc",
]);

export type SingleTurnPatchDisposition =
  | {
      readonly path: string;
      readonly line: number;
      readonly status: "moved";
      readonly destination: string;
      readonly reason: string;
    }
  | {
      readonly path: string;
      readonly line: number;
      readonly status: "obsolete";
      readonly reason: string;
    };

export type SingleTurnPatchApplyResult =
  | {
      readonly ok: true;
      readonly writtenPaths: ReadonlyArray<string>;
      readonly dispositions: ReadonlyArray<SingleTurnPatchDisposition>;
    }
  | {
      readonly ok: false;
      readonly reason: string;
    };

/**
 * Builds a concise single-turn, zero-tool prompt asking the model to return ONE structured
 * JSON patch object covering every conflict hunk with no prose and no tool calls.
 */
export function buildSingleTurnPatchPrompt(
  repo: string,
  paths: ReadonlyArray<string>,
  contextPack: string,
): string {
  const normalizedPaths = paths.map(normalizePosixPath);
  const repoName = NodePath.basename(repo);
  return [
    `Resolve merge conflicts in ${repoName} for: ${normalizedPaths.join(", ")}.`,
    "Rules: Keep upstream's text and code everywhere; never revert or reword an upstream change. Every fork line in an upstream file carries `Fork add-on(<id>)` on that line; keep each marker's id when moving it and preserve fork behavior without recreating obsolete upstream scaffolding. Never add markers to lines that do not carry fork behavior.",
    'Output ONLY ONE valid JSON object matching this exact schema (no prose, no explanation, no tool calls): {"resolutions":[{"path":"<relative path>","hunkIndex":1,"replacement":"<exact replacement text for the conflict block, with original indentation and zero conflict markers>"}],"dispositions":[{"path":"<HEAD path>","line":123,"status":"moved"|"obsolete","destination":"<current path, moved only>","reason":"<one sentence>"}]}',
    'Requirements: Include one entry in "resolutions" for EVERY (path, hunkIndex) listed below. "replacement" replaces the entire verbatim `<<<<<<< ... >>>>>>>` block (use "" only to delete the entire block) and must contain zero conflict markers (`<<<<<<<`, `|||||||`, `=======`, `>>>>>>>`). Omit "dispositions" or set it to [] if all `Fork add-on` lines stay in place.',
    contextPack,
  ]
    .filter((section) => section.length > 0)
    .join("\n\n");
}

function extractJsonObjectFromOutput(rawOutput: string): Record<string, unknown> | null {
  const trimmed = rawOutput.trim();
  if (trimmed.length === 0) return null;

  const direct = parseJsonObject(trimmed);
  if (direct !== null) return direct;

  // Prefer the last fenced JSON/code block if the model wrapped its JSON output.
  const openings = Array.from(trimmed.matchAll(/^```(?:json)?[ \t]*\r?$/gmu));
  for (let index = openings.length - 1; index >= 0; index -= 1) {
    const opening = openings[index]!;
    const body = trimmed.slice(opening.index + opening[0].length);
    const closing = /^```[ \t]*\r?$/mu.exec(body);
    if (!closing) continue;
    const candidate = parseJsonObject(body.slice(0, closing.index).trim());
    if (candidate !== null) return candidate;
  }

  const firstBrace = trimmed.indexOf("{");
  const lastBrace = trimmed.lastIndexOf("}");
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    return parseJsonObject(trimmed.slice(firstBrace, lastBrace + 1));
  }
  return null;
}

function containsAnyConflictMarker(text: string): boolean {
  for (const line of text.replace(/\r\n/gu, "\n").split("\n")) {
    if (
      DIFF3_OURS_START.test(line) ||
      DIFF3_BASE_START.test(line) ||
      DIFF3_THEIRS_START.test(line) ||
      DIFF3_END.test(line)
    ) {
      return true;
    }
  }
  return false;
}

function containsRemainingConflictMarker(text: string): boolean {
  for (const line of text.replace(/\r\n/gu, "\n").split("\n")) {
    if (DIFF3_OURS_START.test(line) || DIFF3_END.test(line)) {
      return true;
    }
  }
  return false;
}

function extractHunkBranches(rawBlock: string): {
  readonly ours: ReadonlyArray<string>;
  readonly theirs: ReadonlyArray<string>;
} {
  const lines = rawBlock.replace(/\r\n/gu, "\n").split("\n");
  const ours: Array<string> = [];
  const theirs: Array<string> = [];
  let section: "none" | "ours" | "base" | "theirs" = "none";

  for (const line of lines) {
    if (DIFF3_OURS_START.test(line)) {
      section = "ours";
    } else if (DIFF3_BASE_START.test(line)) {
      section = "base";
    } else if (DIFF3_THEIRS_START.test(line)) {
      section = "theirs";
    } else if (DIFF3_END.test(line)) {
      section = "none";
    } else if (section === "ours") {
      ours.push(line);
    } else if (section === "theirs") {
      theirs.push(line);
    }
  }
  return { ours, theirs };
}

function parseDispositionsField(
  raw: unknown,
):
  | { readonly ok: true; readonly dispositions: ReadonlyArray<SingleTurnPatchDisposition> }
  | { readonly ok: false; readonly reason: string } {
  if (raw === undefined) return { ok: true, dispositions: [] };
  if (!Array.isArray(raw)) {
    return { ok: false, reason: "dispositions field must be an array" };
  }
  const parsed: Array<SingleTurnPatchDisposition> = [];
  for (const entry of raw) {
    if (!isPlainObject(entry)) {
      return { ok: false, reason: "each disposition entry must be an object" };
    }
    const { path, line, status, destination, reason } = entry;
    if (
      typeof path !== "string" ||
      typeof line !== "number" ||
      !Number.isInteger(line) ||
      line <= 0 ||
      typeof reason !== "string"
    ) {
      return { ok: false, reason: "invalid disposition entry fields" };
    }
    if (status === "moved") {
      if (typeof destination !== "string" || destination.trim().length === 0) {
        return { ok: false, reason: "moved disposition requires a non-empty destination" };
      }
      parsed.push({ path, line, status: "moved", destination, reason });
    } else if (status === "obsolete") {
      parsed.push({ path, line, status: "obsolete", reason });
    } else {
      return { ok: false, reason: "disposition status must be moved or obsolete" };
    }
  }
  return { ok: true, dispositions: parsed };
}

/**
 * Parses and validates a single-turn structured JSON patch response in memory, verifying every
 * expected `(path, hunkIndex)`, zero conflict markers, and delimiter/JSON validity before
 * writing all files atomically. Leaves the working tree untouched if any validation fails.
 */
export async function applySingleTurnPatchResponse(
  repo: string,
  rawOutput: string,
  expectedHunks: ReadonlyArray<IndexedConflictHunk>,
): Promise<SingleTurnPatchApplyResult> {
  if (expectedHunks.length === 0) {
    return { ok: false, reason: "no expected conflict hunks" };
  }

  const parsed = extractJsonObjectFromOutput(rawOutput);
  if (parsed === null) {
    return { ok: false, reason: "response did not contain a valid JSON object" };
  }

  if (!Array.isArray(parsed.resolutions)) {
    return { ok: false, reason: "response JSON missing resolutions array" };
  }

  const parsedDispositions = parseDispositionsField(parsed.dispositions);
  if (!parsedDispositions.ok) {
    return { ok: false, reason: parsedDispositions.reason };
  }

  const expectedByKey = new Map<string, IndexedConflictHunk>();
  const hunksByFile = new Map<string, Array<IndexedConflictHunk>>();
  for (const hunk of expectedHunks) {
    const filePath = normalizePosixPath(hunk.filePath);
    if (filePath.length === 0 || !Number.isInteger(hunk.hunkIndex) || hunk.hunkIndex <= 0) {
      return { ok: false, reason: "invalid expected hunk metadata" };
    }
    const key = `${filePath}::${hunk.hunkIndex}`;
    if (expectedByKey.has(key)) {
      return { ok: false, reason: `duplicate expected hunk ${key}` };
    }
    const normalizedHunk: IndexedConflictHunk = { ...hunk, filePath };
    expectedByKey.set(key, normalizedHunk);
    const list = hunksByFile.get(filePath);
    if (list) list.push(normalizedHunk);
    else hunksByFile.set(filePath, [normalizedHunk]);
  }

  const replacementsByKey = new Map<string, string>();
  for (const entry of parsed.resolutions) {
    if (!isPlainObject(entry)) {
      return { ok: false, reason: "each resolution entry must be an object" };
    }
    const { path: rawPath, hunkIndex, replacement } = entry;
    if (
      typeof rawPath !== "string" ||
      typeof hunkIndex !== "number" ||
      !Number.isInteger(hunkIndex) ||
      typeof replacement !== "string"
    ) {
      return { ok: false, reason: "resolution entry has invalid path, hunkIndex, or replacement" };
    }
    const filePath = normalizePosixPath(rawPath);
    const key = `${filePath}::${hunkIndex}`;
    if (!expectedByKey.has(key)) {
      return { ok: false, reason: `unexpected resolution for ${filePath}#${hunkIndex}` };
    }
    if (replacementsByKey.has(key)) {
      return { ok: false, reason: `duplicate resolution for ${filePath}#${hunkIndex}` };
    }
    if (containsAnyConflictMarker(replacement)) {
      return {
        ok: false,
        reason: `replacement for ${filePath}#${hunkIndex} contains conflict markers`,
      };
    }
    replacementsByKey.set(key, replacement);
  }

  if (replacementsByKey.size !== expectedByKey.size) {
    for (const [key, hunk] of expectedByKey) {
      if (!replacementsByKey.has(key)) {
        return { ok: false, reason: `missing resolution for ${hunk.filePath}#${hunk.hunkIndex}` };
      }
    }
    return { ok: false, reason: "missing expected hunk resolutions" };
  }

  const plannedWrites: Array<{
    readonly filePath: string;
    readonly fullPath: string;
    readonly original: string;
    readonly updated: string;
  }> = [];

  for (const [filePath, fileHunks] of hunksByFile) {
    const fullPath = NodePath.join(repo, filePath);
    let original: string;
    try {
      original = await NodeFSP.readFile(fullPath, "utf8");
    } catch {
      return { ok: false, reason: `could not read conflicted file ${filePath}` };
    }

    const sortedHunks = [...fileHunks].sort((a, b) => a.hunkIndex - b.hunkIndex);
    const eol = original.includes("\r\n") ? "\r\n" : "\n";
    let updated = original;
    let nonConflictSkeleton = original;
    let searchOffset = 0;
    let skeletonOffset = 0;

    for (const hunk of sortedHunks) {
      const matchIndex = updated.indexOf(hunk.rawBlock, searchOffset);
      if (matchIndex < 0) {
        return {
          ok: false,
          reason: `verbatim conflict block not found for ${filePath}#${hunk.hunkIndex}`,
        };
      }

      const rawReplacement = replacementsByKey.get(`${filePath}::${hunk.hunkIndex}`)!;
      let normalizedReplacement = rawReplacement.replace(/\r\n/gu, "\n").replace(/\n/gu, eol);
      let replaceStart = matchIndex;
      let replaceEnd = matchIndex + hunk.rawBlock.length;

      if (normalizedReplacement.length === 0) {
        if (updated.startsWith(eol, replaceEnd)) {
          replaceEnd += eol.length;
        } else if (
          replaceStart >= eol.length &&
          updated.slice(replaceStart - eol.length, replaceStart) === eol
        ) {
          replaceStart -= eol.length;
        }
      } else if (
        normalizedReplacement.endsWith(eol) &&
        !hunk.rawBlock.endsWith(eol) &&
        updated.startsWith(eol, replaceEnd)
      ) {
        normalizedReplacement = normalizedReplacement.slice(0, -eol.length);
      }

      updated = updated.slice(0, replaceStart) + normalizedReplacement + updated.slice(replaceEnd);
      searchOffset = replaceStart + normalizedReplacement.length;

      const skelIndex = nonConflictSkeleton.indexOf(hunk.rawBlock, skeletonOffset);
      if (skelIndex >= 0) {
        nonConflictSkeleton =
          nonConflictSkeleton.slice(0, skelIndex) +
          nonConflictSkeleton.slice(skelIndex + hunk.rawBlock.length);
        skeletonOffset = skelIndex;
      }
    }

    if (containsRemainingConflictMarker(updated)) {
      return { ok: false, reason: `conflict markers remained in ${filePath}` };
    }

    const extension = NodePath.extname(filePath).toLowerCase();
    if (extension === ".json") {
      try {
        JSON.parse(updated);
      } catch {
        return { ok: false, reason: `patched JSON is invalid in ${filePath}` };
      }
    } else if (DELIMITER_CHECKED_EXTENSIONS.has(extension)) {
      const updatedLines = updated.replace(/\r\n/gu, "\n").split("\n");
      if (!areDelimitersBalanced(updatedLines)) {
        const skeletonLines = nonConflictSkeleton.replace(/\r\n/gu, "\n").split("\n");
        if (areDelimitersBalanced(skeletonLines)) {
          return { ok: false, reason: `unbalanced delimiters after patching ${filePath}` };
        }
        // Surrounding file contains JSX apostrophes or regex literals outside the conflict;
        // still require every replacement whose original branch was balanced to be balanced.
        for (const hunk of sortedHunks) {
          const replacement = replacementsByKey.get(`${filePath}::${hunk.hunkIndex}`)!;
          const replacementLines = replacement.replace(/\r\n/gu, "\n").split("\n");
          const branches = extractHunkBranches(hunk.rawBlock);
          if (
            (areDelimitersBalanced(branches.ours) || areDelimitersBalanced(branches.theirs)) &&
            !areDelimitersBalanced(replacementLines)
          ) {
            return {
              ok: false,
              reason: `unbalanced delimiters in replacement for ${filePath}#${hunk.hunkIndex}`,
            };
          }
        }
      }
    }

    plannedWrites.push({ filePath, fullPath, original, updated });
  }

  // Every file validated cleanly in memory; now write all files and roll back on any I/O error.
  const written: Array<{ readonly fullPath: string; readonly original: string }> = [];
  try {
    for (const plan of plannedWrites) {
      await NodeFSP.writeFile(plan.fullPath, plan.updated, "utf8");
      written.push({ fullPath: plan.fullPath, original: plan.original });
    }
  } catch (error) {
    for (const prior of written) {
      try {
        await NodeFSP.writeFile(prior.fullPath, prior.original, "utf8");
      } catch {
        // Best-effort rollback of already-written files.
      }
    }
    return {
      ok: false,
      reason: `failed writing patched files: ${error instanceof Error ? error.message : String(error)}`,
    };
  }

  return {
    ok: true,
    writtenPaths: plannedWrites.map((plan) => plan.filePath),
    dispositions: parsedDispositions.dispositions,
  };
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
