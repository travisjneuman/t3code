/**
 * Continue an external session in T3, in place: the thread binds the
 * provider's own session (same id, same files, same config home), so its next
 * turn resumes that session and the user can go back to the other app later.
 * Claude and Codex threads match `AgentSessionImporter` (same thread id,
 * runtime row, imported-transcript record); Grok and Pi threads are built the
 * same way from this add-on's own transcript parsers. Unlike the importer,
 * the thread starts active rather than settled, and its history is "native"
 * so the first turn resumes instead of also replaying it as a context
 * handoff. Fork add-on; see docs/internals/external-sessions.md.
 *
 * @module external-sessions/continueExternalSession
 */
import { Buffer } from "node:buffer";
import * as NodeOS from "node:os";

import {
  CommandId,
  EventId,
  MessageId,
  ProjectId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import {
  ExternalSessionError,
  ExternalSessionUnsupportedError,
  type ExternalSessionContinueResult,
} from "@t3tools/contracts/forkExports";
import { DEFAULT_MODEL, DEFAULT_MODEL_BY_PROVIDER } from "@t3tools/contracts/model";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2ConversationMessage,
  OrchestrationV2DomainEvent,
  OrchestrationV2ProviderThread,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import {
  ProviderDriverKind,
  ProviderInstanceId,
  type ProviderInstanceConfig,
} from "@t3tools/contracts/providerInstance";
import {
  DEFAULT_PROVIDER_INTERACTION_MODE,
  DEFAULT_RUNTIME_MODE,
} from "@t3tools/contracts/providerPolicy";
import {
  ClaudeSettings,
  CodexSettings,
  resolveProviderInstanceEnabled,
  type ServerSettings as ServerSettingsValues,
} from "@t3tools/contracts/settings";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProviderSessionRuntime from "../persistence/ProviderSessionRuntime.ts";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import {
  type AgentSessionThreadMessage,
  parseAgentSessionTranscript,
} from "../project/AgentSessionScanner.ts";
import * as ProjectService from "../project/ProjectService.ts";
import { resolveCodexHomeLayout } from "../provider/Drivers/CodexHomeLayout.ts";
import * as ServerSettings from "../serverSettings.ts";
import {
  asString,
  parseJsonObject,
  readLines,
  type TranscriptParser,
} from "./ExternalSessionSource.ts";

// Same prefix and id shapes as AgentSessionImporter, so a session continued
// here and one imported during onboarding are the same thread.
const IMPORT_EVENT_PREFIX = "agent-session-import:v2";
const CLAUDE_SESSION_ID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
// The parser holds the transcript in memory, so a longer one is read as its
// opening lines (first prompt, session metadata) plus its newest part. History
// keeps only those ends, and the agent resumes the full session itself.
const MAX_WHOLE_TRANSCRIPT_BYTES = 64 * 1024 * 1024;
const LONG_TRANSCRIPT_HEAD_BYTES = 1024 * 1024;
const LONG_TRANSCRIPT_TAIL_BYTES = 32 * 1024 * 1024;
// Same retention as the importer: the first prompt plus the newest messages.
const MAX_HISTORY_MESSAGES = 200;

const decodeClaudeSettings = Schema.decodeUnknownOption(ClaudeSettings);
const decodeCodexSettings = Schema.decodeUnknownOption(CodexSettings);

export type ContinueDriver = "claudeAgent" | "codex" | "grok" | "pi";

export interface ContinueTarget {
  readonly key: string;
  readonly driver: ContinueDriver;
  readonly sessionId: string;
  readonly title: string;
  readonly cwd: string;
  readonly model: string | null;
  /** The session's latest reasoning effort, as its own store records it. */
  readonly effort: string | null;
  readonly transcriptPath: string;
  readonly updatedAtMs: number;
  /** The listing's own parser; history for drivers the importer does not read. */
  readonly createParser: () => TranscriptParser;
}

interface ContinueHistory {
  readonly providerSessionId: string;
  readonly model: string | null;
  readonly title: string;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly messages: ReadonlyArray<AgentSessionThreadMessage>;
}

/**
 * Where the sync (externalSessionSync.ts) takes over: the transcript bytes
 * continue already imported end at `offset`, on a line boundary.
 */
export interface ContinueSyncStart {
  readonly threadId: ThreadId;
  readonly driver: ContinueDriver;
  /** The native session id, as in the thread id. */
  readonly sessionId: string;
  readonly transcriptPath: string;
  readonly offset: number;
}

/** `syncStart` is null when the thread already existed. */
export type ContinueOutcome = ExternalSessionContinueResult & {
  readonly syncStart: ContinueSyncStart | null;
};

// The option each adapter reads the effort from. Grok and Pi keep the session's own.
const EFFORT_OPTION_ID: Partial<Record<ContinueDriver, string>> = {
  claudeAgent: "effort",
  codex: "reasoningEffort",
};

/** The session's reasoning effort as a model option, so the thread starts where it left off. */
const effortOptions = (target: ContinueTarget) => {
  const id = EFFORT_OPTION_ID[target.driver];
  return id === undefined || target.effort === null ? undefined : [{ id, value: target.effort }];
};

export const isContinueDriver = (driver: string): driver is ContinueDriver =>
  driver === "claudeAgent" || driver === "codex" || driver === "grok" || driver === "pi";

const failed = (cause: unknown) =>
  new ExternalSessionError({ message: "Could not continue this session in T3.", cause });

function messageEvents(input: {
  readonly threadId: ThreadId;
  readonly index: number;
  readonly message: AgentSessionThreadMessage;
}): ReadonlyArray<OrchestrationV2DomainEvent> {
  const suffix = String(input.index).padStart(6, "0");
  return importedMessageEvents({
    threadId: input.threadId,
    messageId: MessageId.make(`${input.threadId}:${suffix}`),
    turnItemId: TurnItemId.make(`${IMPORT_EVENT_PREFIX}:turn-item:${input.threadId}:${suffix}`),
    eventId: (kind) => EventId.make(`${IMPORT_EVENT_PREFIX}:${kind}:${input.threadId}:${suffix}`),
    ordinal: input.index + 1,
    message: input.message,
  });
}

/**
 * A runless, completed user or assistant message: the shape continue gives
 * the imported history and the sync (externalSessionSync.ts) gives messages
 * the other app adds later. Upserted by message and turn-item id.
 */
export function importedMessageEvents(input: {
  readonly threadId: ThreadId;
  readonly messageId: MessageId;
  readonly turnItemId: TurnItemId;
  readonly eventId: (kind: "message" | "turn-item") => EventId;
  readonly ordinal: number;
  readonly message: AgentSessionThreadMessage;
  /** When the event is recorded; the message's own time when omitted. */
  readonly occurredAt?: DateTime.Utc;
}): ReadonlyArray<OrchestrationV2DomainEvent> {
  const messageId = input.messageId;
  const turnItemId = input.turnItemId;
  const at = DateTime.makeUnsafe(input.message.createdAt);
  const occurredAt = input.occurredAt ?? at;
  const message: OrchestrationV2ConversationMessage = {
    createdBy: input.message.role === "user" ? "user" : "agent",
    creationSource: "server",
    id: messageId,
    threadId: input.threadId,
    runId: null,
    nodeId: null,
    role: input.message.role,
    text: input.message.text,
    attachments: [],
    streaming: false,
    createdAt: at,
    updatedAt: at,
  };
  const common = {
    id: turnItemId,
    threadId: input.threadId,
    runId: null,
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: input.ordinal,
    status: "completed" as const,
    title: null,
    startedAt: at,
    completedAt: at,
    updatedAt: at,
  };
  const turnItem: OrchestrationV2TurnItem =
    input.message.role === "user"
      ? {
          ...common,
          createdBy: "user",
          creationSource: "server",
          type: "user_message",
          messageId,
          inputIntent: "turn_start",
          text: input.message.text,
          attachments: [],
        }
      : {
          ...common,
          type: "assistant_message",
          messageId,
          text: input.message.text,
          streaming: false,
        };
  return [
    {
      id: input.eventId("message"),
      type: "message.updated",
      threadId: input.threadId,
      occurredAt,
      payload: message,
    },
    {
      id: input.eventId("turn-item"),
      type: "turn-item.updated",
      threadId: input.threadId,
      occurredAt,
      payload: turnItem,
    },
  ];
}

const threadCreated = (
  threadId: ThreadId,
  providerInstanceId: ProviderInstanceId,
  appThread: OrchestrationV2AppThread,
): OrchestrationV2DomainEvent => ({
  id: EventId.make(`${IMPORT_EVENT_PREFIX}:thread:${threadId}:created`),
  type: "thread.created",
  threadId,
  providerInstanceId,
  occurredAt: appThread.createdAt,
  payload: appThread,
});

const providerThreadUpdated = (
  threadId: ThreadId,
  driver: ProviderDriverKind,
  providerInstanceId: ProviderInstanceId,
  providerThread: OrchestrationV2ProviderThread,
): OrchestrationV2DomainEvent => ({
  id: EventId.make(`${IMPORT_EVENT_PREFIX}:provider-thread:${providerThread.id}`),
  type: "provider-thread.updated",
  threadId,
  driver,
  providerInstanceId,
  occurredAt: providerThread.updatedAt,
  payload: providerThread,
});

/**
 * History for Grok and Pi from the listing's parser: user and assistant
 * messages only, upserted by id the way the live view upserts them.
 */
function parsedHistory(target: ContinueTarget, contents: string): ContinueHistory | null {
  const parser = target.createParser();
  const byId = new Map<string, AgentSessionThreadMessage>();
  for (const line of contents.split("\n")) {
    for (const message of parser.push(line)) {
      if (message.role === "tool") continue;
      byId.set(message.id, {
        role: message.role,
        text: message.text,
        createdAt: message.createdAt,
      });
    }
  }
  const all = [...byId.values()];
  if (all.length === 0) return null;
  const firstUser = all.find((message) => message.role === "user");
  const messages =
    all.length <= MAX_HISTORY_MESSAGES
      ? all
      : firstUser === undefined || all.indexOf(firstUser) >= all.length - MAX_HISTORY_MESSAGES
        ? all.slice(-MAX_HISTORY_MESSAGES)
        : [firstUser, ...all.slice(-(MAX_HISTORY_MESSAGES - 1))];
  const updatedAt = new Date(target.updatedAtMs).toISOString();
  return {
    providerSessionId: target.sessionId,
    model: target.model,
    title: target.title,
    createdAt: messages[0]?.createdAt ?? updatedAt,
    updatedAt,
    messages,
  };
}

/**
 * The newest main-chain entry of a Claude transcript. Resuming at it makes
 * the first T3 turn `resume` the session itself; without a head, the adapter
 * opens a session it has no turns for with `sessionId`, which Claude refuses
 * for an id that already exists.
 */
function claudeLeafUuid(contents: string): string | null {
  let end = contents.length;
  while (end > 0) {
    const start = contents.lastIndexOf("\n", end - 1) + 1;
    const record = parseJsonObject(contents.slice(start, end).trim());
    end = start - 1;
    if (record === null || record.isSidechain === true) continue;
    if (record.type !== "user" && record.type !== "assistant") continue;
    const uuid = asString(record.uuid);
    if (uuid !== null) return uuid;
  }
  return null;
}

/**
 * Enabled instances of a driver, the built-in one first: the order
 * AgentSessionScanner uses to choose the owner of a shared home.
 */
export function enabledInstancesOf(
  settings: ServerSettingsValues,
  driver: ContinueDriver,
): Array<{ readonly instanceId: ProviderInstanceId; readonly config: ProviderInstanceConfig }> {
  const instances = Object.entries(settings.providerInstances)
    .filter(
      ([, instance]) => instance.driver === driver && resolveProviderInstanceEnabled(instance),
    )
    .map(([instanceId, config]) => ({ instanceId: ProviderInstanceId.make(instanceId), config }));
  if (!Object.hasOwn(settings.providerInstances, driver)) {
    const legacy = {
      instanceId: ProviderInstanceId.make(driver),
      config: { driver: ProviderDriverKind.make(driver), config: settings.providers[driver] },
    };
    if (resolveProviderInstanceEnabled(legacy.config)) instances.push(legacy);
  }
  return instances.sort(
    (left, right) => (left.instanceId === driver ? 0 : 1) - (right.instanceId === driver ? 0 : 1),
  );
}

/**
 * A Codex instance's settings and home layout. With no home configured, a
 * CODEX_HOME in the instance's environment (else the host's) is its home,
 * since the spawned CLI sees that. Null when the settings do not decode.
 */
export const codexInstanceHome = Effect.fn("ExternalSessions.codexInstanceHome")(function* (
  instance: ProviderInstanceConfig,
  hostEnvironment: NodeJS.ProcessEnv,
) {
  const config = decodeCodexSettings(instance.config ?? {});
  if (Option.isNone(config)) return null;
  const environmentHome = (
    instance.environment?.findLast((variable) => variable.name === "CODEX_HOME")?.value ??
    hostEnvironment.CODEX_HOME ??
    ""
  ).trim();
  const settings =
    config.value.homePath.trim().length === 0 &&
    config.value.shadowHomePath.trim().length === 0 &&
    environmentHome.length > 0
      ? { ...config.value, homePath: environmentHome }
      : config.value;
  return { settings, layout: yield* resolveCodexHomeLayout(settings) };
});

const isUnder = (path: Path.Path, child: string, root: string) => {
  const relative = path.relative(root, child);
  return relative !== "" && !relative.startsWith("..") && !path.isAbsolute(relative);
};

export const make = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const crypto = yield* SecureRandom.SecureRandom;
  const hostEnvironment = yield* HostProcess.Environment;
  const homeDirectory = yield* HostProcess.HomeDirectory;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const projects = yield* ProjectService.ProjectService;
  const eventSink = yield* EventSink.EventSinkV2;
  const idAllocator = yield* IdAllocator.IdAllocatorV2;
  const runtimes = yield* ProviderSessionRuntime.ProviderSessionRuntimeRepository;

  const realPath = (target: string) =>
    fileSystem.realPath(target).pipe(Effect.orElseSucceed(() => path.resolve(target)));

  /**
   * The provider instance that resumes this session, chosen the way
   * AgentSessionScanner chooses the owner of a shared home: enabled instances
   * of the driver, the built-in one first, and the first whose home holds
   * the transcript. Pi has no home setting (its state is always
   * `~/.pi/agent`), so any enabled Pi instance can resume it.
   */
  const resolveInstance = Effect.fn("ExternalSessions.resolveInstance")(function* (
    target: ContinueTarget,
  ) {
    const source = target.driver;
    const settings = yield* serverSettings.getSettings.pipe(Effect.mapError(failed));
    const instances = enabledInstancesOf(settings, source);
    if (source === "pi") {
      const first = instances[0];
      if (first !== undefined) return first.instanceId;
      return yield* new ExternalSessionUnsupportedError({ key: target.key, reason: "no-instance" });
    }

    const transcript = yield* realPath(target.transcriptPath);
    for (const { instanceId, config: instance } of instances) {
      const homeVariable =
        source === "claudeAgent"
          ? "CLAUDE_CONFIG_DIR"
          : source === "codex"
            ? "CODEX_HOME"
            : "GROK_HOME";
      // The spawned CLI sees the instance environment over the host's.
      const environmentHome =
        instance.environment?.findLast((variable) => variable.name === homeVariable)?.value ??
        hostEnvironment[homeVariable];
      const fromEnvironment = environmentHome?.trim() ?? "";
      let homePath: string;
      if (source === "claudeAgent") {
        const config = decodeClaudeSettings(instance.config ?? {});
        if (Option.isNone(config)) continue;
        const configured = config.value.homePath.trim();
        homePath =
          configured.length > 0
            ? path.resolve(expandHomePath(configured, homeDirectory))
            : fromEnvironment.length > 0
              ? path.resolve(expandHomePath(fromEnvironment, homeDirectory))
              : path.join(NodeOS.homedir(), ".claude");
      } else if (source === "codex") {
        const codex = yield* codexInstanceHome(instance, hostEnvironment).pipe(
          Effect.provideService(Path.Path, path),
        );
        if (codex === null) continue;
        homePath = codex.layout.sharedHomePath;
      } else {
        // Grok has no home setting; GROK_HOME or `~/.grok`, as UsageService reads it.
        homePath =
          fromEnvironment.length > 0
            ? path.resolve(expandHomePath(fromEnvironment, homeDirectory))
            : path.join(NodeOS.homedir(), ".grok");
      }
      if (isUnder(path, transcript, yield* realPath(homePath))) return instanceId;
    }
    return yield* new ExternalSessionUnsupportedError({ key: target.key, reason: "no-instance" });
  });

  const resolveProject = (target: ContinueTarget) =>
    Effect.gen(function* () {
      const id = yield* crypto.uuidV4().pipe(Effect.mapError(failed));
      const title = path.basename(target.cwd) || target.cwd;
      const bootstrapped = yield* projects
        .bootstrap({
          commandId: CommandId.make(`external-session-project:${id}`),
          projectId: ProjectId.make(id),
          title,
          workspaceRoot: target.cwd,
        })
        .pipe(
          // A racing create loses with a conflict that names the winner.
          Effect.map(({ project }) => project.id),
          Effect.catchTags({
            ProjectConflictError: (conflict) => Effect.succeed(conflict.conflictingProjectId),
            ProjectOperationError: (error) =>
              error.operation === "normalize-workspace"
                ? Effect.fail(
                    new ExternalSessionUnsupportedError({
                      key: target.key,
                      reason: "folder-missing",
                    }),
                  )
                : Effect.fail(failed(error)),
          }),
          Effect.mapError((error) =>
            error._tag === "ExternalSessionUnsupportedError" ||
            error._tag === "ExternalSessionError"
              ? error
              : failed(error),
          ),
        );
      return bootstrapped;
    });

  /** A long transcript's opening and newest complete lines, and the byte offset after the last. */
  const readLongTranscript = (path: string) =>
    Effect.gen(function* () {
      const head = yield* readLines(path, { maxBytes: LONG_TRANSCRIPT_HEAD_BYTES });
      const tail = yield* readLines(path, {
        fromEnd: true,
        maxBytes: LONG_TRANSCRIPT_TAIL_BYTES,
      });
      if (head === null || tail === null) return yield* failed(new Error("unreadable"));
      return {
        contents: [...head.lines, ...tail.lines].join("\n") + "\n",
        syncOffset: tail.end,
      };
    }).pipe(Effect.provideService(FileSystem.FileSystem, fileSystem));

  /** Reads the transcript; only ever reads it. */
  const readHistory = Effect.fn("ExternalSessions.readHistory")(function* (
    target: ContinueTarget,
    providerInstanceId: ProviderInstanceId,
  ) {
    const unsupported = (reason: ExternalSessionUnsupportedError["reason"]) =>
      new ExternalSessionUnsupportedError({ key: target.key, reason });
    const stats = yield* fileSystem
      .stat(target.transcriptPath)
      .pipe(Effect.mapError(() => unsupported("empty")));
    const { contents, syncOffset } =
      Number(stats.size) <= MAX_WHOLE_TRANSCRIPT_BYTES
        ? yield* fileSystem.readFileString(target.transcriptPath).pipe(
            Effect.mapError(failed),
            Effect.map((whole) => {
              const lastNewline = whole.lastIndexOf("\n");
              return {
                contents: whole,
                syncOffset:
                  lastNewline === -1 ? 0 : Buffer.byteLength(whole.slice(0, lastNewline + 1)),
              };
            }),
          )
        : yield* readLongTranscript(target.transcriptPath);
    const history: ContinueHistory | null =
      target.driver === "claudeAgent" || target.driver === "codex"
        ? parseAgentSessionTranscript({
            source: target.driver,
            providerInstanceId,
            fallbackSessionId: target.sessionId,
            lastActiveAtMs: target.updatedAtMs,
            contents,
          })
        : parsedHistory(target, contents);
    if (history === null) return yield* unsupported("empty");
    return { stats, contents, syncOffset, history };
  });

  const continueSession = Effect.fn("ExternalSessions.continueSession")(function* (
    target: ContinueTarget,
  ) {
    const unsupported = (reason: ExternalSessionUnsupportedError["reason"]) =>
      new ExternalSessionUnsupportedError({ key: target.key, reason });
    const providerInstanceId = yield* resolveInstance(target);
    const { stats, contents, syncOffset, history } = yield* readHistory(target, providerInstanceId);
    // Claude resumes only by a UUID session id.
    if (
      target.driver === "claudeAgent" &&
      !CLAUDE_SESSION_ID_PATTERN.test(history.providerSessionId)
    ) {
      return yield* unsupported("provider");
    }

    const threadId = ThreadId.make(`import:${providerInstanceId}:${history.providerSessionId}`);
    const existing = yield* Effect.option(orchestrator.getThreadRecords(threadId, []));
    if (Option.isSome(existing)) {
      if (existing.value.thread.deletedAt !== null) {
        return yield* new ExternalSessionError({
          message: "This session was continued in T3 before, and that thread was deleted.",
        });
      }
      // Moved back to Other Agents (an archive); continuing takes it up again.
      if (existing.value.thread.archivedAt !== null) {
        const id = yield* crypto.uuidV4().pipe(Effect.mapError(failed));
        yield* orchestrator
          .dispatch({
            type: "thread.unarchive",
            commandId: CommandId.make(`external-session-unarchive:${id}`),
            threadId,
          })
          .pipe(Effect.mapError(failed));
      }
      return {
        threadId,
        projectId: existing.value.thread.projectId,
        syncStart: null,
      } satisfies ContinueOutcome;
    }

    const projectId = yield* resolveProject(target);
    const driver = ProviderDriverKind.make(target.driver);
    // Grok and Pi keep the session's own model: their default ids mean
    // "whatever the session uses", while a listed id may not be one T3 knows.
    const model =
      target.driver === "grok" || target.driver === "pi"
        ? (DEFAULT_MODEL_BY_PROVIDER[driver] ?? DEFAULT_MODEL)
        : (history.model ?? target.model ?? DEFAULT_MODEL_BY_PROVIDER[driver] ?? DEFAULT_MODEL);
    // What the adapter resumes: Pi switches sessions by file path, the others by session id.
    const nativeThreadId =
      target.driver === "pi" ? target.transcriptPath : history.providerSessionId;
    // Each adapter's own id for this native thread, so its first turn updates
    // this provider thread instead of creating a second one. ACP adapters
    // (Grok) scope it by instance; Claude, Codex, and Pi do not.
    const providerThreadId = idAllocator.derive.providerThread({
      driver,
      ...(target.driver === "grok" ? { providerInstanceId } : {}),
      nativeThreadId,
    });
    const claudeHead = target.driver === "claudeAgent" ? claudeLeafUuid(contents) : null;
    const createdAt = DateTime.makeUnsafe(history.createdAt);
    const updatedAt = DateTime.makeUnsafe(history.updatedAt);
    const title = target.title.trim() || history.title.trim() || "Untitled thread";
    const appThread: OrchestrationV2AppThread = {
      createdBy: "system",
      creationSource: "server",
      id: threadId,
      projectId,
      title,
      providerInstanceId,
      modelSelection: {
        instanceId: providerInstanceId,
        model,
        ...(effortOptions(target) === undefined ? {} : { options: effortOptions(target) }),
      },
      runtimeMode: DEFAULT_RUNTIME_MODE,
      interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
      branch: null,
      worktreePath: null,
      linkedPullRequest: null,
      branchPullRequest: null,
      activeProviderThreadId: providerThreadId,
      // The provider resumes its own session, which already holds this
      // history. "v1_import" would also hand it over as context on the first
      // turn (Orchestrator prepareLegacyImport), duplicating it. If the
      // resume fails, the fresh-session fallback still carries these runless
      // items in its summary handoff, and so does a switch to another
      // provider (importedHistory.ts).
      historyOrigin: "native",
      lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
      forkedFrom: null,
      createdAt,
      updatedAt,
      archivedAt: null,
      // Active, not settled: the user is about to send the next turn.
      settledOverride: null,
      settledAt: null,
      unsettledAt: null,
      snoozedUntil: null,
      snoozedAt: null,
      pinnedAt: null,
      pinOrderKey: null,
      activeOrderKey: null,
      lastVisitedAt: null,
      deletedAt: null,
    };
    const providerThread: OrchestrationV2ProviderThread = {
      id: providerThreadId,
      driver,
      providerInstanceId,
      providerSessionId: null,
      appThreadId: threadId,
      ownerNodeId: null,
      nativeThreadRef: { driver, nativeId: nativeThreadId, strength: "strong" },
      // Claude: resume at the transcript's newest entry (see claudeLeafUuid).
      // The adapter clears it after the first completed turn.
      nativeConversationHeadRef:
        claudeHead === null ? null : { driver, nativeId: claudeHead, strength: "weak" },
      status: "idle",
      firstRunOrdinal: null,
      lastRunOrdinal: null,
      handoffIds: [],
      forkedFrom: null,
      pendingBackgroundTasks: [],
      // ACP adapters scope item ids by instance for threads they create; match that.
      ...(target.driver === "grok"
        ? { contextUsage: null, nativeMetadata: { itemIdentityVersion: 2 as const } }
        : {}),
      createdAt,
      updatedAt,
    };

    // The importer reads only Claude and Codex; for Grok and Pi the provider
    // thread alone marks the session as T3's (ExternalSessions.refreshOwned).
    const importerSource =
      target.driver === "claudeAgent" || target.driver === "codex" ? target.driver : null;
    if (importerSource !== null) {
      yield* runtimes
        .upsert({
          threadId,
          providerName: driver,
          providerInstanceId,
          adapterKey: driver,
          runtimeMode: DEFAULT_RUNTIME_MODE,
          status: "stopped",
          lastSeenAt: history.updatedAt,
          resumeCursor:
            importerSource === "codex"
              ? { threadId: history.providerSessionId }
              : { threadId, resume: history.providerSessionId },
          runtimePayload: { cwd: target.cwd },
        })
        .pipe(Effect.mapError(failed));
    }
    yield* eventSink
      .write({
        events: [
          threadCreated(threadId, providerInstanceId, appThread),
          ...history.messages.flatMap((message, index) =>
            messageEvents({ threadId, index, message }),
          ),
          providerThreadUpdated(threadId, driver, providerInstanceId, providerThread),
        ],
      })
      .pipe(Effect.mapError(failed));
    // Everything up to the last complete line is in the history above; the
    // sync picks up whatever is appended after it.
    const syncStart: ContinueSyncStart = {
      threadId,
      driver: target.driver,
      sessionId: history.providerSessionId,
      transcriptPath: target.transcriptPath,
      offset: syncOffset,
    };
    if (importerSource === null) {
      return { threadId, projectId, syncStart } satisfies ContinueOutcome;
    }
    // Best-effort, as in the importer: it only lets onboarding skip this file later.
    yield* runtimes
      .recordImportedTranscript({
        threadId,
        source: {
          provider: importerSource,
          providerInstanceId,
          providerSessionId: history.providerSessionId,
          filePath: target.transcriptPath,
          size: Number(stats.size),
          mtimeMs: Option.match(stats.mtime, { onNone: () => null, onSome: (d) => d.getTime() }),
          device: stats.dev,
          inode: Option.getOrNull(stats.ino),
          birthtimeMs: Option.match(stats.birthtime, {
            onNone: () => null,
            onSome: (d) => d.getTime(),
          }),
        },
      })
      .pipe(Effect.ignore);
    return { threadId, projectId, syncStart } satisfies ContinueOutcome;
  });

  return { continueSession };
});
