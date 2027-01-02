/**
 * Fork add-on(agent-instructions): read-only `t3_cold_archive_read` slice/grep tool.
 * Strictly validates content-addressed markers and bounds output size and regex complexity.
 */
import { NonNegativeInt, PositiveInt, TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import { parseColdArchiveMarker } from "@t3tools/contracts/forkExports";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as McpSchema from "effect/ai/McpSchema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";

import * as ServerConfig from "../config.ts";
import { resolveOutputAsync } from "../thread-retention/ColdArchive.ts";
import * as McpInvocationContext from "./McpInvocationContext.ts";
import * as McpToolAccess from "./McpToolAccess.ts";

export const COLD_ARCHIVE_READ_TOOL_NAME = "t3_cold_archive_read";

export const DEFAULT_SLICE_LIMIT_CHARS = 8_000;
export const MAX_SLICE_LIMIT_CHARS = 16_000;
export const DEFAULT_GREP_LIMIT_MATCHES = 50;
export const MAX_GREP_LIMIT_MATCHES = 100;
export const MAX_GREP_RESPONSE_CHARS = 16_000;
export const MAX_GREP_LINE_CHARS = 1_000;
export const MAX_PATTERN_LENGTH = 512;

export const ColdArchiveReadMode = Schema.Literals(["slice", "grep"]);
export type ColdArchiveReadMode = typeof ColdArchiveReadMode.Type;

export const ColdArchiveReadInput = Schema.Struct({
  marker: TrimmedNonEmptyString,
  mode: ColdArchiveReadMode,
  offset: Schema.optional(NonNegativeInt),
  limit: Schema.optional(PositiveInt),
  pattern: Schema.optional(Schema.String.check(Schema.isMaxLength(MAX_PATTERN_LENGTH))),
  caseSensitive: Schema.optional(Schema.Boolean),
});
export type ColdArchiveReadInput = typeof ColdArchiveReadInput.Type;

export const ColdArchiveGrepMatch = Schema.Struct({
  lineNumber: PositiveInt,
  line: Schema.String,
});
export type ColdArchiveGrepMatch = typeof ColdArchiveGrepMatch.Type;

export const ColdArchiveReadResult = Schema.Struct({
  marker: Schema.String,
  mode: ColdArchiveReadMode,
  codec: Schema.Literals(["zstd", "gzip"]),
  totalBytes: NonNegativeInt,
  totalChars: NonNegativeInt,
  totalLines: NonNegativeInt,
  offset: NonNegativeInt,
  limit: PositiveInt,
  hasMore: Schema.Boolean,
  nextOffset: Schema.optional(NonNegativeInt),
  content: Schema.optional(Schema.String),
  pattern: Schema.optional(Schema.String),
  totalMatches: Schema.optional(NonNegativeInt),
  matches: Schema.optional(Schema.Array(ColdArchiveGrepMatch)),
});
export type ColdArchiveReadResult = typeof ColdArchiveReadResult.Type;

const invalidRequest = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });

const notFound = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });

