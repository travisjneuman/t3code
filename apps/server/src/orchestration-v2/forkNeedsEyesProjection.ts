/**
 * Fork add-on(agent-instructions): read-only "Needs Eyes" aggregate projection.
 * Emits only opaque IDs, sanitized single-line titles, deep links, and counts (zero transcripts/tokens).
 */
import {
  EnvironmentId,
  NonNegativeInt,
  PositiveInt,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import {
  latestResultCompletedAt,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import { graphemePrefix } from "@t3tools/shared/graphemes";
import { bareThreadLinkHref } from "@t3tools/shared/threadLinks";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as McpSchema from "effect/ai/McpSchema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../mcp/McpToolAccess.ts";
import * as ProjectionStore from "./ProjectionStore.ts";

export const NEEDS_EYES_DEFAULT_MAX_ITEMS = 50;
export const NEEDS_EYES_MAX_TITLE_CHARS = 120;

export const NeedsEyesReason = Schema.Literals(["running", "needs_approval", "completed_unread"]);
export type NeedsEyesReason = typeof NeedsEyesReason.Type;

export const NeedsEyesItem = Schema.Struct({
  threadId: ThreadId,
  environmentId: EnvironmentId,
  title: Schema.String,
  reason: NeedsEyesReason,
  deepLink: Schema.String,
});
export type NeedsEyesItem = typeof NeedsEyesItem.Type;

export const NeedsEyesProjection = Schema.Struct({
  runningCount: NonNegativeInt,
  needsApprovalCount: NonNegativeInt,
  completedUnreadCount: NonNegativeInt,
  items: Schema.Array(NeedsEyesItem),
});
export type NeedsEyesProjection = typeof NeedsEyesProjection.Type;

export type NeedsEyesShellInput = Pick<
  OrchestrationV2ThreadShell,
  | "id"
  | "title"
  | "status"
  | "activeRunId"
  | "pendingRuntimeRequest"
  | "latestRunQuiet"
  | "lastResultAt"
  | "latestRunCompletedAt"
  | "lastVisitedAt"
  | "archivedAt"
  | "deletedAt"
  | "updatedAt"
>;

export interface ProjectNeedsEyesOptions {
  readonly environmentId: EnvironmentId;
  /** Optional hosted app origin; when omitted, emits a `t3-thread://` deep link. */
  readonly hostedAppUrl?: string | undefined;
  readonly maxItems?: number | undefined;
}

const REASON_PRIORITY: Readonly<Record<NeedsEyesReason, number>> = {
  needs_approval: 0,
  running: 1,
  completed_unread: 2,
};

function sanitizeTitle(title: string): string {
  const compact = title
    .replace(/[\r\n\t]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (compact.length === 0) return "Untitled thread";
  if (compact.length <= NEEDS_EYES_MAX_TITLE_CHARS) return compact;
  return `${graphemePrefix(compact, NEEDS_EYES_MAX_TITLE_CHARS - 3)}...`;
}

function isRunningShell(shell: NeedsEyesShellInput): boolean {
  return (
    shell.activeRunId !== null ||
    shell.status === "preparing" ||
    shell.status === "starting" ||
    shell.status === "running"
  );
}

function isCompletedUnreadShell(shell: NeedsEyesShellInput): boolean {
  const completedAt = latestResultCompletedAt(shell);
  if (completedAt === null) return false;
  if (shell.lastVisitedAt === null || shell.lastVisitedAt === undefined) return true;
  return DateTime.toEpochMillis(completedAt) > DateTime.toEpochMillis(shell.lastVisitedAt);
}

function classifyShell(shell: NeedsEyesShellInput): NeedsEyesReason | undefined {
  if (shell.deletedAt !== null || shell.archivedAt !== null) return undefined;
  if (shell.pendingRuntimeRequest !== null) return "needs_approval";
  if (isRunningShell(shell)) return "running";
  if (isCompletedUnreadShell(shell)) return "completed_unread";
  return undefined;
}

/**
 * Pure read-only projector turning active thread shells into the compact
 * `"Needs Eyes"` aggregate (opaque `threadId` only; zero transcripts or tokens).
 */
export function projectNeedsEyes(
  shells: ReadonlyArray<NeedsEyesShellInput>,
  options: ProjectNeedsEyesOptions,
): NeedsEyesProjection {
  const maxItems = Math.max(1, Math.min(200, options.maxItems ?? NEEDS_EYES_DEFAULT_MAX_ITEMS));
  let runningCount = 0;
  let needsApprovalCount = 0;
  let completedUnreadCount = 0;
  const candidates: Array<{
    readonly item: NeedsEyesItem;
    readonly priority: number;
    readonly updatedAtMs: number;
  }> = [];

  for (const shell of shells) {
    const reason = classifyShell(shell);
    if (reason === undefined) continue;
    if (reason === "needs_approval") needsApprovalCount += 1;
    else if (reason === "running") runningCount += 1;
    else completedUnreadCount += 1;

    candidates.push({
      priority: REASON_PRIORITY[reason],
      updatedAtMs: DateTime.toEpochMillis(shell.updatedAt),
      item: {
        threadId: shell.id,
        environmentId: options.environmentId,
        title: sanitizeTitle(shell.title),
        reason,
        deepLink: bareThreadLinkHref(
          { environmentId: options.environmentId, threadId: shell.id },
          options.hostedAppUrl,
        ),
      },
    });
  }

  candidates.sort(
    (a, b) =>
      a.priority - b.priority ||
      b.updatedAtMs - a.updatedAtMs ||
      (a.item.threadId < b.item.threadId ? -1 : a.item.threadId > b.item.threadId ? 1 : 0),
  );

  return {
    runningCount,
    needsApprovalCount,
    completedUnreadCount,
    items: candidates.slice(0, maxItems).map((candidate) => candidate.item),
  };
}

/** Reads active thread shells from `ProjectionStoreV2` and computes `"Needs Eyes"`. */
export const readNeedsEyesProjection = Effect.fn("forkNeedsEyesProjection.readNeedsEyesProjection")(
  function* (options?: {
    readonly hostedAppUrl?: string | undefined;
    readonly maxItems?: number | undefined;
  }) {
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const environment = yield* ServerEnvironment.ServerEnvironment;
    const environmentId = yield* environment.getEnvironmentId;
    const decodeSnapshot = yield* projections.readShellSnapshot({ location: "active" });
    const snapshot = yield* decodeSnapshot;
    return projectNeedsEyes(snapshot.threads, {
      environmentId,
      hostedAppUrl: options?.hostedAppUrl,
      maxItems: options?.maxItems,
    });
  },
);

export const NEEDS_EYES_TOOL_NAME = "t3_needs_eyes";

export const NeedsEyesToolInput = Schema.Struct({
  maxItems: Schema.optional(PositiveInt),
});

export const NeedsEyesTool = Tool.make(NEEDS_EYES_TOOL_NAME, {
  description:
    "Return a compact read-only Needs Eyes summary of running, approval-blocked, and completed-unread threads (opaque IDs, titles, deep links, and counts; zero transcripts).",
  parameters: NeedsEyesToolInput,
  success: NeedsEyesProjection,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [
    ProjectionStore.ProjectionStoreV2,
    ServerEnvironment.ServerEnvironment,
    McpInvocationContext.McpInvocationContext,
  ],
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

export const NeedsEyesToolkit = Toolkit.make(NeedsEyesTool);

export const needsEyesLayer = McpToolAccess.toLayer(NeedsEyesToolkit, {
  [NEEDS_EYES_TOOL_NAME]: McpToolAccess.readsAsCaller((params) =>
    readNeedsEyesProjection({ maxItems: params.maxItems }).pipe(
      Effect.mapError(
        (error) =>
          new OrchestratorMcpFailure({
            code: "orchestration_error",
            message: error instanceof Error ? error.message : String(error),
          }),
      ),
    ),
  ),
});
