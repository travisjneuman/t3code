/**
 * Fork add-on(agent-instructions): reserves every completed task's identity before
 * packing reports into the wake notice budget so one large report cannot crowd out siblings.
 */
import type { OrchestrationV2Subagent } from "@t3tools/contracts/orchestrationV2";

import { foldLargeToolText } from "./SmartLogFolding.ts";

/**
 * Fork inline budget (32 KB) replacing upstream's 16 KB default inside fork hooks
 * so Orchestrator.ts stays at 0 upstream diff.
 */
export const FORK_DELEGATED_RESULT_INLINE_BYTES = 32_000;
const UPSTREAM_DELEGATED_RESULT_INLINE_BYTES = 16_000;
const FAIR_COMPLETION_FOLD_MAX_CHARS = 8_000;
const FAIR_COMPLETION_FOLD_HEAD_CHARS = 3_000;
const FAIR_COMPLETION_FOLD_TAIL_CHARS = 3_000;

let defaultColdArchiveBaseDir: string | null = null;

/** Registers the stateDir used by `SmartLogFolding` to archive folded wake-notice outputs. */
export function setFairCompletionColdArchiveDir(baseDir: string | null): void {
  defaultColdArchiveBaseDir = baseDir;
}

export function resolveDelegatedResultInlineBytes(budgetBytes: number): number {
  return budgetBytes === UPSTREAM_DELEGATED_RESULT_INLINE_BYTES
    ? FORK_DELEGATED_RESULT_INLINE_BYTES
    : budgetBytes;
}

const SECTION_SEPARATOR = "\n\n";
const SECTION_SEPARATOR_BYTES = Buffer.byteLength(SECTION_SEPARATOR);
const SHARED_RETRIEVAL_INSTRUCTION =
  "Use task_status with each omitted taskId above to read its result.";
const SHARED_RETRIEVAL_FOOTER_BYTES =
  SECTION_SEPARATOR_BYTES + Buffer.byteLength(SHARED_RETRIEVAL_INSTRUCTION);

interface TaskNoticeEntry {
  readonly index: number;
  readonly taskId: string;
  readonly label: string;
  readonly omittedText: string;
  readonly omittedBytes: number;
  readonly inlineText: string | null;
  readonly inlineBytes: number | null;
}

function buildEntry(
  index: number,
  taskId: string,
  task: OrchestrationV2Subagent | undefined,
  coldArchiveBaseDir: string | null,
): TaskNoticeEntry {
  // A follow-up gets a fresh task id; the child thread links it to the task delegate_task returned.
  const thread = task?.childThreadId == null ? "" : ` in child thread ${task.childThreadId}`;
  const title = task?.title?.replace(/\s+/g, " ").trim();
  const label =
    task === undefined
      ? `Delegated task ${taskId} reached a terminal state`
      : `Delegated task ${title ? `"${title}" ` : ""}[${task.status}]${thread} (…${taskId.slice(-4)})`;
  const omittedText = task === undefined ? label : `${label} (taskId ${taskId})`;
  const foldedResult =
    task?.result != null
      ? foldLargeToolText(coldArchiveBaseDir, task.result, {
          maxChars: FAIR_COMPLETION_FOLD_MAX_CHARS,
          headChars: FAIR_COMPLETION_FOLD_HEAD_CHARS,
          tailChars: FAIR_COMPLETION_FOLD_TAIL_CHARS,
        }).text
      : null;
  const inlineText = foldedResult !== null ? `${label}:\n${foldedResult}` : null;
  return {
    index,
    taskId,
    label,
    omittedText,
    omittedBytes: Buffer.byteLength(omittedText),
    inlineText,
    inlineBytes: inlineText === null ? null : Buffer.byteLength(inlineText),
  };
}

export function formatFairDelegatedCompletionNotice(
  taskIds: ReadonlyArray<string>,
  tasks: ReadonlyArray<OrchestrationV2Subagent>,
  budgetBytes: number = FORK_DELEGATED_RESULT_INLINE_BYTES,
  coldArchiveBaseDir: string | null = defaultColdArchiveBaseDir,
): string {
  if (taskIds.length === 0) return "";
  const effectiveBudgetBytes = resolveDelegatedResultInlineBytes(budgetBytes);

  const taskById = new Map<string, OrchestrationV2Subagent>(tasks.map((task) => [task.id, task]));
  const entries = taskIds.map((taskId, index) =>
    buildEntry(index, taskId, taskById.get(taskId), coldArchiveBaseDir),
  );

  // Preserve exact upstream single-task wording and behavior.
  if (entries.length === 1) {
    const only = entries[0]!;
    if (only.inlineText !== null && only.inlineBytes! <= effectiveBudgetBytes) {
      return only.inlineText;
    }
    return `${only.label}. Use task_status with taskId ${only.taskId} to read the result.`;
  }

  // Fast path: every task has a result and all full reports fit within the budget.
  if (entries.every((entry) => entry.inlineText !== null)) {
    const allInlineBytes =
      entries.reduce((total, entry) => total + entry.inlineBytes!, 0) +
      (entries.length - 1) * SECTION_SEPARATOR_BYTES;
    if (allInlineBytes <= effectiveBudgetBytes) {
      return entries.map((entry) => entry.inlineText!).join(SECTION_SEPARATOR);
    }
  }

  // Reserve every task's identity, status, taskId, separators, and shared retrieval footer first.
  let currentBytes =
    entries.reduce((total, entry) => total + entry.omittedBytes, 0) +
    (entries.length - 1) * SECTION_SEPARATOR_BYTES +
    SHARED_RETRIEVAL_FOOTER_BYTES;

  // Shortest-first packing (tie-broken by original task order) matches iterative fair-share
  // water-filling: no single huge early report can displace shorter sibling reports.
  const candidates = entries
    .flatMap((entry) =>
      entry.inlineBytes === null
        ? []
        : [{ index: entry.index, delta: entry.inlineBytes - entry.omittedBytes }],
    )
    .toSorted((left, right) => left.delta - right.delta || left.index - right.index);

  const inlinedIndexes = new Set<number>();
  for (const candidate of candidates) {
    if (candidate.delta <= 0 || currentBytes + candidate.delta <= effectiveBudgetBytes) {
      inlinedIndexes.add(candidate.index);
      currentBytes += candidate.delta;
    }
  }

  const sections = entries.map((entry) =>
    inlinedIndexes.has(entry.index) ? entry.inlineText! : entry.omittedText,
  );
  if (inlinedIndexes.size === entries.length) {
    return sections.join(SECTION_SEPARATOR);
  }
  return `${sections.join(SECTION_SEPARATOR)}${SECTION_SEPARATOR}${SHARED_RETRIEVAL_INSTRUCTION}`;
}
