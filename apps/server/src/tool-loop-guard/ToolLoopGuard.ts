/**
 * Bounded in-memory verbatim tool-loop watcher for T3-managed delegated worker turns.
 * Fork add-on: tool-loop-guard.
 */
// oxlint-disable-next-line effecttsgo/node-builtin-import -- synchronous SHA-256 hashing avoids retaining raw tool inputs or outputs in memory
import * as NodeCrypto from "node:crypto";

import type {
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import {
  DEFAULT_TOOL_LOOP_GUARD_MODE,
  type ToolLoopGuardMode,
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
const MAX_DELEGATED_CACHE_ENTRIES = 256;

const WAIT_OR_SLEEP_COMMAND_PATTERN =
  /^\s*(?:sleep|wait|timeout|start-sleep|ping|watch|tail\s+-f)\b|\bsleep\s+\d+(?:\.\d+)?\b/i;
const WAIT_OR_SLEEP_TOOL_PATTERN =
  /^(?:sleep|wait|wait_for|delay|poll|schedule|watch|timer)(?:$|[_-])/i;

interface ToolObservation {
  readonly signature: string;
  readonly toolName: string;
}

export interface ToolLoopIncident {
  readonly threadId: ThreadId;
  readonly providerThreadId: ProviderThreadId;
  readonly providerTurnId: ProviderTurnId;
  readonly period: number;
  readonly repeats: number;
  readonly tools: ReadonlyArray<string>;
  readonly cycleHash: string;
}

interface TurnWindow {
  readonly threadId: ThreadId;
  readonly providerThreadId: ProviderThreadId;
  readonly providerTurnId: ProviderTurnId;
  readonly seenOperationIds: Set<string>;
  readonly entries: ToolObservation[];
  reportedCycleKey: string | null;
  interrupted: boolean;
}

function sha256Hex(value: string): string {
  return NodeCrypto.createHash("sha256").update(value).digest("hex");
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
  | { readonly kind: "progress" }
  | { readonly kind: "observe"; readonly observation: ToolObservation };

/**
 * Classifies a settled turn item without retaining raw content or secrets.
 * In-flight items, streaming items, and explicit wait/sleep/monitor actions are ignored.
 * Successful workspace mutations reset the cycle window as real progress.
 */
function classifySettledTurnItem(item: OrchestrationV2TurnItem): Classification {
  if (isOrchestrationV2WorkActive(item.status)) {
    return { kind: "ignore" };
  }

  switch (item.type) {
    case "file_change": {
      if (item.status === "completed") {
        return { kind: "progress" };
      }
      const targetHash = sha256Hex(
        `${item.fileName}\0${item.operation ?? ""}\0${item.changes?.length ?? 0}`,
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
      const outputHash = sha256Hex(normalizeOutputText(item.output ?? ""));
      const resultHash = sha256Hex(
        `${item.status}\0exit:${item.exitCode ?? "none"}\0fail:${item.outputIndicatesFailure ? 1 : 0}\0omitted:${item.outputOmitted ? 1 : 0}\0${outputHash}`,
      );
      return {
        kind: "observe",
        observation: {
          toolName: "command_execution",
          signature: sha256Hex(`command_execution\0${targetHash}\0${resultHash}`),
        },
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
      return {
        kind: "observe",
        observation: {
          toolName,
          signature: sha256Hex(`${toolName}\0${targetHash}\0${resultHash}`),
        },
      };
    }

    case "assistant_message": {
      if (!item.streaming && item.status === "completed" && item.phase === "final_answer") {
        return { kind: "progress" };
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
      reportedCycleKey: null,
      interrupted: false,
    };
    this.turns.set(key, created);
    return created;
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
      return null;
    }

    turn.entries.push(classified.observation);
    if (turn.entries.length > MAX_SIGNATURES_PER_TURN) {
      turn.entries.splice(0, turn.entries.length - MAX_SIGNATURES_PER_TURN);
    }

    const cycle = detectRepeatingCycle(turn.entries);
    if (cycle === null) {
      turn.reportedCycleKey = null;
      return null;
    }
    if (turn.reportedCycleKey === cycle.cycleKey) {
      return null;
    }
    turn.reportedCycleKey = cycle.cycleKey;
    return {
      threadId: turn.threadId,
      providerThreadId: turn.providerThreadId,
      providerTurnId: turn.providerTurnId,
      period: cycle.period,
      repeats: REQUIRED_FULL_REPEATS,
      tools: cycle.tools,
      cycleHash: sha256Hex(cycle.cycleKey).slice(0, 16),
    };
  }

  markInterrupted(threadId: ThreadId, providerTurnId: ProviderTurnId): boolean {
    const turn = this.turns.get(this.keyOf(threadId, providerTurnId));
    if (turn === undefined || turn.interrupted) return false;
    turn.interrupted = true;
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

    yield* Effect.logWarning("tool-loop-guard.cycle-detected", {
      mode,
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

    if (mode === "interrupt" && guard.markInterrupted(incident.threadId, incident.providerTurnId)) {
      // Fork detached so awaiting turn interruption never blocks the session event pump.
      yield* interruptDelegatedTurn(incident).pipe(Effect.forkDetach, Effect.asVoid);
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
