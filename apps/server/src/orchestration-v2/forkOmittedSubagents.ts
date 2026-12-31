// Fork add-on: nested subagents. See packages/contracts/src/forkShellSubagents.ts.
import type {
  OrchestrationV2ShellSnapshot,
  OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";

type ShellSubagentRow = Pick<OrchestrationV2ThreadShell, "id" | "lineage">;

const shellIndexByFacts = new WeakMap<object, ReadonlyArray<ShellSubagentRow>>();

/**
 * Names the subagents among `rows` that the trimmed `snapshot` leaves out, under the parent it
 * sends. Idle children of an omitted parent (an older settled thread) are not named.
 */
function withOmittedSubagents(
  snapshot: OrchestrationV2ShellSnapshot,
  rows: ReadonlyArray<ShellSubagentRow>,
  omitIdleSubagents: boolean,
): OrchestrationV2ShellSnapshot {
  if (!omitIdleSubagents) return snapshot;
  const sent = new Set<ThreadId>(snapshot.threads.map((thread) => thread.id));
  const byParent = new Map<ThreadId, ThreadId[]>();
  for (const row of rows) {
    const parentId = row.lineage.parentThreadId;
    if (row.lineage.relationshipToParent !== "subagent" || parentId === null) continue;
    if (sent.has(row.id) || !sent.has(parentId)) continue;
    const siblings = byParent.get(parentId);
    if (siblings) siblings.push(row.id);
    else byParent.set(parentId, [row.id]);
  }
  if (byParent.size === 0) return snapshot;
  const omittedSubagents = Array.from(byParent, ([parentThreadId, threadIds]) => ({
    parentThreadId,
    threadIds,
  }));
  return { ...snapshot, omittedSubagents };
}

/** Records the full shell index beside `selection.facts` without changing `selectSubscriberThreads`'s shape. */
export function withCapturedShellIndex<T extends { readonly facts: object }>(
  selection: T,
  index: ReadonlyArray<ShellSubagentRow>,
): T {
  shellIndexByFacts.set(selection.facts, index);
  return selection;
}

/** Attaches `omittedSubagents` to `snapshot` using the captured index for `facts` (or `fallbackRows`). */
export function withOmittedSubagentsForFacts(
  snapshot: OrchestrationV2ShellSnapshot,
  facts: object,
  fallbackRows: ReadonlyArray<ShellSubagentRow>,
  options: { readonly omitIdleSubagents: boolean },
): OrchestrationV2ShellSnapshot {
  return withOmittedSubagents(
    snapshot,
    shellIndexByFacts.get(facts) ?? fallbackRows,
    options.omitIdleSubagents,
  );
}
