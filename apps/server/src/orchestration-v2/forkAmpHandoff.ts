/**
 * Fork add-on(agent-instructions): Amp `/handoff` compact packet builder and
 * pristine KV-cache child thread spawn planner (zero raw parent transcript replay).
 */
import { canonicalJsonDigest } from "@t3tools/contracts/canonicalDigest";
import {
  IsoDateTime,
  ProjectId,
  RunId,
  ThreadId,
  TrimmedNonEmptyString,
} from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type {
  OrchestrationV2ThreadShell,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ProviderInteractionMode, RuntimeMode } from "@t3tools/contracts/providerPolicy";
import { graphemePrefix } from "@t3tools/shared/graphemes";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as McpSchema from "effect/ai/McpSchema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";

import { assertSameLink } from "../mcp/linkOrigin.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../mcp/McpToolAccess.ts";
import * as ProjectionStore from "./ProjectionStore.ts";

export const AMP_HANDOFF_MAX_CONSTRAINTS = 12;
export const AMP_HANDOFF_MAX_FILES = 40;
export const AMP_HANDOFF_MAX_DECISIONS = 12;
export const AMP_HANDOFF_MAX_OPEN_ITEMS = 12;
export const AMP_HANDOFF_MAX_ITEM_CHARS = 240;
export const AMP_HANDOFF_TAIL_PAGE_SIZE = 64;

export const AmpHandoffPacket = Schema.Struct({
  goal: TrimmedNonEmptyString,
  activeConstraints: Schema.Array(Schema.String),
  modifiedFiles: Schema.Array(Schema.String),
  verifiedDecisions: Schema.Array(Schema.String),
  openItems: Schema.Array(Schema.String),
  nextStep: TrimmedNonEmptyString,
  sourceThreadId: Schema.optionalKey(ThreadId),
  sourceRunId: Schema.optionalKey(Schema.NullOr(RunId)),
  createdAt: Schema.optionalKey(IsoDateTime),
  packetDigest: Schema.optionalKey(Schema.String),
});
export type AmpHandoffPacket = typeof AmpHandoffPacket.Type;

export interface ExtractAmpHandoffInput {
  readonly shell: Pick<
    OrchestrationV2ThreadShell,
    | "id"
    | "projectId"
    | "title"
    | "providerInstanceId"
    | "modelSelection"
    | "runtimeMode"
    | "interactionMode"
    | "branch"
    | "worktreePath"
    | "latestRunId"
    | "goal"
    | "pendingRuntimeRequest"
    | "pendingBackgroundTasks"
  >;
  readonly items: ReadonlyArray<OrchestrationV2TurnItem>;
  /** Optional user focus supplied after `/handoff <focus>`. */
  readonly focusPrompt?: string | undefined;
  readonly createdAt?: string | undefined;
}

export interface PristineChildThreadSpawnSpec {
  readonly parentThreadId: ThreadId;
  readonly projectId: ProjectId;
  readonly title: string;
  readonly providerInstanceId: ProviderInstanceId;
  readonly modelSelection: ModelSelection;
  readonly runtimeMode: RuntimeMode;
  readonly interactionMode: ProviderInteractionMode;
  readonly branch: string | null;
  readonly worktreePath: string | null;
  /** True: child starts with a clean byte-0 KV cache and zero replayed raw history. */
  readonly pristineKvCache: true;
  readonly packet: AmpHandoffPacket;
  readonly packetDigest: string;
  readonly initialPrompt: string;
}

function computeAmpHandoffPacketDigest(
  packet: Omit<AmpHandoffPacket, "createdAt" | "packetDigest"> & {
    readonly createdAt?: unknown;
    readonly packetDigest?: unknown;
  },
): string {
  // Exclude volatile wall-clock `createdAt` so identical handoff state yields a deterministic digest.
  const { createdAt: _volatileCreatedAt, packetDigest: _existingDigest, ...stable } = packet;
  return canonicalJsonDigest(stable);
}

