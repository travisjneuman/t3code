/**
 * External sessions: live views of agent sessions that run outside T3
 * (Claude Code, Codex, Grok, Pi, Antigravity CLIs and desktop apps), found in
 * each provider's own on-disk session store, and continuing an idle one as a
 * T3 thread. Fork add-on; see docs/internals/external-sessions.md.
 */
import * as Schema from "effect/Schema";
import * as Rpc from "effect/rpc/Rpc";

import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  EnvironmentAuthorizationError,
} from "./auth.ts";
import { NonNegativeInt, ProjectId, ThreadId, TrimmedNonEmptyString } from "./baseSchemas.ts";
import { ProviderDriverKind, ProviderInstanceId } from "./providerInstance.ts";
import {
  SessionContextBreakdown,
  SessionMcpServer,
  SessionOutputFile,
  SessionRecord,
} from "./sessionInsights.ts";

export const EXTERNAL_SESSIONS_WS_METHODS = {
  subscribeList: "externalSessions.subscribeList",
  subscribeSession: "externalSessions.subscribeSession",
  continue: "externalSessions.continue",
  subscribeRunningElsewhere: "externalSessions.subscribeRunningElsewhere",
  archive: "externalSessions.archive",
  unarchive: "externalSessions.unarchive",
  delete: "externalSessions.delete",
  subscribeArchived: "externalSessions.subscribeArchived",
  handBack: "externalSessions.handBack",
  release: "externalSessions.release",
  openInOrigin: "externalSessions.openInOrigin",
  insights: "externalSessions.insights",
  listOlder: "externalSessions.listOlder",
  readEarlier: "externalSessions.readEarlier",
} as const;

/** The streaming methods, for the client's subscription tag union. */
export type ExternalSessionsSubscriptionMethod =
  | typeof EXTERNAL_SESSIONS_WS_METHODS.subscribeList
  | typeof EXTERNAL_SESSIONS_WS_METHODS.subscribeSession
  | typeof EXTERNAL_SESSIONS_WS_METHODS.subscribeRunningElsewhere
  | typeof EXTERNAL_SESSIONS_WS_METHODS.subscribeArchived;

/**
 * The local source updater's merge agent starts its prompt with this, so its
 * Claude sessions can be listed as upstream sync runs ("t3 mmddyy hhmmss").
 */
export const UPSTREAM_SYNC_PROMPT_PREFIX =
  "You are finishing a merge of the upstream T3 Code nightly";

/**
 * running: written to in the last minute (or the provider reports it busy).
 * idle: touched within the last hour. recent: anything older still listed.
 */
export const ExternalSessionLiveness = Schema.Literals(["running", "idle", "recent"]);
export type ExternalSessionLiveness = typeof ExternalSessionLiveness.Type;

/**
 * What the agent's own store records about a session beyond its summary. Each
 * agent records a different subset, so everything but the id is optional.
 * Values that change during a session hold the latest one. Mode and effort
 * values are the agent's own terms ("xhigh", "bypassPermissions", "never").
 */
export const ExternalSessionDetails = Schema.Struct({
  /** The agent's own session id. */
  sessionId: Schema.String,
  /** Reasoning effort or thinking level. */
  effort: Schema.optional(Schema.String),
  /** Every git branch the session ran on, most recently used first. */
  gitBranches: Schema.optional(Schema.Array(Schema.String)),
  /** Version of the CLI or app that last wrote the session. */
  version: Schema.optional(Schema.String),
  /** Approval or permission mode. */
  approval: Schema.optional(Schema.String),
  /** Sandbox mode. */
  sandbox: Schema.optional(Schema.String),
  createdAt: Schema.optional(Schema.String),
  /** Messages, as the agent counts them. */
  messageCount: Schema.optional(Schema.Number),
  /** Agent steps, for agents that count steps instead of messages. */
  stepCount: Schema.optional(Schema.Number),
  /** Tokens in context at the latest model request. */
  contextTokens: Schema.optional(Schema.Number),
  contextWindow: Schema.optional(Schema.Number),
  /** Tokens processed over the whole session, cached input included. */
  totalTokens: Schema.optional(Schema.Number),
});
export type ExternalSessionDetails = typeof ExternalSessionDetails.Type;

