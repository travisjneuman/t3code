/**
 * Bounded in-memory verbatim tool-loop watcher for T3-managed delegated worker turns.
 * Fork add-on: tool-loop-guard.
 */
// oxlint-disable-next-line effecttsgo/node-builtin-import -- synchronous SHA-256 hashing avoids retaining raw tool inputs or outputs in memory
import * as NodeCrypto from "node:crypto";

import {
  MessageId,
  type ProviderSessionId,
  type ProviderThreadId,
  type ProviderTurnId,
  type ThreadId,
} from "@t3tools/contracts/baseSchemas";
import {
  DEFAULT_TOOL_LOOP_GUARD_MODE,
  SEMANTIC_NO_PROGRESS_THRESHOLD,
  type ForcedStrategyPivotAdvisory,
  type ToolLoopGuardMode,
  type ToolLoopIncidentKind,
  type ToolLoopNoProgressTuple,
} from "@t3tools/contracts/forkExports";
import {
  isOrchestrationV2WorkActive,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import type { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import type * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import type * as ServerSettings from "../serverSettings.ts";

const MIN_CYCLE_PERIOD = 1;
const MAX_CYCLE_PERIOD = 8;
const REQUIRED_FULL_REPEATS = 3;
/** Enough to hold the longest cycle (period 8 * 3 = 24) with small headroom. */
const MAX_SIGNATURES_PER_TURN = MAX_CYCLE_PERIOD * REQUIRED_FULL_REPEATS + 8;
const MAX_SEEN_OPERATIONS_PER_TURN = 512;
const MAX_TRACKED_TURNS = 128;
const MAX_TRACKED_FILES_PER_TURN = 128;
const MAX_DELEGATED_CACHE_ENTRIES = 256;

const ANSI_ESCAPE_RE = /\u001b\[[0-9;]*[a-zA-Z]/g;
const ISO_TIMESTAMP_RE =
  /\b\d{4}-\d{2}-\d{2}t\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:z|[+-]\d{2}:?\d{2})?\b/gi;
const CLOCK_TIME_RE = /\b\d{1,2}:\d{2}:\d{2}(?:\.\d+)?\b/g;
const UUID_RE = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;
const HEX_ADDR_RE = /\b0x[0-9a-f]{4,}\b/gi;
const LONG_HEX_RE = /\b[0-9a-f]{16,}\b/gi;
const PID_RE = /\b(?:pid|process)\s*[=:]?\s*\d+\b/gi;
const DURATION_RE = /\b\d+(?:\.\d+)?\s*(?:ms|s|sec|secs|seconds|µs|us|ns)\b/gi;
const EPOCH_MS_RE = /\b1[6-9]\d{11}\b/g;

const WAIT_OR_SLEEP_COMMAND_PATTERN =
  /^\s*(?:sleep|wait|timeout|start-sleep|ping|watch|tail\s+-f)\b|\bsleep\s+\d+(?:\.\d+)?\b/i;
const WAIT_OR_SLEEP_TOOL_PATTERN =
  /^(?:sleep|wait|wait_for|delay|poll|schedule|watch|timer)(?:$|[_-])/i;

interface ToolObservation {
  readonly signature: string;
  readonly toolName: string;
}

interface SemanticFailureObservation {
  readonly toolName: string;
  readonly argHash: string;
  readonly normalizedErrorSignature: string;
}

export interface ToolLoopIncident {
  readonly kind: ToolLoopIncidentKind;
  readonly threadId: ThreadId;
  readonly providerThreadId: ProviderThreadId;
  readonly providerTurnId: ProviderTurnId;
  readonly period: number;
  readonly repeats: number;
  readonly tools: ReadonlyArray<string>;
  readonly cycleHash: string;
  readonly forcedStrategyPivot?: ForcedStrategyPivotAdvisory;
}

const MAX_HASH_SLICE_CHARS = 8 * 1024;
const MAX_SEEN_DIFF_STAT_HASHES = 16;

interface TurnWindow {
  readonly threadId: ThreadId;
  readonly providerThreadId: ProviderThreadId;
  readonly providerTurnId: ProviderTurnId;
  readonly seenOperationIds: Set<string>;
  readonly entries: ToolObservation[];
  readonly fileDiffStats: Map<string, string>;
  readonly touchedFiles: Set<string>;
  readonly seenDiffStatHashes: Set<string>;
  diffStatHash: string;
  reportedCycleKey: string | null;
  semanticLastTupleKey: string | null;
  semanticZeroProgressCycles: number;
  semanticDistinctArgHashes: Set<string>;
  semanticTools: Set<string>;
  reportedSemanticTupleKey: string | null;
  steeredPivotKeys: Set<string>;
  interrupted: boolean;
}

/** O(1) bounded SHA-256 over head 8 KiB + tail 8 KiB + length so 128 KiB+ tool outputs never stall the event loop. */
function sha256Hex(value: string): string {
  const hash = NodeCrypto.createHash("sha256");
  if (value.length <= MAX_HASH_SLICE_CHARS * 2) {
    return hash.update(value).digest("hex");
  }
  hash.update(value.slice(0, MAX_HASH_SLICE_CHARS));
  hash.update(`\0len:${value.length}\0`);
  hash.update(value.slice(-MAX_HASH_SLICE_CHARS));
  return hash.digest("hex");
}

const EMPTY_DIFF_STAT_HASH = sha256Hex("empty-diff-stat").slice(0, 16);

/**
 * Strips volatile noise (ANSI codes, timestamps, PIDs, UUIDs, hex addresses, durations) and
 * returns a short SHA-256 signature so no raw tool output or secret is retained in memory.
 */
export function normalizeErrorSignature(rawError: string): string {
  const cleaned = rawError
    .replace(/\r\n/g, "\n")
    .replace(ANSI_ESCAPE_RE, "")
    .replace(ISO_TIMESTAMP_RE, "<ts>")
    .replace(CLOCK_TIME_RE, "<time>")
    .replace(UUID_RE, "<uuid>")
    .replace(HEX_ADDR_RE, "<hex>")
    .replace(LONG_HEX_RE, "<hash>")
    .replace(PID_RE, "<pid>")
    .replace(DURATION_RE, "<dur>")
    .replace(EPOCH_MS_RE, "<epoch>")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();
  const bounded =
    cleaned.length <= 400 ? cleaned : `${cleaned.slice(0, 240)}\0${cleaned.slice(-160)}`;
  return `err:${sha256Hex(bounded).slice(0, 16)}`;
}

function computeDiffStatHash(fileDiffStats: ReadonlyMap<string, string>): string {
  if (fileDiffStats.size === 0) return EMPTY_DIFF_STAT_HASH;
  const serialized = [...fileDiffStats.entries()]
    .toSorted(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
    .map(([file, stat]) => `${file}=${stat}`)
    .join("\n");
  return sha256Hex(serialized).slice(0, 16);
}

function extractDynamicToolErrorText(output: unknown): string | null {
  if (output === null || output === undefined) return null;
  if (typeof output === "string") {
    const trimmed = output.trim();
    if (/^(?:error|failed|exception|fatal)\b[:\s]/i.test(trimmed)) {
      return trimmed;
    }
    return null;
  }
  if (typeof output === "object") {
    const record = output as Record<string, unknown>;
    if (record.isError === true || record.ok === false || record.success === false) {
      return stableSerialize(record.error ?? record.message ?? record);
    }
    if (typeof record.error === "string" && record.error.trim().length > 0) {
      return record.error;
    }
    if (record.error !== undefined && record.error !== null) {
      return stableSerialize(record.error);
    }
  }
  return null;
}

function normalizeWhitespace(value: string): string {
  return value.replace(/\r\n/g, "\n").trim().replace(/\s+/g, " ");
}

function normalizeOutputText(value: string): string {
  return value.replace(/\r\n/g, "\n").trim();
}

function stableSerialize(value: unknown, depth = 0): string {
  if (depth > 6) return '"[max-depth]"';
  if (value === null || value === undefined) return "null";
  if (typeof value === "string") return JSON.stringify(value);
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (Array.isArray(value)) {
    return `[${value.map((entry) => stableSerialize(entry, depth + 1)).join(",")}]`;
  }
  if (typeof value === "object") {
    const keys = Object.keys(value as Record<string, unknown>).sort();
    return `{${keys
      .map(
        (key) =>
          `${JSON.stringify(key)}:${stableSerialize((value as Record<string, unknown>)[key], depth + 1)}`,
      )
      .join(",")}}`;
  }
  return JSON.stringify(String(value));
}

function isWaitOrSleepCommand(command: string): boolean {
  return WAIT_OR_SLEEP_COMMAND_PATTERN.test(command);
}

function isWaitOrSleepTool(toolName: string): boolean {
  return WAIT_OR_SLEEP_TOOL_PATTERN.test(toolName.trim());
}

type Classification =
  | { readonly kind: "ignore" }
  | {
      readonly kind: "progress";
      readonly fileUpdates?: ReadonlyArray<{ readonly path: string; readonly statHash: string }>;
      readonly finalAnswer?: boolean;
    }
  | {
      readonly kind: "observe";
      readonly observation?: ToolObservation;
      readonly semanticFailure?: SemanticFailureObservation;
    };

/**
 * Classifies a settled turn item without retaining raw content or secrets.
 * In-flight items, streaming items, and explicit wait/sleep/monitor actions are ignored.
 * Successful workspace mutations reset the cycle window as real progress (and update diff-stat
 * tracking for semantic no-progress detection).
 */
function classifySettledTurnItem(item: OrchestrationV2TurnItem): Classification {
  if (isOrchestrationV2WorkActive(item.status)) {
    return { kind: "ignore" };
  }

  switch (item.type) {
    case "file_change": {
      if (item.status === "completed") {
        const diffDigest = sha256Hex(
          `${item.operation ?? ""}\0a:${item.additions ?? 0}\0d:${item.deletions ?? 0}\0${item.diffStr ?? item.newStr ?? ""}`,
        ).slice(0, 16);
        const fileUpdates: Array<{ readonly path: string; readonly statHash: string }> = [
          { path: item.fileName, statHash: diffDigest },
        ];
        for (const change of item.changes ?? []) {
          if (change.path !== item.fileName) {
            fileUpdates.push({
              path: change.path,
              statHash: sha256Hex(`${change.operation}\0${change.path}\0${diffDigest}`).slice(
                0,
                16,
              ),
            });
          }
        }
        return { kind: "progress", fileUpdates };
      }
      const targetHash = sha256Hex(
        `${item.fileName}\0${item.operation ?? ""}\0${item.changes?.length ?? 0}\0${item.diffStr ?? item.newStr ?? ""}`,
      );
      const resultHash = sha256Hex(
        `${item.status}\0a:${item.additions ?? 0}\0d:${item.deletions ?? 0}`,
      );
      return {
        kind: "observe",
        observation: {
          toolName: "file_change",
          signature: sha256Hex(`file_change\0${targetHash}\0${resultHash}`),
        },
        semanticFailure: {
          toolName: "file_change",
          argHash: targetHash,
          normalizedErrorSignature: normalizeErrorSignature(
            `file_change:${item.status}:${item.fileName}:${item.operation ?? ""}`,
          ),
        },
      };
    }

    case "command_execution": {
      if (item.monitor === true || item.completionWake === "always") {
        return { kind: "ignore" };
      }
      const normalizedInput = normalizeWhitespace(item.input);
      if (isWaitOrSleepCommand(normalizedInput)) {
        return { kind: "ignore" };
      }
      const targetHash = sha256Hex(normalizedInput);
      const outputText = normalizeOutputText(item.output ?? "");
      const outputHash = sha256Hex(outputText);
      const resultHash = sha256Hex(
        `${item.status}\0exit:${item.exitCode ?? "none"}\0fail:${item.outputIndicatesFailure ? 1 : 0}\0omitted:${item.outputOmitted ? 1 : 0}\0${outputHash}`,
      );
      const failed =
        item.status === "failed" ||
        item.outputIndicatesFailure === true ||
        (item.exitCode !== undefined && item.exitCode !== 0);
      return {
        kind: "observe",
        observation: {
          toolName: "command_execution",
          signature: sha256Hex(`command_execution\0${targetHash}\0${resultHash}`),
        },
        ...(failed
          ? {
              semanticFailure: {
                toolName: "command_execution",
                argHash: targetHash,
                normalizedErrorSignature: normalizeErrorSignature(
                  outputText.length > 0 ? outputText : `exit:${item.exitCode ?? item.status}`,
                ),
              },
            }
          : {}),
      };
    }

    case "file_search": {
      const targetHash = sha256Hex(normalizeWhitespace(item.pattern ?? ""));
      const resultsFingerprint = (item.results ?? [])
        .map((result) => `${result.fileName}:${result.line ?? 0}:${result.column ?? 0}`)
        .join("\n");
      const resultHash = sha256Hex(
        `${item.status}\0n:${item.results?.length ?? 0}\0${sha256Hex(resultsFingerprint)}`,
      );
      return {
        kind: "observe",
        observation: {
          toolName: "file_search",
          signature: sha256Hex(`file_search\0${targetHash}\0${resultHash}`),
        },
      };
    }

    case "web_search": {
      const targetHash = sha256Hex(
        (item.patterns ?? []).map((pattern) => normalizeWhitespace(pattern)).join("\0"),
      );
      const resultsFingerprint = (item.results ?? [])
        .map((result) => `${result.url ?? ""}\0${result.title ?? ""}`)
        .join("\n");
      const resultHash = sha256Hex(
        `${item.status}\0n:${item.results?.length ?? 0}\0${sha256Hex(resultsFingerprint)}`,
      );
      return {
        kind: "observe",
        observation: {
          toolName: "web_search",
          signature: sha256Hex(`web_search\0${targetHash}\0${resultHash}`),
        },
      };
    }

    case "dynamic_tool": {
      const normalizedTool = (item.toolName ?? "unknown").trim().toLowerCase() || "unknown";
      if (isWaitOrSleepTool(normalizedTool)) {
        return { kind: "ignore" };
      }
      const toolName = `dynamic_tool:${normalizedTool}`;
      const targetHash = sha256Hex(stableSerialize(item.input));
      const outputHash = sha256Hex(stableSerialize(item.output ?? null));
      const resultHash = sha256Hex(
        `${item.status}\0omitted:${item.outputOmitted ? 1 : 0}\0${outputHash}`,
      );
      const dynamicErrorText =
        item.status === "failed"
          ? (extractDynamicToolErrorText(item.output) ??
            `${toolName}:${item.status}:${stableSerialize(item.output ?? null)}`)
          : extractDynamicToolErrorText(item.output);
      return {
        kind: "observe",
        observation: {
          toolName,
          signature: sha256Hex(`${toolName}\0${targetHash}\0${resultHash}`),
        },
        ...(dynamicErrorText !== null
          ? {
              semanticFailure: {
                toolName,
                argHash: targetHash,
                normalizedErrorSignature: normalizeErrorSignature(dynamicErrorText),
              },
            }
          : {}),
      };
    }

    case "error": {
      const serializedFailure = stableSerialize(item.failure);
      return {
        kind: "observe",
        semanticFailure: {
          toolName: "error",
          argHash: sha256Hex(`error\0${item.id}\0${serializedFailure}`),
          normalizedErrorSignature: normalizeErrorSignature(serializedFailure),
        },
      };
    }

    case "assistant_message": {
      if (!item.streaming && item.status === "completed" && item.phase === "final_answer") {
        return { kind: "progress", finalAnswer: true };
      }
      return { kind: "ignore" };
    }

    default:
      return { kind: "ignore" };
  }
}

function detectRepeatingCycle(entries: ReadonlyArray<ToolObservation>): {
  readonly period: number;
  readonly cycleKey: string;
  readonly tools: ReadonlyArray<string>;
} | null {
  const count = entries.length;
  for (let period = MIN_CYCLE_PERIOD; period <= MAX_CYCLE_PERIOD; period += 1) {
    if (count < period * REQUIRED_FULL_REPEATS) continue;
    let matched = true;
    for (let offset = 0; offset < period; offset += 1) {
      const latest = entries[count - 1 - offset]!.signature;
      for (let repeat = 1; repeat < REQUIRED_FULL_REPEATS; repeat += 1) {
        if (entries[count - 1 - repeat * period - offset]!.signature !== latest) {
          matched = false;
          break;
        }
      }
      if (!matched) break;
    }
    if (matched) {
      const cycleSlice = entries.slice(count - period);
      const cycleKey = `${period}:${cycleSlice.map((entry) => entry.signature).join(",")}`;
      const tools = [...new Set(cycleSlice.map((entry) => entry.toolName))];
      return { period, cycleKey, tools };
    }
  }
  return null;
}

export class ToolLoopGuard {
  private readonly turns = new Map<string, TurnWindow>();

  private keyOf(threadId: ThreadId, providerTurnId: ProviderTurnId): string {
    return `${threadId}\0${providerTurnId}`;
  }

  private getOrCreateTurn(
    threadId: ThreadId,
    providerThreadId: ProviderThreadId,
    providerTurnId: ProviderTurnId,
  ): TurnWindow {
    const key = this.keyOf(threadId, providerTurnId);
    const existing = this.turns.get(key);
    if (existing !== undefined) return existing;
    while (this.turns.size >= MAX_TRACKED_TURNS) {
      const oldestKey = this.turns.keys().next().value;
      if (oldestKey === undefined) break;
      this.turns.delete(oldestKey);
    }
    const created: TurnWindow = {
      threadId,
      providerThreadId,
      providerTurnId,
      seenOperationIds: new Set(),
      entries: [],
      fileDiffStats: new Map(),
      touchedFiles: new Set(),
      seenDiffStatHashes: new Set([EMPTY_DIFF_STAT_HASH]),
      diffStatHash: EMPTY_DIFF_STAT_HASH,
      reportedCycleKey: null,
      semanticLastTupleKey: null,
      semanticZeroProgressCycles: 0,
      semanticDistinctArgHashes: new Set(),
      semanticTools: new Set(),
      reportedSemanticTupleKey: null,
      steeredPivotKeys: new Set(),
      interrupted: false,
    };
    this.turns.set(key, created);
    return created;
  }

  private resetSemanticNoProgress(turn: TurnWindow): void {
    turn.semanticLastTupleKey = null;
    turn.semanticZeroProgressCycles = 0;
    turn.semanticDistinctArgHashes.clear();
    turn.semanticTools.clear();
    turn.reportedSemanticTupleKey = null;
  }

  private recordSemanticFailure(
    turn: TurnWindow,
    failure: SemanticFailureObservation,
  ): ToolLoopIncident | null {
    const touchedFiles = [...turn.touchedFiles].toSorted();
    const tuple: ToolLoopNoProgressTuple = {
      diffStatHash: turn.diffStatHash,
      normalizedErrorSignature: failure.normalizedErrorSignature,
      touchedFiles,
    };
    const tupleKey = sha256Hex(
      JSON.stringify([tuple.diffStatHash, tuple.normalizedErrorSignature, tuple.touchedFiles]),
    );

    if (turn.semanticLastTupleKey === tupleKey) {
      turn.semanticZeroProgressCycles += 1;
      turn.semanticDistinctArgHashes.add(failure.argHash);
      turn.semanticTools.add(failure.toolName);
    } else {
      turn.semanticLastTupleKey = tupleKey;
      turn.semanticZeroProgressCycles = 1;
      turn.semanticDistinctArgHashes = new Set([failure.argHash]);
      turn.semanticTools = new Set([failure.toolName]);
      turn.reportedSemanticTupleKey = null;
    }

    if (
      turn.semanticZeroProgressCycles < SEMANTIC_NO_PROGRESS_THRESHOLD ||
      turn.semanticDistinctArgHashes.size < 2 ||
      turn.reportedSemanticTupleKey === tupleKey
    ) {
      return null;
    }

    turn.reportedSemanticTupleKey = tupleKey;
    const tools = [...turn.semanticTools];
    const forcedStrategyPivot: ForcedStrategyPivotAdvisory = {
      reasonCode: "forced_strategy_pivot",
      kind: "semantic_no_progress",
      noProgressCycles: turn.semanticZeroProgressCycles,
      mutatedArgumentCycles: turn.semanticDistinctArgHashes.size,
      tuple,
      tools,
      message: `Forced Strategy Pivot: ${turn.semanticZeroProgressCycles} consecutive zero-progress cycles (${turn.semanticDistinctArgHashes.size} mutated argument variants) produced the same normalized error (${tuple.normalizedErrorSignature}) with unchanged diff state (${tuple.diffStatHash}) and ${tuple.touchedFiles.length} touched file(s). Stop mutating arguments on the same failing path; pivot strategy or escalate with the blocking error.`,
    };
    return {
      kind: "semantic_no_progress",
      threadId: turn.threadId,
      providerThreadId: turn.providerThreadId,
      providerTurnId: turn.providerTurnId,
      period: 1,
      repeats: turn.semanticZeroProgressCycles,
      tools,
      cycleHash: tupleKey.slice(0, 16),
      forcedStrategyPivot,
    };
  }

  recordItem(item: OrchestrationV2TurnItem): ToolLoopIncident | null {
    if (item.providerTurnId == null || item.providerThreadId == null) {
      return null;
    }
    const classified = classifySettledTurnItem(item);
    if (classified.kind === "ignore") {
      return null;
    }
    const turn = this.getOrCreateTurn(item.threadId, item.providerThreadId, item.providerTurnId);
    if (turn.seenOperationIds.has(item.id)) {
      return null;
    }
    if (turn.seenOperationIds.size >= MAX_SEEN_OPERATIONS_PER_TURN) {
      const oldestId = turn.seenOperationIds.values().next().value;
      if (oldestId !== undefined) turn.seenOperationIds.delete(oldestId);
    }
    turn.seenOperationIds.add(item.id);

    if (classified.kind === "progress") {
      turn.entries.length = 0;
      turn.reportedCycleKey = null;
      if (classified.finalAnswer === true) {
        this.resetSemanticNoProgress(turn);
        return null;
      }
      if (classified.fileUpdates !== undefined && classified.fileUpdates.length > 0) {
        const previousDiffStatHash = turn.diffStatHash;
        let touchedNewFile = false;
        for (const update of classified.fileUpdates) {
          if (!turn.touchedFiles.has(update.path)) {
            if (turn.touchedFiles.size >= MAX_TRACKED_FILES_PER_TURN) {
              const oldestFile = turn.touchedFiles.values().next().value;
              if (oldestFile !== undefined) turn.touchedFiles.delete(oldestFile);
            }
            turn.touchedFiles.add(update.path);
            touchedNewFile = true;
          }
          if (
            !turn.fileDiffStats.has(update.path) &&
            turn.fileDiffStats.size >= MAX_TRACKED_FILES_PER_TURN
          ) {
            const oldestKey = turn.fileDiffStats.keys().next().value;
            if (oldestKey !== undefined) turn.fileDiffStats.delete(oldestKey);
          }
          turn.fileDiffStats.set(update.path, update.statHash);
        }
        turn.diffStatHash = computeDiffStatHash(turn.fileDiffStats);
        // Flip-flop edits (A -> B -> A) revisit a previously seen diffStatHash and are NOT real progress.
        const revisitedPriorState =
          turn.diffStatHash !== previousDiffStatHash &&
          turn.seenDiffStatHashes.has(turn.diffStatHash);
        if (!turn.seenDiffStatHashes.has(turn.diffStatHash)) {
          if (turn.seenDiffStatHashes.size >= MAX_SEEN_DIFF_STAT_HASHES) {
            const oldestHash = turn.seenDiffStatHashes.values().next().value;
            if (oldestHash !== undefined) turn.seenDiffStatHashes.delete(oldestHash);
          }
          turn.seenDiffStatHashes.add(turn.diffStatHash);
        }
        if (
          (touchedNewFile || turn.diffStatHash !== previousDiffStatHash) &&
          !revisitedPriorState
        ) {
          this.resetSemanticNoProgress(turn);
        }
        if (revisitedPriorState) {
          return this.recordSemanticFailure(turn, {
            toolName: "file_change",
            argHash: sha256Hex(`${item.id}\0${turn.diffStatHash}`),
            normalizedErrorSignature: `edit_flip_flop:${turn.diffStatHash}`,
          });
        }
      }
      return null;
    }

    if (classified.observation !== undefined) {
      turn.entries.push(classified.observation);
      if (turn.entries.length > MAX_SIGNATURES_PER_TURN) {
        turn.entries.splice(0, turn.entries.length - MAX_SIGNATURES_PER_TURN);
      }

      const cycle = detectRepeatingCycle(turn.entries);
      if (cycle !== null) {
        if (turn.reportedCycleKey !== cycle.cycleKey) {
          turn.reportedCycleKey = cycle.cycleKey;
          return {
            kind: "verbatim_cycle",
            threadId: turn.threadId,
            providerThreadId: turn.providerThreadId,
            providerTurnId: turn.providerTurnId,
            period: cycle.period,
            repeats: REQUIRED_FULL_REPEATS,
            tools: cycle.tools,
            cycleHash: sha256Hex(cycle.cycleKey).slice(0, 16),
          };
        }
        return null;
      }
      turn.reportedCycleKey = null;
    }

    if (classified.semanticFailure !== undefined) {
      return this.recordSemanticFailure(turn, classified.semanticFailure);
    }

    return null;
  }

  markInterrupted(threadId: ThreadId, providerTurnId: ProviderTurnId): boolean {
    const turn = this.turns.get(this.keyOf(threadId, providerTurnId));
    if (turn === undefined || turn.interrupted) return false;
    turn.interrupted = true;
    return true;
  }

  markPivotSteered(threadId: ThreadId, providerTurnId: ProviderTurnId, cycleHash: string): boolean {
    const turn = this.turns.get(this.keyOf(threadId, providerTurnId));
    if (turn === undefined || turn.steeredPivotKeys.has(cycleHash)) return false;
    turn.steeredPivotKeys.add(cycleHash);
    return true;
  }

  clearTurn(providerTurnId: ProviderTurnId): void {
    for (const [key, turn] of this.turns) {
      if (turn.providerTurnId === providerTurnId) {
        this.turns.delete(key);
      }
    }
  }
}

export interface ToolLoopGuardWatchInput {
  readonly providerSessionId: ProviderSessionId;
  readonly driver: ProviderDriverKind;
  readonly interruptTurn: (
    input: ProviderAdapter.ProviderAdapterInterruptInput,
  ) => Effect.Effect<void, ProviderAdapter.ProviderAdapterError>;
  readonly steerTurn?: (
    input: ProviderAdapter.ProviderAdapterSteerInput,
  ) => Effect.Effect<void, ProviderAdapter.ProviderAdapterError>;
  readonly projectionStore: ProjectionStore.ProjectionStoreV2["Service"];
  readonly serverSettings: Option.Option<ServerSettings.ServerSettingsService["Service"]>;
  readonly isSessionCurrent: () => Effect.Effect<boolean>;
}

/**
 * Event-pump watcher wired into `ProviderSessionManager` for T3-managed delegated worker turns.
 */
export function makeToolLoopGuardWatch(input: ToolLoopGuardWatchInput) {
  const guard = new ToolLoopGuard();
  const delegatedByThreadId = new Map<ThreadId, boolean>();

  const readMode: Effect.Effect<ToolLoopGuardMode> = Option.isNone(input.serverSettings)
    ? Effect.succeed(DEFAULT_TOOL_LOOP_GUARD_MODE)
    : input.serverSettings.value.getSettings.pipe(
        Effect.map((settings) => settings.toolLoopGuardMode ?? DEFAULT_TOOL_LOOP_GUARD_MODE),
        Effect.orElseSucceed(() => DEFAULT_TOOL_LOOP_GUARD_MODE),
      );

  const isDelegatedWorkerThread = Effect.fnUntraced(function* (threadId: ThreadId) {
    const cached = delegatedByThreadId.get(threadId);
    if (cached !== undefined) return cached;
    const isDelegated = yield* input.projectionStore.getThread(threadId).pipe(
      Effect.map(
        (thread) =>
          thread.lineage.relationshipToParent === "subagent" || thread.delegatedFrom != null,
      ),
      Effect.orElseSucceed(() => false),
    );
    if (delegatedByThreadId.size >= MAX_DELEGATED_CACHE_ENTRIES) {
      const oldest = delegatedByThreadId.keys().next().value;
      if (oldest !== undefined) delegatedByThreadId.delete(oldest);
    }
    delegatedByThreadId.set(threadId, isDelegated);
    return isDelegated;
  });

  const interruptDelegatedTurn = Effect.fn("ToolLoopGuard.interruptDelegatedTurn")(
    function* (incident: ToolLoopIncident) {
      if (!(yield* input.isSessionCurrent())) return;
      const { providerThread } = yield* input.projectionStore.getProviderControlContext(
        incident.threadId,
        {
          providerThreadId: incident.providerThreadId,
          providerTurnId: incident.providerTurnId,
        },
      );
      if (providerThread === undefined) return;
      yield* input.interruptTurn({
        providerThread,
        providerTurnId: incident.providerTurnId,
      });
    },
    (effect, incident) =>
      effect.pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("tool-loop-guard.interrupt-failed", {
            providerSessionId: input.providerSessionId,
            driver: input.driver,
            threadId: incident.threadId,
            providerTurnId: incident.providerTurnId,
            cause,
          }),
        ),
      ),
  );

  const steerDelegatedTurnPivot = Effect.fn("ToolLoopGuard.steerDelegatedTurnPivot")(
    function* (incident: ToolLoopIncident, pivotMessage: string) {
      if (input.steerTurn === undefined || !(yield* input.isSessionCurrent())) return;
      const { providerThread, run } = yield* input.projectionStore.getProviderControlContext(
        incident.threadId,
        {
          providerThreadId: incident.providerThreadId,
          providerTurnId: incident.providerTurnId,
        },
      );
      if (providerThread === undefined || run === undefined) return;
      yield* input.steerTurn({
        threadId: incident.threadId,
        runId: run.id,
        providerThread,
        providerTurnId: incident.providerTurnId,
        message: {
          messageId: MessageId.make(
            `tool-loop-pivot:${incident.providerTurnId}:${incident.cycleHash}`,
          ),
          text: pivotMessage,
          attachments: [],
          createdBy: "system",
          creationSource: "server",
        },
      });
    },
    (effect, incident) =>
      effect.pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("tool-loop-guard.steer-pivot-failed", {
            providerSessionId: input.providerSessionId,
            driver: input.driver,
            threadId: incident.threadId,
            providerTurnId: incident.providerTurnId,
            cause,
          }),
        ),
      ),
  );

  const observe = Effect.fnUntraced(function* (event: ProviderAdapter.ProviderAdapterEvent) {
    if (event.type === "turn.terminal") {
      guard.clearTurn(event.providerTurnId);
      return;
    }
    if (event.type === "provider_turn.updated") {
      if (event.providerTurn.status !== "running") {
        guard.clearTurn(event.providerTurn.id);
      }
      return;
    }
    if (event.type !== "turn_item.updated") {
      return;
    }
    const item = event.turnItem;
    if (
      item.providerTurnId == null ||
      item.providerThreadId == null ||
      isOrchestrationV2WorkActive(item.status)
    ) {
      return;
    }
    const mode = yield* readMode;
    if (mode === "off") return;
    if (!(yield* isDelegatedWorkerThread(item.threadId))) return;

    const incident = guard.recordItem(item);
    if (incident === null) return;

    if (incident.kind === "semantic_no_progress" && incident.forcedStrategyPivot !== undefined) {
      yield* Effect.logWarning("tool-loop-guard.forced-strategy-pivot", {
        mode,
        reasonCode: incident.forcedStrategyPivot.reasonCode,
        providerSessionId: input.providerSessionId,
        driver: input.driver,
        threadId: incident.threadId,
        providerThreadId: incident.providerThreadId,
        providerTurnId: incident.providerTurnId,
        noProgressCycles: incident.forcedStrategyPivot.noProgressCycles,
        mutatedArgumentCycles: incident.forcedStrategyPivot.mutatedArgumentCycles,
        tuple: incident.forcedStrategyPivot.tuple,
        tools: incident.tools,
        cycleHash: incident.cycleHash,
        message: incident.forcedStrategyPivot.message,
      });
    } else {
      yield* Effect.logWarning("tool-loop-guard.cycle-detected", {
        mode,
        kind: incident.kind,
        providerSessionId: input.providerSessionId,
        driver: input.driver,
        threadId: incident.threadId,
        providerThreadId: incident.providerThreadId,
        providerTurnId: incident.providerTurnId,
        period: incident.period,
        repeats: incident.repeats,
        tools: incident.tools,
        cycleHash: incident.cycleHash,
      });
    }

    if (mode === "interrupt" && guard.markInterrupted(incident.threadId, incident.providerTurnId)) {
      // Fork detached so awaiting turn interruption never blocks the session event pump.
      yield* interruptDelegatedTurn(incident).pipe(Effect.forkDetach, Effect.asVoid);
    } else if (
      input.steerTurn !== undefined &&
      guard.markPivotSteered(incident.threadId, incident.providerTurnId, incident.cycleHash)
    ) {
      const pivotMessage =
        incident.forcedStrategyPivot?.message ??
        `Tool Loop Guard: repeated ${incident.period}-step tool cycle (${incident.tools.join(", ")}) detected ${incident.repeats} times without progress. Stop repeating the same calls; pivot strategy or report the blocker concisely.`;
      yield* steerDelegatedTurnPivot(incident, pivotMessage).pipe(Effect.forkDetach, Effect.asVoid);
    }
  });

  return {
    observe: (event: ProviderAdapter.ProviderAdapterEvent) =>
      observe(event).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("tool-loop-guard.observe-failed", {
            providerSessionId: input.providerSessionId,
            cause,
          }),
        ),
      ),
  };
}
