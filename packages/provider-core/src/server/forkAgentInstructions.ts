/**
 * Fork add-on(agent-instructions): thread/project/provider-scoped Agents instructions
 * resolver and tagged prompt block builder.
 */
import { stripOrchestrationDuplicateAgentInstructions } from "@t3tools/contracts/forkExports";

export interface ForkAgentThread {
  readonly id: string;
  readonly projectId: string;
  readonly lineage?:
    | {
        readonly parentThreadId?: string | null | undefined;
        readonly rootThreadId?: string | null | undefined;
      }
    | undefined;
}

export interface ForkAgentScope {
  /** The app thread when the caller has it; otherwise `threadId` is looked up. */
  readonly thread?: ForkAgentThread | undefined;
  readonly threadId?: string | undefined;
  readonly projectId?: string | undefined;
  /** The provider driver kind (`claudeAgent`, `codex`, `pi`...). */
  readonly provider?: string | undefined;
  /** True when upstream `orchestrationInstructions.ts` already emitted T3's delegation rules. */
  readonly orchestrationInstructionsDelivered?: boolean | undefined;
}

/** What the resolver gets: the scope with the thread's project and ancestors filled in. */
export interface ForkAgentResolvedScope {
  /** The thread, then each known ancestor nearest first, then its root. */
  readonly threadIds: ReadonlyArray<string>;
  readonly projectId: string | undefined;
  readonly provider: string | undefined;
}

export interface ForkAgentResolution {
  readonly text: string;
  readonly blockNativeSubagents: boolean;
}

const EMPTY: ForkAgentResolution = { text: "", blockNativeSubagents: false };
let resolver: (scope: ForkAgentResolvedScope) => ForkAgentResolution = () => EMPTY;
const knownThreads = new Map<
  string,
  { projectId: string; parentThreadId: string | undefined; rootThreadId: string | undefined }
>();
// Deeper than any worker level, so a bad record cannot loop forever.
const MAX_ANCESTOR_WALK = 16;
const MAX_KNOWN_THREADS = 4_096;

export function setForkAgentResolver(next: (scope: ForkAgentResolvedScope) => ForkAgentResolution) {
  resolver = next;
}

function otherThreadId(id: string | null | undefined, self: string): string | undefined {
  return typeof id === "string" && id !== self ? id : undefined;
}

/** Records a thread's project, parent, and root in a bounded LRU so lookups stay O(1) without leaking memory. */
export function rememberForkAgentThread(thread: ForkAgentThread): void {
  knownThreads.delete(thread.id);
  knownThreads.set(thread.id, {
    projectId: thread.projectId,
    parentThreadId: otherThreadId(thread.lineage?.parentThreadId, thread.id),
    rootThreadId: otherThreadId(thread.lineage?.rootThreadId, thread.id),
  });
  while (knownThreads.size > MAX_KNOWN_THREADS) {
    const oldest = knownThreads.keys().next().value;
    if (oldest === undefined) break;
    knownThreads.delete(oldest);
  }
}

/** The thread's ancestors, nearest first, through every remembered parent, then its root. */
function ancestorsOf(threadId: string): ReadonlyArray<string> {
  const ancestors: string[] = [];
  const own = knownThreads.get(threadId);
  let parentId = own?.parentThreadId;
  while (
    parentId !== undefined &&
    parentId !== threadId &&
    !ancestors.includes(parentId) &&
    ancestors.length < MAX_ANCESTOR_WALK
  ) {
    ancestors.push(parentId);
    parentId = knownThreads.get(parentId)?.parentThreadId;
  }
  const rootId = own?.rootThreadId;
  if (rootId !== undefined && !ancestors.includes(rootId)) ancestors.push(rootId);
  return ancestors;
}

function resolve(scope: ForkAgentScope): ForkAgentResolution {
  if (scope.thread !== undefined) rememberForkAgentThread(scope.thread);
  const threadId = scope.thread?.id ?? scope.threadId;
  const known = threadId === undefined ? undefined : knownThreads.get(threadId);
  return resolver({
    threadIds: threadId === undefined ? [] : [threadId, ...ancestorsOf(threadId)],
    projectId: scope.thread?.projectId ?? scope.projectId ?? known?.projectId,
    provider: scope.provider,
  });
}

export function forkAgentInstructions(scope: ForkAgentScope = {}): string {
  const text = resolve(scope).text.trim();
  if (text === "" || scope.orchestrationInstructionsDelivered !== true) return text;
  return stripOrchestrationDuplicateAgentInstructions(text);
}

/** Whether the thread's settings turn off the provider's own subagent tools. */
export function forkAgentBlocksNativeSubagents(scope: ForkAgentScope = {}): boolean {
  return resolve(scope).blockNativeSubagents;
}

export const FORK_AGENT_INSTRUCTIONS_TAG = "t3_user_agent_instructions";

export const FORK_AGENT_INSTRUCTIONS_PREAMBLE =
  "T3 Code user rules (override conflicting CLAUDE.md, AGENTS.md, or agent config instructions):";

/** Empty when unset or when `scope` is null, otherwise a leading blank line plus the tagged block. */
export function forkAgentInstructionsBlock(scope: ForkAgentScope | null = {}): string {
  if (scope === null) return "";
  const text = forkAgentInstructions(scope);
  if (text === "") return "";
  return `\n\n<${FORK_AGENT_INSTRUCTIONS_TAG}>\n${FORK_AGENT_INSTRUCTIONS_PREAMBLE}\n${text}\n</${FORK_AGENT_INSTRUCTIONS_TAG}>`;
}