export const ExternalSessionSummary = Schema.Struct({
  /** Opaque, stable across restarts: `<driver>:<provider session id>`. */
  key: TrimmedNonEmptyString,
  driver: ProviderDriverKind,
  /** Where the session runs, e.g. "CLI", "Desktop", "VS Code"; null when unknown. */
  origin: Schema.NullOr(Schema.String),
  title: Schema.String,
  cwd: Schema.NullOr(Schema.String),
  model: Schema.NullOr(Schema.String),
  updatedAt: Schema.String,
  liveness: ExternalSessionLiveness,
  /** Parent session key (`<driver>:<parent id>`) when this session is a subagent. */
  parentSessionKey: Schema.optionalKey(Schema.NullOr(Schema.String)),
  /**
   * Set only on a session stream's summaries. The list is pushed whole to
   * every subscriber on each change, so it leaves these out.
   */
  details: Schema.optional(ExternalSessionDetails),
});
export type ExternalSessionSummary = typeof ExternalSessionSummary.Type;

export const ExternalSessionListInput = Schema.Struct({});
export type ExternalSessionListInput = typeof ExternalSessionListInput.Type;

/**
 * Newest first. The server sends a full list on subscribe and after every change.
 * The list is cut to its newest sessions; `total` counts every listable session
 * before the cut, so `total > sessions.length` means older ones can be paged
 * in with `listOlder`. Absent from servers that predate it.
 */
export const ExternalSessionListResult = Schema.Struct({
  sessions: Schema.Array(ExternalSessionSummary),
  total: Schema.optional(NonNegativeInt),
});
export type ExternalSessionListResult = typeof ExternalSessionListResult.Type;

/**
 * One page of the sessions the live list cut, read once rather than streamed.
 * `before` is the last session already shown (its `updatedAt` and `key`); the
 * page holds the sessions after it in list order, newest first.
 */
export const ExternalSessionListOlderInput = Schema.Struct({
  before: Schema.Struct({
    updatedAt: Schema.String,
    key: TrimmedNonEmptyString,
  }),
});
export type ExternalSessionListOlderInput = typeof ExternalSessionListOlderInput.Type;

export const ExternalSessionListOlderResult = Schema.Struct({
  sessions: Schema.Array(ExternalSessionSummary),
  /** More sessions follow this page. */
  more: Schema.Boolean,
});
export type ExternalSessionListOlderResult = typeof ExternalSessionListOlderResult.Type;

export const ExternalSessionMessageRole = Schema.Literals(["user", "assistant", "tool"]);
export type ExternalSessionMessageRole = typeof ExternalSessionMessageRole.Type;

export const ExternalSessionMessage = Schema.Struct({
  id: Schema.String,
  role: ExternalSessionMessageRole,
  text: Schema.String,
  createdAt: Schema.String,
});
export type ExternalSessionMessage = typeof ExternalSessionMessage.Type;

/** How many messages one "Load more" in a session's view adds above the ones shown. */
export const EXTERNAL_SESSION_EARLIER_MESSAGES = 200;

/**
 * One page of a session's messages older than `before`, the oldest message already shown.
 * Some stores number messages from where a read starts, so `before` is found by its id and,
 * failing that, by its time, role and the start of its text.
 */
export const ExternalSessionReadEarlierInput = Schema.Struct({
  key: TrimmedNonEmptyString,
  before: Schema.Struct({
    id: Schema.String,
    createdAt: Schema.String,
    role: ExternalSessionMessageRole,
    textStart: Schema.String,
  }),
});
export type ExternalSessionReadEarlierInput = typeof ExternalSessionReadEarlierInput.Type;