// Reject obvious catastrophic-backtracking nested quantifiers before compiling a regex.
const NESTED_QUANTIFIER_PATTERN = /\((?:[^()\\]|\\.)*[+*](?:[^()\\]|\\.)*\)[+*?{]/;

function compileSafeGrepRegex(pattern: string, caseSensitive: boolean): RegExp | string {
  if (pattern.length === 0) {
    return "pattern is required and must be non-empty when mode is 'grep'.";
  }
  if (pattern.length > MAX_PATTERN_LENGTH) {
    return `pattern exceeds the maximum length of ${MAX_PATTERN_LENGTH} characters.`;
  }
  if (NESTED_QUANTIFIER_PATTERN.test(pattern)) {
    return "pattern contains nested quantifiers and was rejected for safety; use a simpler expression.";
  }
  try {
    return new RegExp(pattern, caseSensitive ? "u" : "iu");
  } catch (error) {
    return `Invalid grep pattern: ${error instanceof Error ? error.message : String(error)}`;
  }
}

function countLines(text: string): number {
  if (text.length === 0) return 0;
  let lines = 1;
  for (let index = 0; index < text.length; index += 1) {
    if (text.charCodeAt(index) === 0x0a) lines += 1;
  }
  return lines;
}

/**
 * Pure read-only cold-archive slice/grep reader. Decompresses a validated
 * content-addressed cold-archive marker under `baseDir` and returns only the
 * requested bounded slice or grep matches.
 */
export const readColdArchiveSlice = Effect.fn("forkColdArchiveTool.readColdArchiveSlice")(
  function* (
    baseDir: string,
    input: ColdArchiveReadInput,
  ): Effect.fn.Return<ColdArchiveReadResult, OrchestratorMcpFailure> {
    const parsedMarker = parseColdArchiveMarker(input.marker);
    if (parsedMarker === null) {
      return yield* invalidRequest(
        "Invalid cold archive marker. Expected [cold-archive:<zstd|gzip>:<sha256>:<bytes>].",
      );
    }

    const trimmedMarker = input.marker.trim();
    const resolved = yield* Effect.promise(() => resolveOutputAsync(baseDir, trimmedMarker));
    if (resolved === trimmedMarker) {
      return yield* notFound(
        `Cold archive entry for ${parsedMarker.sha256.slice(0, 12)} was not found.`,
      );
    }

    const totalChars = resolved.length;
    const totalLines = countLines(resolved);

    if (input.mode === "slice") {
      const offset = Math.min(totalChars, Math.max(0, input.offset ?? 0));
      const limit = Math.min(
        MAX_SLICE_LIMIT_CHARS,
        Math.max(1, input.limit ?? DEFAULT_SLICE_LIMIT_CHARS),
      );
      const end = Math.min(totalChars, offset + limit);
      const content = resolved.slice(offset, end);
      const hasMore = end < totalChars;
      return {
        marker: trimmedMarker,
        mode: "slice" as const,
        codec: parsedMarker.codec,
        totalBytes: parsedMarker.bytes,
        totalChars,
        totalLines,
        offset,
        limit,
        hasMore,
        ...(hasMore ? { nextOffset: end } : {}),
        content,
      };
    }

    const pattern = input.pattern ?? "";
    const compiled = compileSafeGrepRegex(pattern, input.caseSensitive === true);
    if (typeof compiled === "string") {
      return yield* invalidRequest(compiled);
    }

    const offset = Math.max(0, input.offset ?? 0);
    const limit = Math.min(
      MAX_GREP_LIMIT_MATCHES,
      Math.max(1, input.limit ?? DEFAULT_GREP_LIMIT_MATCHES),
    );
    const lines = resolved.split(/\r?\n/);
    const matches: Array<ColdArchiveGrepMatch> = [];
    let totalMatches = 0;
    let emittedChars = 0;
    let truncatedByBudget = false;

    for (let index = 0; index < lines.length; index += 1) {
      const rawLine = lines[index] ?? "";
      const testWindow =
        rawLine.length > MAX_GREP_LINE_CHARS * 4
          ? rawLine.slice(0, MAX_GREP_LINE_CHARS * 4)
          : rawLine;
      if (!compiled.test(testWindow)) continue;
      totalMatches += 1;
      if (totalMatches <= offset) continue;
      if (matches.length >= limit || truncatedByBudget) continue;

      const clippedLine =
        rawLine.length <= MAX_GREP_LINE_CHARS
          ? rawLine
          : `${rawLine.slice(0, MAX_GREP_LINE_CHARS - 3)}...`;
      if (emittedChars + clippedLine.length > MAX_GREP_RESPONSE_CHARS && matches.length > 0) {
        truncatedByBudget = true;
        continue;
      }
      emittedChars += clippedLine.length;
      matches.push({ lineNumber: index + 1, line: clippedLine });
    }

    const hasMore = totalMatches > offset + matches.length;
    return {
      marker: trimmedMarker,
      mode: "grep" as const,
      codec: parsedMarker.codec,
      totalBytes: parsedMarker.bytes,
      totalChars,
      totalLines,
      offset,
      limit,
      hasMore,
      ...(hasMore ? { nextOffset: offset + matches.length } : {}),
      pattern,
      totalMatches,
      matches,
    };
  },
);

/** Reads a cold-archive slice or grep query using the server's configured `stateDir`. */
export const t3ColdArchiveRead = Effect.fn("forkColdArchiveTool.t3ColdArchiveRead")(function* (
  input: ColdArchiveReadInput,
) {
  const { stateDir } = yield* ServerConfig.ServerConfig;
  return yield* readColdArchiveSlice(stateDir, input);
});

export const ColdArchiveReadTool = Tool.make(COLD_ARCHIVE_READ_TOOL_NAME, {
  description:
    "Read a bounded slice or grep matching lines from a zstd/gzip cold-archived tool output marker ([cold-archive:...]) without re-running the original command.",
  parameters: ColdArchiveReadInput,
  success: ColdArchiveReadResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [ServerConfig.ServerConfig],
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

export const ColdArchiveReadToolkit = Toolkit.make(ColdArchiveReadTool);

export const coldArchiveReadLayer = McpToolAccess.toLayer(ColdArchiveReadToolkit, {
  [COLD_ARCHIVE_READ_TOOL_NAME]: McpToolAccess.reads((params) => t3ColdArchiveRead(params)),
});