function compactLine(text: string, maxChars = AMP_HANDOFF_MAX_ITEM_CHARS): string {
  const normalized = text.replace(/\s+/g, " ").trim();
  if (normalized.length <= maxChars) return normalized;
  return `${graphemePrefix(normalized, maxChars - 3)}...`;
}

function pushUniqueBounded(target: Array<string>, value: string, maxItems: number): void {
  const cleaned = compactLine(value);
  if (cleaned.length === 0 || target.length >= maxItems) return;
  if (!target.includes(cleaned)) target.push(cleaned);
}

const CONSTRAINT_LINE_PATTERN =
  /^\s*(?:[-*]\s+)?(?:(?:do not|don't|never|must|always|keep|only|avoid|constraint|rule)\b.*)$/i;
const DECISION_LINE_PATTERN =
  /^\s*(?:[-*]\s+)?(?:(?:decided|verified|confirmed|implemented|fixed|kept|chose|using)\b.*)$/i;
const OPEN_ITEM_LINE_PATTERN =
  /^\s*(?:[-*]\s+\[\s\]\s*|[-*]\s+)?(?:(?:todo|next|remaining|open|follow[- ]?up|blocked|pending)\b.*)$/i;

/**
 * Deterministically extracts a compact, editable `/handoff` packet from a thread
 * shell and its recent turn items.
 */
export function extractAmpHandoffPacket(input: ExtractAmpHandoffInput): AmpHandoffPacket {
  const { shell, items } = input;
  const focus = input.focusPrompt?.trim();

  const firstUserMessage = items.find(
    (item): item is Extract<OrchestrationV2TurnItem, { readonly type: "user_message" }> =>
      item.type === "user_message" && item.text.trim().length > 0,
  );
  const lastUserMessage = items.findLast(
    (item): item is Extract<OrchestrationV2TurnItem, { readonly type: "user_message" }> =>
      item.type === "user_message" && item.text.trim().length > 0,
  );

  const goal =
    compactLine(
      focus && focus.length > 0
        ? focus
        : (shell.goal?.objective ??
            (shell.title.trim().length > 0 ? shell.title : undefined) ??
            firstUserMessage?.text ??
            "Continue task from parent thread"),
    ) || "Continue task from parent thread";

  const activeConstraints: Array<string> = [];
  pushUniqueBounded(
    activeConstraints,
    `Modes: ${shell.runtimeMode} / ${shell.interactionMode}`,
    AMP_HANDOFF_MAX_CONSTRAINTS,
  );
  if (shell.branch !== null) {
    pushUniqueBounded(activeConstraints, `Branch: ${shell.branch}`, AMP_HANDOFF_MAX_CONSTRAINTS);
  }
  if (shell.worktreePath !== null) {
    pushUniqueBounded(
      activeConstraints,
      `Worktree: ${shell.worktreePath}`,
      AMP_HANDOFF_MAX_CONSTRAINTS,
    );
  }

  const modifiedFilesSet = new Set<string>();
  const verifiedDecisions: Array<string> = [];
  const openItems: Array<string> = [];

  if (shell.pendingRuntimeRequest !== null) {
    pushUniqueBounded(
      openItems,
      `Pending runtime request (${shell.pendingRuntimeRequest.kind}) awaiting resolution`,
      AMP_HANDOFF_MAX_OPEN_ITEMS,
    );
  }
  for (const task of shell.pendingBackgroundTasks ?? []) {
    pushUniqueBounded(
      openItems,
      `Pending background task: ${task.taskId}`,
      AMP_HANDOFF_MAX_OPEN_ITEMS,
    );
  }

  for (const item of items) {
    if (item.type === "file_change") {
      if (item.changes && item.changes.length > 0) {
        for (const change of item.changes) {
          if (modifiedFilesSet.size < AMP_HANDOFF_MAX_FILES && change.path.trim().length > 0) {
            modifiedFilesSet.add(change.path.trim());
          }
        }
      } else if (item.fileName.trim().length > 0 && modifiedFilesSet.size < AMP_HANDOFF_MAX_FILES) {
        modifiedFilesSet.add(item.fileName.trim());
      }
      continue;
    }

    if (item.type === "checkpoint") {
      for (const file of item.files) {
        if (modifiedFilesSet.size < AMP_HANDOFF_MAX_FILES && file.path.trim().length > 0) {
          modifiedFilesSet.add(file.path.trim());
        }
      }
      pushUniqueBounded(
        verifiedDecisions,
        `Checkpoint recorded across ${item.files.length} file(s)`,
        AMP_HANDOFF_MAX_DECISIONS,
      );
      continue;
    }

    if (item.type === "user_message") {
      for (const line of item.text.split(/\r?\n/)) {
        if (CONSTRAINT_LINE_PATTERN.test(line)) {
          pushUniqueBounded(
            activeConstraints,
            line.replace(/^\s*[-*]\s+/, ""),
            AMP_HANDOFF_MAX_CONSTRAINTS,
          );
        }
      }
      continue;
    }

    if (item.type === "assistant_message") {
      for (const line of item.text.split(/\r?\n/)) {
        if (DECISION_LINE_PATTERN.test(line)) {
          pushUniqueBounded(
            verifiedDecisions,
            line.replace(/^\s*[-*]\s+/, ""),
            AMP_HANDOFF_MAX_DECISIONS,
          );
        } else if (OPEN_ITEM_LINE_PATTERN.test(line)) {
          pushUniqueBounded(
            openItems,
            line.replace(/^\s*[-*]\s+(?:\[\s\]\s*)?/, ""),
            AMP_HANDOFF_MAX_OPEN_ITEMS,
          );
        }
      }
    }
  }

  const modifiedFiles = [...modifiedFilesSet].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

  const nextStep =
    compactLine(
      focus && focus.length > 0
        ? focus
        : (openItems[0] ??
            (lastUserMessage ? `Follow up on: ${lastUserMessage.text}` : undefined) ??
            "Review modified files and execute the next planned change."),
    ) || "Review modified files and execute the next planned change.";

  const basePacket = {
    goal,
    activeConstraints,
    modifiedFiles,
    verifiedDecisions,
    openItems,
    nextStep,
    sourceThreadId: shell.id,
    sourceRunId: shell.latestRunId,
    ...(input.createdAt === undefined ? {} : { createdAt: input.createdAt }),
  };

  return {
    ...basePacket,
    packetDigest: computeAmpHandoffPacketDigest(basePacket),
  };
}

function renderSectionList(
  items: ReadonlyArray<string>,
  emptyFallback: string,
): ReadonlyArray<string> {
  return items.length === 0 ? [`- ${emptyFallback}`] : items.map((entry) => `- ${entry}`);
}

/** Renders a compact, human-editable Markdown handoff packet for a pristine child thread. */
export function renderAmpHandoffMarkdown(packet: AmpHandoffPacket): string {
  return [
    "# Handoff Packet",
    ...(packet.sourceThreadId === undefined ? [] : [`Source thread: ${packet.sourceThreadId}`]),
    "",
    "## Goal",
    packet.goal,
    "",
    "## Active Constraints",
    ...renderSectionList(packet.activeConstraints, "None specified."),
    "",
    "## Modified Files",
    ...renderSectionList(packet.modifiedFiles, "None yet."),
    "",
    "## Verified Decisions",
    ...renderSectionList(packet.verifiedDecisions, "None recorded."),
    "",
    "## Open Items",
    ...renderSectionList(packet.openItems, "None."),
    "",
    "## Next Step",
    packet.nextStep,
  ].join("\n");
}

const SECTION_HEADINGS: Readonly<
  Record<
    string,
    keyof Pick<
      AmpHandoffPacket,
      | "goal"
      | "activeConstraints"
      | "modifiedFiles"
      | "verifiedDecisions"
      | "openItems"
      | "nextStep"
    >
  >
> = {
  goal: "goal",
  "active constraints": "activeConstraints",
  "modified files": "modifiedFiles",
  "verified decisions": "verifiedDecisions",
  "open items": "openItems",
  "next step": "nextStep",
};

const EMPTY_PLACEHOLDERS = new Set([
  "none",
  "none.",
  "none yet.",
  "none specified.",
  "none recorded.",
]);

/** Parses a human-edited Markdown handoff packet back into a structured `AmpHandoffPacket`. */
export function parseAmpHandoffMarkdown(
  markdown: string,
  fallback?: { readonly sourceThreadId?: ThreadId | undefined; readonly goal?: string | undefined },
): AmpHandoffPacket {
  let currentSection:
    | "goal"
    | "activeConstraints"
    | "modifiedFiles"
    | "verifiedDecisions"
    | "openItems"
    | "nextStep"
    | undefined;

  const goalLines: Array<string> = [];
  const nextStepLines: Array<string> = [];
  const activeConstraints: Array<string> = [];
  const modifiedFiles: Array<string> = [];
  const verifiedDecisions: Array<string> = [];
  const openItems: Array<string> = [];

  for (const rawLine of markdown.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (trimmed.length === 0) continue;
    const headingMatch = /^##\s+(.+?)\s*$/.exec(trimmed);
    if (headingMatch !== null) {
      currentSection = SECTION_HEADINGS[headingMatch[1]!.toLowerCase()];
      continue;
    }
    if (trimmed.startsWith("#")) continue;
    const itemText = trimmed.replace(/^[-*]\s+(?:\[[ xX]\]\s*)?/, "").trim();
    if (itemText.length === 0) continue;
    switch (currentSection) {
      case "goal":
        goalLines.push(itemText);
        break;
      case "nextStep":
        nextStepLines.push(itemText);
        break;
      case "activeConstraints":
        if (!EMPTY_PLACEHOLDERS.has(itemText.toLowerCase())) {
          pushUniqueBounded(activeConstraints, itemText, AMP_HANDOFF_MAX_CONSTRAINTS);
        }
        break;
      case "modifiedFiles":
        if (!EMPTY_PLACEHOLDERS.has(itemText.toLowerCase())) {
          pushUniqueBounded(modifiedFiles, itemText, AMP_HANDOFF_MAX_FILES);
        }
        break;
      case "verifiedDecisions":
        if (!EMPTY_PLACEHOLDERS.has(itemText.toLowerCase())) {
          pushUniqueBounded(verifiedDecisions, itemText, AMP_HANDOFF_MAX_DECISIONS);
        }
        break;
      case "openItems":
        if (!EMPTY_PLACEHOLDERS.has(itemText.toLowerCase())) {
          pushUniqueBounded(openItems, itemText, AMP_HANDOFF_MAX_OPEN_ITEMS);
        }
        break;
      default:
        break;
    }
  }

  const goal =
    compactLine(goalLines.join(" ")) ||
    compactLine(fallback?.goal ?? "") ||
    "Continue handed-off task";
  const nextStep =
    compactLine(nextStepLines.join(" ")) || openItems[0] || "Proceed with the handed-off goal.";

  const base = {
    goal,
    activeConstraints,
    modifiedFiles,
    verifiedDecisions,
    openItems,
    nextStep,
    ...(fallback?.sourceThreadId === undefined ? {} : { sourceThreadId: fallback.sourceThreadId }),
  };

  return {
    ...base,
    packetDigest: computeAmpHandoffPacketDigest(base),
  };
}

/**
 * Builds the spawn specification for a pristine KV-cache child thread seeded
 * solely by the compact handoff packet (no raw parent transcript replay).
 */
export function buildPristineChildThreadSpawnSpec(input: {
  readonly parentShell: ExtractAmpHandoffInput["shell"];
  readonly packet: AmpHandoffPacket;
  readonly title?: string | undefined;
}): PristineChildThreadSpawnSpec {
  const { parentShell, packet } = input;
  const packetDigest = packet.packetDigest ?? computeAmpHandoffPacketDigest(packet);
  const title =
    compactLine(input.title ?? `Handoff: ${packet.goal}`, 120) || "Handoff child thread";
  const initialPrompt = [
    renderAmpHandoffMarkdown(packet),
    "",
    "Start fresh from this handoff packet. Do not assume hidden prior conversation state beyond what is listed above.",
  ].join("\n");

  return {
    parentThreadId: parentShell.id,
    projectId: parentShell.projectId,
    title,
    providerInstanceId: parentShell.providerInstanceId,
    modelSelection: parentShell.modelSelection,
    runtimeMode: parentShell.runtimeMode,
    interactionMode: parentShell.interactionMode,
    branch: parentShell.branch,
    worktreePath: parentShell.worktreePath,
    pristineKvCache: true,
    packet: { ...packet, packetDigest },
    packetDigest,
    initialPrompt,
  };
}

/**
 * Loads a bounded recent tail of a thread from `ProjectionStoreV2` and builds
 * an editable `/handoff` packet plus its pristine child-thread spawn spec.
 */
export const prepareAmpHandoffFromProjection = Effect.fn(
  "forkAmpHandoff.prepareAmpHandoffFromProjection",
)(function* (
  threadId: ThreadId,
  options?: {
    readonly focusPrompt?: string | undefined;
    readonly title?: string | undefined;
  },
) {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const shell = yield* projections.getThreadShell(threadId);
  if (shell === null || shell.deletedAt !== null) {
    return undefined;
  }
  const { runs } = yield* projections.getThreadRecords(threadId, ["runs"]);
  const tail = yield* projections.getTurnItemTail(threadId, {
    runIds: [...runs.map((run) => run.id), null],
    limit: AMP_HANDOFF_TAIL_PAGE_SIZE,
    types: ["user_message", "assistant_message", "file_change", "checkpoint"],
  });
  const now = yield* DateTime.now;
  const packet = extractAmpHandoffPacket({
    shell,
    items: [...tail].reverse(),
    focusPrompt: options?.focusPrompt,
    createdAt: DateTime.formatIso(now),
  });
  const markdown = renderAmpHandoffMarkdown(packet);
  const spawnSpec = buildPristineChildThreadSpawnSpec({
    parentShell: shell,
    packet,
    title: options?.title,
  });
  return { packet, markdown, spawnSpec } as const;
});

export const AMP_HANDOFF_PREPARE_TOOL_NAME = "t3_amp_handoff_prepare";

export const AmpHandoffOutputFormat = Schema.Literals(["markdown", "packet", "both"]);
export type AmpHandoffOutputFormat = typeof AmpHandoffOutputFormat.Type;

export const AmpHandoffPrepareToolInput = Schema.Struct({
  threadId: Schema.optional(ThreadId),
  focusPrompt: Schema.optional(TrimmedNonEmptyString),
  title: Schema.optional(TrimmedNonEmptyString),
  format: Schema.optional(AmpHandoffOutputFormat),
});

export const AmpHandoffPrepareToolResult = Schema.Struct({
  markdown: Schema.optional(Schema.String),
  packet: Schema.optional(AmpHandoffPacket),
  nextTitle: Schema.String,
  packetDigest: Schema.String,
});

export const AmpHandoffPrepareTool = Tool.make(AMP_HANDOFF_PREPARE_TOOL_NAME, {
  description:
    "Extract a compact, deterministic Amp-style /handoff packet and pristine child-thread prompt from the current (or specified) thread without replaying raw transcript history. Defaults to format='markdown' to avoid duplicate payload tokens; pass format='packet' or 'both' if structured JSON is needed.",
  parameters: AmpHandoffPrepareToolInput,
  success: AmpHandoffPrepareToolResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [ProjectionStore.ProjectionStoreV2, McpInvocationContext.McpInvocationContext],
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

export const AmpHandoffPrepareToolkit = Toolkit.make(AmpHandoffPrepareTool);

export const ampHandoffPrepareLayer = McpToolAccess.toLayer(AmpHandoffPrepareToolkit, {
  [AMP_HANDOFF_PREPARE_TOOL_NAME]: McpToolAccess.readsAsCaller((params) =>
    Effect.gen(function* () {
      const invocation = yield* McpInvocationContext.McpInvocationContext;
      const scope = yield* McpInvocationContext.requireThreadScope(
        invocation,
        AMP_HANDOFF_PREPARE_TOOL_NAME,
      );
      if (!scope.capabilities.has("orchestration")) {
        return yield* new OrchestratorMcpFailure({
          code: "capability_denied",
          message: "This MCP credential does not grant orchestration capabilities.",
        });
      }
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const callerShell = yield* projections.getThreadShell(scope.thread.threadId).pipe(
        Effect.mapError(
          (error) =>
            new OrchestratorMcpFailure({
              code: "orchestration_error",
              message: error instanceof Error ? error.message : String(error),
            }),
        ),
      );
      if (callerShell === null || callerShell.deletedAt !== null) {
        return yield* new OrchestratorMcpFailure({
          code: "thread_not_found",
          message: "The calling thread was not found.",
        });
      }
      if (callerShell.providerInstanceId !== scope.thread.providerInstanceId) {
        return yield* new OrchestratorMcpFailure({
          code: "capability_denied",
          message: "The calling provider credential does not match this thread's session.",
        });
      }
      const targetThreadId = params.threadId ?? scope.thread.threadId;
      if (targetThreadId !== callerShell.id) {
        const targetShell = yield* projections.getThreadShell(targetThreadId).pipe(
          Effect.mapError(
            (error) =>
              new OrchestratorMcpFailure({
                code: "orchestration_error",
                message: error instanceof Error ? error.message : String(error),
              }),
          ),
        );
        if (targetShell === null || targetShell.deletedAt !== null) {
          return yield* new OrchestratorMcpFailure({
            code: "thread_not_found",
            message: `Thread ${targetThreadId} was not found or has been deleted.`,
          });
        }
        if (targetShell.projectId !== callerShell.projectId) {
          return yield* new OrchestratorMcpFailure({
            code: "capability_denied",
            message: "Cannot prepare a handoff packet for a thread in another project.",
          });
        }
        if (targetShell.lineage.rootThreadId !== callerShell.lineage.rootThreadId) {
          return yield* new OrchestratorMcpFailure({
            code: "capability_denied",
            message: "Cannot prepare a handoff packet for a thread outside this thread lineage.",
          });
        }
        yield* assertSameLink({ scope, caller: callerShell }, targetShell);
      }
      const prepared = yield* prepareAmpHandoffFromProjection(targetThreadId, {
        focusPrompt: params.focusPrompt,
        title: params.title,
      }).pipe(
        Effect.mapError(
          (error) =>
            new OrchestratorMcpFailure({
              code: "orchestration_error",
              message: error instanceof Error ? error.message : String(error),
            }),
        ),
      );
      if (prepared === undefined) {
        return yield* new OrchestratorMcpFailure({
          code: "thread_not_found",
          message: `Thread ${targetThreadId} was not found or has been deleted.`,
        });
      }
      const format = params.format ?? "markdown";
      return {
        ...(format === "packet" ? {} : { markdown: prepared.markdown }),
        ...(format === "markdown" ? {} : { packet: prepared.spawnSpec.packet }),
        nextTitle: prepared.spawnSpec.title,
        packetDigest: prepared.spawnSpec.packetDigest,
      };
    }),
  ),
});