export const ExternalSessionReadEarlierResult = Schema.Struct({
  /** Oldest first, ending just before `before`. */
  messages: Schema.Array(ExternalSessionMessage),
  /** Still older messages can be read with another call. */
  more: Schema.Boolean,
});
export type ExternalSessionReadEarlierResult = typeof ExternalSessionReadEarlierResult.Type;

export const ExternalSessionSubscribeInput = Schema.Struct({
  key: TrimmedNonEmptyString,
});
export type ExternalSessionSubscribeInput = typeof ExternalSessionSubscribeInput.Type;

/**
 * A session stream opens with a snapshot of its newest messages, then sends
 * appended messages and summary changes as the transcript grows. Appended
 * messages are upserted by id: a streamed reply grows in place.
 * `truncated` means older messages exist that the snapshot leaves out.
 */
export const ExternalSessionEvent = Schema.Union([
  Schema.TaggedStruct("snapshot", {
    summary: ExternalSessionSummary,
    messages: Schema.Array(ExternalSessionMessage),
    truncated: Schema.Boolean,
  }),
  Schema.TaggedStruct("append", {
    messages: Schema.Array(ExternalSessionMessage),
  }),
  Schema.TaggedStruct("summary", {
    summary: ExternalSessionSummary,
  }),
]);
export type ExternalSessionEvent = typeof ExternalSessionEvent.Type;

export class ExternalSessionError extends Schema.TaggedError<ExternalSessionError>()(
  "ExternalSessionError",
  {
    message: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {}

const ExternalSessionRpcError = Schema.Union([ExternalSessionError, EnvironmentAuthorizationError]);

export const ExternalSessionContinueInput = Schema.Struct({
  key: TrimmedNonEmptyString,
});
export type ExternalSessionContinueInput = typeof ExternalSessionContinueInput.Type;

/** The T3 thread that owns the session, the same one each time. */
export const ExternalSessionContinueResult = Schema.Struct({
  threadId: ThreadId,
  projectId: ProjectId,
});
export type ExternalSessionContinueResult = typeof ExternalSessionContinueResult.Type;

/** Cannot continue: `provider` cannot resume from disk; `separate-store` cannot see the session;
 * `no-folder` has no working folder; `folder-missing` no longer exists;
 * `no-instance` has no enabled reader for the store; `empty` has nothing to continue.
 */
export const ExternalSessionUnsupportedReason = Schema.Literals([
  "provider",
  "separate-store",
  "no-folder",
  "folder-missing",
  "no-instance",
  "empty",
]);
export type ExternalSessionUnsupportedReason = typeof ExternalSessionUnsupportedReason.Type;

export const EXTERNAL_SESSION_UNSUPPORTED_MESSAGES: Record<
  ExternalSessionUnsupportedReason,
  string
> = {
  provider: "This provider's sessions can be watched here but not continued.",
  "separate-store":
    "T3 runs this agent with its own session store, so it cannot pick up this session here.",
  "no-folder": "This session has no working folder to open as a project.",
  "folder-missing": "This session's working folder no longer exists.",
  "no-instance": "No enabled provider in T3 reads this session's folder.",
  empty: "This session has no messages to continue yet.",
};

const CONTINUABLE_DRIVERS: ReadonlySet<string> = new Set(["claudeAgent", "codex", "grok", "pi"]);
// Antigravity in T3 keeps conversations in a private per-instance GEMINI_HOME.
const SEPARATE_STORE_DRIVERS: ReadonlySet<string> = new Set(["antigravity"]);

/**
 * What can be known from a summary alone. The server checks again, along
 * with the reasons only it can see.
 */
export function externalSessionUnsupportedReason(
  summary: Pick<ExternalSessionSummary, "driver" | "cwd">,
): ExternalSessionUnsupportedReason | null {
  if (SEPARATE_STORE_DRIVERS.has(summary.driver)) return "separate-store";
  if (!CONTINUABLE_DRIVERS.has(summary.driver)) return "provider";
  if (summary.cwd === null) return "no-folder";
  return null;
}

export class ExternalSessionNotFoundError extends Schema.TaggedError<ExternalSessionNotFoundError>()(
  "ExternalSessionNotFoundError",
  { key: Schema.String },
) {
  override get message(): string {
    return "This session is no longer listed.";
  }
}

export class ExternalSessionBusyError extends Schema.TaggedError<ExternalSessionBusyError>()(
  "ExternalSessionBusyError",
  { key: Schema.String },
) {
  override get message(): string {
    return "This session is still running. Stop it in the other app, then continue here.";
  }
}

export class ExternalSessionUnsupportedError extends Schema.TaggedError<ExternalSessionUnsupportedError>()(
  "ExternalSessionUnsupportedError",
  { key: Schema.String, reason: ExternalSessionUnsupportedReason },
) {
  override get message(): string {
    return EXTERNAL_SESSION_UNSUPPORTED_MESSAGES[this.reason];
  }
}

const ExternalSessionContinueRpcError = Schema.Union([
  ExternalSessionNotFoundError,
  ExternalSessionBusyError,
  ExternalSessionUnsupportedError,
  ExternalSessionError,
  EnvironmentAuthorizationError,
]);

const ExternalSessionsSubscribeListRpc = Rpc.make(EXTERNAL_SESSIONS_WS_METHODS.subscribeList, {
  payload: ExternalSessionListInput,
  success: ExternalSessionListResult,
  error: ExternalSessionRpcError,
  stream: true,
});

const ExternalSessionsSubscribeSessionRpc = Rpc.make(
  EXTERNAL_SESSIONS_WS_METHODS.subscribeSession,
  {
    payload: ExternalSessionSubscribeInput,
    success: ExternalSessionEvent,
    error: ExternalSessionRpcError,
    stream: true,
  },
);

const ExternalSessionsContinueRpc = Rpc.make(EXTERNAL_SESSIONS_WS_METHODS.continue, {
  payload: ExternalSessionContinueInput,
  success: ExternalSessionContinueResult,
  error: ExternalSessionContinueRpcError,
});

/** Continued T3 threads whose session is running in its own agent right now. */
export const ExternalSessionRunningElsewhereInput = Schema.Struct({});
export type ExternalSessionRunningElsewhereInput = typeof ExternalSessionRunningElsewhereInput.Type;

/** The whole set, sent on subscribe and whenever it changes. */
export const ExternalSessionRunningElsewhereResult = Schema.Struct({
  threadIds: Schema.Array(ThreadId),
});
export type ExternalSessionRunningElsewhereResult =
  typeof ExternalSessionRunningElsewhereResult.Type;

const ExternalSessionsSubscribeRunningElsewhereRpc = Rpc.make(
  EXTERNAL_SESSIONS_WS_METHODS.subscribeRunningElsewhere,
  {
    payload: ExternalSessionRunningElsewhereInput,
    success: ExternalSessionRunningElsewhereResult,
    error: ExternalSessionRpcError,
    stream: true,
  },
);

/** T3 archive state is shared by all environment clients without moving the native session;
 * `archivedIn` also covers Claude desktop. Hidden until unarchived or run again.
 * Retain title/folder because older Codex archives moved sessions out of the listed store.
 */
export const ExternalSessionArchivedSession = Schema.Struct({
  key: TrimmedNonEmptyString,
  driver: ProviderDriverKind,
  title: Schema.String,
  cwd: Schema.NullOr(Schema.String),
  archivedAt: Schema.String,
  /**
   * Archived in the agent's own store too (Codex archives made before T3's
   * archive became T3-only), so unarchive restores it there.
   */
  nativeArchived: Schema.Boolean,
  /**
   * Set when the agent's own app archived the session and T3 only mirrors
   * that: "claudeDesktop" is the Claude app. T3 cannot unarchive these; they
   * come back when unarchived there. Absent for T3's own archive.
   */
  archivedIn: Schema.optional(Schema.Literals(["claudeDesktop"])),
});
export type ExternalSessionArchivedSession = typeof ExternalSessionArchivedSession.Type;

export const ExternalSessionArchiveInput = Schema.Struct({
  key: TrimmedNonEmptyString,
});
export type ExternalSessionArchiveInput = typeof ExternalSessionArchiveInput.Type;

export const ExternalSessionUnarchiveInput = Schema.Struct({
  key: TrimmedNonEmptyString,
});
export type ExternalSessionUnarchiveInput = typeof ExternalSessionUnarchiveInput.Type;

/**
 * `warning` says why the agent could not unarchive the session in its own
 * store (an older Codex archive); archive never sets it. The change in T3
 * happened regardless.
 */
export const ExternalSessionArchiveResult = Schema.Struct({
  warning: Schema.NullOr(Schema.String),
});
export type ExternalSessionArchiveResult = typeof ExternalSessionArchiveResult.Type;

export const ExternalSessionArchivedInput = Schema.Struct({});
export type ExternalSessionArchivedInput = typeof ExternalSessionArchivedInput.Type;

/** Newest first; the whole set on subscribe and after every change. */
export const ExternalSessionArchivedResult = Schema.Struct({
  sessions: Schema.Array(ExternalSessionArchivedSession),
});
export type ExternalSessionArchivedResult = typeof ExternalSessionArchivedResult.Type;

const ExternalSessionsArchiveRpc = Rpc.make(EXTERNAL_SESSIONS_WS_METHODS.archive, {
  payload: ExternalSessionArchiveInput,
  success: ExternalSessionArchiveResult,
  error: Schema.Union([
    ExternalSessionNotFoundError,
    ExternalSessionError,
    EnvironmentAuthorizationError,
  ]),
});

const ExternalSessionsUnarchiveRpc = Rpc.make(EXTERNAL_SESSIONS_WS_METHODS.unarchive, {
  payload: ExternalSessionUnarchiveInput,
  success: ExternalSessionArchiveResult,
  error: ExternalSessionRpcError,
});

/**
 * Deletes a session from the agent's own store, so its own app loses it too.
 * Refused while it runs, and for Antigravity, which keeps every conversation
 * in one database. It cannot be undone.
 */
export const ExternalSessionDeleteInput = Schema.Struct({
  key: TrimmedNonEmptyString,
});
export type ExternalSessionDeleteInput = typeof ExternalSessionDeleteInput.Type;

export const ExternalSessionDeleteResult = Schema.Struct({});
export type ExternalSessionDeleteResult = typeof ExternalSessionDeleteResult.Type;

const ExternalSessionsDeleteRpc = Rpc.make(EXTERNAL_SESSIONS_WS_METHODS.delete, {
  payload: ExternalSessionDeleteInput,
  success: ExternalSessionDeleteResult,
  error: Schema.Union([
    ExternalSessionNotFoundError,
    ExternalSessionError,
    EnvironmentAuthorizationError,
  ]),
});

/**
 * The provider instance a thread was continued from, read from its id
 * (`import:<instance>:<session id>`, as continue and the onboarding importer
 * make it), or null for any other thread.
 */
export const continuedThreadOriginInstanceId = (threadId: string): ProviderInstanceId | null => {
  if (!threadId.startsWith("import:")) return null;
  const end = threadId.indexOf(":", "import:".length);
  return end === -1 ? null : ProviderInstanceId.make(threadId.slice("import:".length, end));
};

/** Hand a continued thread back to the agent it came from (see `handBack`). */
export const ExternalSessionHandBackInput = Schema.Struct({
  threadId: ThreadId,
});
export type ExternalSessionHandBackInput = typeof ExternalSessionHandBackInput.Type;

export const ExternalSessionHandBackResult = Schema.Struct({});
export type ExternalSessionHandBackResult = typeof ExternalSessionHandBackResult.Type;

const ExternalSessionsHandBackRpc = Rpc.make(EXTERNAL_SESSIONS_WS_METHODS.handBack, {
  payload: ExternalSessionHandBackInput,
  success: ExternalSessionHandBackResult,
  error: ExternalSessionRpcError,
});

/**
 * Give a continued thread's session back to Other Agents: the thread is
 * archived, and continuing the session again unarchives it.
 */
export const ExternalSessionReleaseInput = Schema.Struct({
  threadId: ThreadId,
});
export type ExternalSessionReleaseInput = typeof ExternalSessionReleaseInput.Type;

export const ExternalSessionReleaseResult = Schema.Struct({});
export type ExternalSessionReleaseResult = typeof ExternalSessionReleaseResult.Type;

const ExternalSessionsReleaseRpc = Rpc.make(EXTERNAL_SESSIONS_WS_METHODS.release, {
  payload: ExternalSessionReleaseInput,
  success: ExternalSessionReleaseResult,
  error: ExternalSessionRpcError,
});

/**
 * Whether the app a session runs in can be opened on it: Claude desktop and
 * the Codex app take a link to one session. Fork add-on.
 */
export const externalSessionOpensInOrigin = (session: {
  readonly driver: string;
  readonly origin: string | null;
}): boolean =>
  session.origin === "Desktop" && (session.driver === "claudeAgent" || session.driver === "codex");

/**
 * Whether T3 can delete a session from its agent's own store. Antigravity
 * keeps every session in one database. Fork add-on.
 */
export const externalSessionDeletable = (session: { readonly driver: string }): boolean =>
  CONTINUABLE_DRIVERS.has(session.driver);

/** Opens a session in the app it runs in, on the server's machine. */
export const ExternalSessionOpenInOriginInput = Schema.Struct({
  key: TrimmedNonEmptyString,
});
export type ExternalSessionOpenInOriginInput = typeof ExternalSessionOpenInOriginInput.Type;

export const ExternalSessionOpenInOriginResult = Schema.Struct({});
export type ExternalSessionOpenInOriginResult = typeof ExternalSessionOpenInOriginResult.Type;

const ExternalSessionsOpenInOriginRpc = Rpc.make(EXTERNAL_SESSIONS_WS_METHODS.openInOrigin, {
  payload: ExternalSessionOpenInOriginInput,
  success: ExternalSessionOpenInOriginResult,
  error: ExternalSessionRpcError,
});

/**
 * What the session details card shows beyond the summary's details, in the
 * same shapes a T3 thread's `sessionInsights.get` answers with: where the
 * session runs, the agent's own record of it, its context and MCP servers as
 * far as its store records them, and the files its edit tools changed.
 */
export const ExternalSessionInsightsInput = Schema.Struct({
  key: TrimmedNonEmptyString,
});
export type ExternalSessionInsightsInput = typeof ExternalSessionInsightsInput.Type;

/** One file the session's edit or write tools changed. */
export const ExternalSessionOutputFile = SessionOutputFile;
export type ExternalSessionOutputFile = typeof ExternalSessionOutputFile.Type;

export const ExternalSessionInsightsResult = Schema.Struct({
  /** The name of the machine whose session store this is. */
  host: Schema.String,
  /** Null when the agent's transcript does not record edits T3 can read. */
  outputs: Schema.NullOr(Schema.Array(ExternalSessionOutputFile)),
  /** The transcript is longer than what was read, so older edits may be missing. */
  truncated: Schema.Boolean,
  /** What the agent's store records about the session: counts, tokens, cost, settings. */
  session: Schema.optional(SessionRecord),
  /** Null when the store records nothing about the session's context beyond the summary. */
  context: Schema.optional(Schema.NullOr(SessionContextBreakdown)),
  /** Null when the store does not record the session's MCP servers. */
  mcpServers: Schema.optional(Schema.NullOr(Schema.Array(SessionMcpServer))),
});
export type ExternalSessionInsightsResult = typeof ExternalSessionInsightsResult.Type;

const ExternalSessionsInsightsRpc = Rpc.make(EXTERNAL_SESSIONS_WS_METHODS.insights, {
  payload: ExternalSessionInsightsInput,
  success: ExternalSessionInsightsResult,
  error: ExternalSessionRpcError,
});

const ExternalSessionsListOlderRpc = Rpc.make(EXTERNAL_SESSIONS_WS_METHODS.listOlder, {
  payload: ExternalSessionListOlderInput,
  success: ExternalSessionListOlderResult,
  error: ExternalSessionRpcError,
});

const ExternalSessionsReadEarlierRpc = Rpc.make(EXTERNAL_SESSIONS_WS_METHODS.readEarlier, {
  payload: ExternalSessionReadEarlierInput,
  success: ExternalSessionReadEarlierResult,
  error: ExternalSessionRpcError,
});

const ExternalSessionsSubscribeArchivedRpc = Rpc.make(
  EXTERNAL_SESSIONS_WS_METHODS.subscribeArchived,
  {
    payload: ExternalSessionArchivedInput,
    success: ExternalSessionArchivedResult,
    error: ExternalSessionRpcError,
    stream: true,
  },
);

/** Every external-session RPC, spread into the WebSocket RPC group. */
export const ExternalSessionsRpcs = [
  ExternalSessionsSubscribeListRpc,
  ExternalSessionsSubscribeSessionRpc,
  ExternalSessionsContinueRpc,
  ExternalSessionsSubscribeRunningElsewhereRpc,
  ExternalSessionsArchiveRpc,
  ExternalSessionsUnarchiveRpc,
  ExternalSessionsDeleteRpc,
  ExternalSessionsSubscribeArchivedRpc,
  ExternalSessionsHandBackRpc,
  ExternalSessionsReleaseRpc,
  ExternalSessionsOpenInOriginRpc,
  ExternalSessionsInsightsRpc,
  ExternalSessionsListOlderRpc,
  ExternalSessionsReadEarlierRpc,
] as const;

/** The scope each RPC needs, spread into the server's `RPC_REQUIRED_SCOPES`. */
export const EXTERNAL_SESSIONS_RPC_SCOPES = {
  [EXTERNAL_SESSIONS_WS_METHODS.subscribeList]: AuthOrchestrationReadScope,
  [EXTERNAL_SESSIONS_WS_METHODS.subscribeSession]: AuthOrchestrationReadScope,
  [EXTERNAL_SESSIONS_WS_METHODS.continue]: AuthOrchestrationOperateScope,
  [EXTERNAL_SESSIONS_WS_METHODS.subscribeRunningElsewhere]: AuthOrchestrationReadScope,
  [EXTERNAL_SESSIONS_WS_METHODS.archive]: AuthOrchestrationOperateScope,
  [EXTERNAL_SESSIONS_WS_METHODS.unarchive]: AuthOrchestrationOperateScope,
  [EXTERNAL_SESSIONS_WS_METHODS.delete]: AuthOrchestrationOperateScope,
  [EXTERNAL_SESSIONS_WS_METHODS.subscribeArchived]: AuthOrchestrationReadScope,
  [EXTERNAL_SESSIONS_WS_METHODS.handBack]: AuthOrchestrationOperateScope,
  [EXTERNAL_SESSIONS_WS_METHODS.release]: AuthOrchestrationOperateScope,
  [EXTERNAL_SESSIONS_WS_METHODS.openInOrigin]: AuthOrchestrationOperateScope,
  [EXTERNAL_SESSIONS_WS_METHODS.insights]: AuthOrchestrationReadScope,
  [EXTERNAL_SESSIONS_WS_METHODS.listOlder]: AuthOrchestrationReadScope,
  [EXTERNAL_SESSIONS_WS_METHODS.readEarlier]: AuthOrchestrationReadScope,
} as const;
