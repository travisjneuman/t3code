/**
 * Live view of agent sessions running outside T3. Each agent's own store is watched while anyone
 * subscribes and is written only by Delete. Fork add-on; see docs/internals/external-sessions.md.
 */
import * as NodeOS from "node:os";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- synchronous path normalization in top-level isUnder helper.
import * as NodePath from "node:path";

import {
  type ExternalSessionArchiveInput,
  type ExternalSessionArchiveResult,
  type ExternalSessionArchivedResult,
  type ExternalSessionArchivedSession,
  type ExternalSessionDeleteInput,
  type ExternalSessionDeleteResult,
  type ExternalSessionHandBackResult,
  type ExternalSessionInsightsResult,
  type ExternalSessionOpenInOriginResult,
  type ExternalSessionReleaseResult,
  ExternalSessionBusyError,
  type ExternalSessionContinueInput,
  type ExternalSessionContinueResult,
  ExternalSessionError,
  ExternalSessionNotFoundError,
  ExternalSessionUnsupportedError,
  externalSessionUnsupportedReason,
  EXTERNAL_SESSION_EARLIER_MESSAGES,
  type ExternalSessionEvent,
  type ExternalSessionListOlderInput,
  type ExternalSessionListOlderResult,
  type ExternalSessionReadEarlierInput,
  type ExternalSessionReadEarlierResult,
  type ExternalSessionListResult,
  type ExternalSessionMessage,
  type ExternalSessionSummary,
} from "@t3tools/contracts/forkExports";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as RcRef from "effect/RcRef";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerConfig from "../config.ts";
import * as TurnItemPositionStore from "../orchestration-v2/TurnItemPositionStore.ts";
import * as ProviderSessionRuntime from "../persistence/ProviderSessionRuntime.ts";
import {
  parseRateTable,
  priceUsageWithCacheSavings,
  type RateTable,
} from "../usage/usagePricing.ts";
import { makeAntigravitySource } from "./antigravitySource.ts";
import * as ClaudeDesktopArchive from "./claudeDesktopArchive.ts";
import { claudeSubagentDir, isClaudeSubagentTranscript } from "./claudeSessionIndex.ts";
import * as HandBack from "./handBack.ts";
import * as OpenInOrigin from "./openInOrigin.ts";
import { makeClaudeSource } from "./claudeSource.ts";
import * as CodexNativeArchive from "./codexNativeArchive.ts";
import { makeCodexSource } from "./codexSource.ts";
import * as ContinueExternalSession from "./continueExternalSession.ts";
import { makeCopilotSource } from "./copilotSource.ts";
import * as ExternalSessionArchive from "./externalSessionArchive.ts";
import * as ExternalSessionSync from "./externalSessionSync.ts";
import {
  asRecord,
  type ExternalSessionInfo,
  type ExternalSessionModelUsage,
  type ExternalSessionSource,
  type ExternalSessionSourceInsights,
  isProcessAlive,
  listDirectory,
  readLines,
  readText,
  statMtimeMs,
} from "./ExternalSessionSource.ts";
import { makeGrokSource } from "./grokSource.ts";
import { makeOpenBotSource } from "./openbotSource.ts";
import { makeOpenCodeSource } from "./opencodeSource.ts";
import { makePiSource } from "./piSource.ts";
import { findSessionPaths } from "./sessionHistory.ts";
import { makeSessionOutputsReader, readsSessionOutputs } from "./sessionOutputs.ts";

const LIST_WINDOW_MS = 14 * 24 * 60 * 60 * 1000;
// The live list carries only this much; older sessions come a page at a time
// through `listOlder`, so each change re-sends a short list.
const LIVE_WINDOW_MS = 3 * 24 * 60 * 60 * 1000;
const MAX_LISTED = 60;
const RUNNING_MS = 60 * 1000;
const IDLE_MS = 60 * 60 * 1000;
// Batches a burst of writes (a streamed reply) into one re-read.
const FLUSH_DELAY = "600 millis";
const LIVENESS_INTERVAL = "15 seconds";
const HELD_OPEN_POLL_INTERVAL = "5 seconds";
const WATCH_RESTART_DELAY = "30 seconds";
// Fork add-on(serve-efficiency): back off missing optional provider folders to 5m instead of 30s.
const WATCH_MISSING_ROOT_DELAY = 300_000;
const OWNED_REFRESH_MS = 30 * 1000;
const SNAPSHOT_BYTES = 8 * 1024 * 1024;
const SNAPSHOT_MESSAGES = 200;
// Wire bounds per event, so a burst or a long transcript never sends one giant frame.
const SNAPSHOT_FRAME_BYTES = 4 * 1024 * 1024;
// Load more reads back from the end in growing windows; past this much it stops offering more.
const EARLIER_MAX_BYTES = 128 * 1024 * 1024;
const EARLIER_TEXT_START = 80;
const APPEND_FRAME_BYTES = 1024 * 1024;
const APPEND_FRAME_MESSAGES = 100;
const FOLLOW_BYTES = 8 * 1024 * 1024;
// A first read of a long transcript can take longer; its progress is kept for the next.
const INSIGHTS_TIMEOUT = "8 seconds";

export class ExternalSessions extends Context.Service<
  ExternalSessions,
  {
    /** The newest sessions; a full list on subscribe and after every change. */
    readonly subscribeList: Stream.Stream<ExternalSessionListResult>;
    /**
     * One page of the sessions after `before` in list order, past the live
     * list's cut. Read from the last published order; never streamed.
     */
    readonly listOlder: (
      before: ExternalSessionListOlderInput["before"],
    ) => Effect.Effect<ExternalSessionListOlderResult>;
    /** One page of a session's messages older than the oldest one its view shows. */
    readonly readEarlier: (
      input: ExternalSessionReadEarlierInput,
    ) => Effect.Effect<ExternalSessionReadEarlierResult>;
    /** One session: a snapshot of its newest messages, then appends as it grows. */
    readonly subscribeSession: (
      key: string,
    ) => Stream.Stream<ExternalSessionEvent, ExternalSessionError>;
    /**
     * Import an idle session as a T3 thread; returns the existing thread when
     * already done.
     */
    readonly continueSession: (
      input: ExternalSessionContinueInput,
    ) => Effect.Effect<
      ExternalSessionContinueResult,
      | ExternalSessionNotFoundError
      | ExternalSessionBusyError
      | ExternalSessionUnsupportedError
      | ExternalSessionError
    >;
    /**
     * Continued threads whose session the other app is working in right now:
     * the whole set on subscribe, then again only when it changes.
     */
    readonly subscribeRunningElsewhere: Stream.Stream<ReadonlyArray<ThreadId>>;
    /**
     * Native session ids and session paths that T3 threads own, re-read at
     * most every 30 seconds. Session search leaves these to T3's own search.
     */
    readonly ownedSessionIds: Effect.Effect<ReadonlySet<string>>;
    /**
     * Hide a session from the list until unarchived or until it runs again.
     * T3 only: the agent's own app keeps it. Refused while running.
     */
    readonly archiveSession: (
      input: ExternalSessionArchiveInput,
    ) => Effect.Effect<
      ExternalSessionArchiveResult,
      ExternalSessionNotFoundError | ExternalSessionError
    >;
    /**
     * Delete a session from the agent's own store, so its own app loses it
     * too. Refused while running, while a T3 thread continues it, and where
     * sessions share one store (Antigravity). Fork add-on.
     */
    readonly deleteSession: (
      input: ExternalSessionDeleteInput,
    ) => Effect.Effect<
      ExternalSessionDeleteResult,
      ExternalSessionNotFoundError | ExternalSessionError
    >;
    /** List the session again, restoring it in Codex when an older archive archived it there. */
    readonly unarchiveSession: (
      key: string,
    ) => Effect.Effect<ExternalSessionArchiveResult, ExternalSessionError>;
    /**
     * Archived sessions, newest first, including listable Claude sessions
     * archived in Claude desktop; the whole set on subscribe and after every change.
     */
    readonly subscribeArchived: Stream.Stream<ExternalSessionArchivedResult>;
    /**
     * Send one short message on the agent a continued thread came from, so
     * what other agents did lands in its own session (handBack.ts).
     */
    readonly handBack: (
      threadId: ThreadId,
    ) => Effect.Effect<ExternalSessionHandBackResult, ExternalSessionError>;
    /**
     * Archive a continued thread so its session is listed again; continuing
     * the session unarchives it (handBack.ts).
     */
    readonly release: (
      threadId: ThreadId,
    ) => Effect.Effect<ExternalSessionReleaseResult, ExternalSessionError>;
    /** Opens the app a session runs in on that session (openInOrigin.ts). */
    readonly openInOrigin: (
      key: string,
    ) => Effect.Effect<ExternalSessionOpenInOriginResult, ExternalSessionError>;
    /**
     * The session details card: the machine, changed files and the source's `readInsights`.
     * Reads only, each bounded by a timeout; it never starts or resumes a session.
     */
    readonly insights: (
      key: string,
    ) => Effect.Effect<ExternalSessionInsightsResult, ExternalSessionError>;
  }
>()("t3/external-sessions/ExternalSessions") {}

interface Entry {
  readonly source: ExternalSessionSource;
  readonly path: string;
  readonly info: ExternalSessionInfo;
}

interface Registry {
  readonly entries: Map<string, Entry>;
  readonly list: SubscriptionRef.SubscriptionRef<ExternalSessionListResult>;
  /** Sessions the list hides because Claude desktop archived them, newest first. */
  readonly archivedInClaude: SubscriptionRef.SubscriptionRef<
    ReadonlyArray<ExternalSessionArchivedSession>
  >;
  /** Session paths whose files changed, after each flush. */
  readonly changed: PubSub.PubSub<ReadonlySet<string>>;
  readonly summaryFor: (key: string) => ExternalSessionSummary | null;
  /** The page of listed sessions after the cursor, from the last publish's full order. */
  readonly listOlder: (
    beforeMs: number,
    beforeKey: string,
  ) => { readonly sessions: Array<ExternalSessionSummary>; readonly more: boolean };
  /** Republishes the list, e.g. after an archive change. */
  readonly publish: Effect.Effect<void>;
  /** Re-reads which sessions T3 owns and republishes the list. */
  readonly refreshOwned: Effect.Effect<void>;
  /** Drops a deleted session and republishes, before its store's watcher reports it. */
  readonly forget: (key: string) => Effect.Effect<void>;
  /**
   * The listed entry for `key`, or else one looked up on demand in the
   * history window (an older search result), which then stays registered.
   */
  readonly resolve: (key: string) => Effect.Effect<Entry | undefined>;
  /** Fork add-on(serve-efficiency): resume parked liveness/held-open polling when a UI client subscribes. */
  readonly wakePolling: Effect.Effect<void>;
  /** Fork add-on(serve-efficiency): track an actively viewed session for held-open stat polling. */
  readonly trackViewed: (key: string) => Effect.Effect<void, never, Scope.Scope>;
}

const sessionKey = (source: ExternalSessionSource, id: string) => `${source.driver}:${id}`;

const MINUTE_MS = 60 * 1000;

// Whole milliseconds as `updatedAt` carries them: floored to the minute while
// running so live writes don't churn the list every second, and exact otherwise.
const displayedUpdatedAtMs = (entry: Entry, now: number) => {
  const ms = Math.trunc(entry.info.updatedAtMs);
  return liveness(entry.info, now) === "running" ? Math.floor(ms / MINUTE_MS) * MINUTE_MS : ms;
};

/** List order: newest first, then by key so equal times keep a stable order for paging. */
const listOrder =
  (now: number) =>
  ([leftKey, left]: [string, Entry], [rightKey, right]: [string, Entry]) =>
    displayedUpdatedAtMs(right, now) - displayedUpdatedAtMs(left, now) ||
    (leftKey < rightKey ? -1 : leftKey > rightKey ? 1 : 0);

const wireBytes = (message: ExternalSessionMessage) => Buffer.byteLength(JSON.stringify(message));

/** The newest messages within both bounds, oldest first; `cut` when any were left out. */
const newestWithin = (
  messages: ReadonlyArray<ExternalSessionMessage>,
  maxMessages: number,
  maxBytes: number,
): { readonly messages: ReadonlyArray<ExternalSessionMessage>; readonly cut: boolean } => {
  let start = messages.length;
  let bytes = 0;
  while (start > 0 && messages.length - start < maxMessages) {
    const size = wireBytes(messages[start - 1]!);
    // One message always fits; clipMessage keeps each far below the bound.
    if (bytes + size > maxBytes && start < messages.length) break;
    bytes += size;
    start -= 1;
  }
  return { messages: start === 0 ? messages : messages.slice(start), cut: start > 0 };
};

/** Consecutive runs of messages, each within both bounds. */
const framesOf = (
  messages: ReadonlyArray<ExternalSessionMessage>,
): Array<ReadonlyArray<ExternalSessionMessage>> => {
  const frames: Array<ReadonlyArray<ExternalSessionMessage>> = [];
  let frame: Array<ExternalSessionMessage> = [];
  let bytes = 0;
  for (const message of messages) {
    const size = wireBytes(message);
    if (
      frame.length > 0 &&
      (frame.length >= APPEND_FRAME_MESSAGES || bytes + size > APPEND_FRAME_BYTES)
    ) {
      frames.push(frame);
      frame = [];
      bytes = 0;
    }
    frame.push(message);
    bytes += size;
  }
  if (frame.length > 0) frames.push(frame);
  return frames;
};

// oxlint-disable-next-line t3code/no-global-process-runtime -- a pure path comparison called outside Effect; the host's own path rules are the ones that apply
const WINDOWS_PATHS = process.platform === "win32";

const isUnder = (path: string, root: string) => {
  const comparedPath = WINDOWS_PATHS ? path.replaceAll("/", "\\").toLowerCase() : path;
  const comparedRoot = WINDOWS_PATHS ? root.replaceAll("/", "\\").toLowerCase() : root;
  return (
    comparedPath === comparedRoot ||
    comparedPath.startsWith(
      comparedRoot.endsWith(NodePath.sep) ? comparedRoot : `${comparedRoot}${NodePath.sep}`,
    )
  );
};

// Pi names a session by its file; the listing names it by the id inside.
const PI_SESSION_FILE = /_([0-9a-f-]{36})\.jsonl$/i;

// Every string in a resume cursor: provider session ids under whatever key the adapter uses.
const collectStrings = (value: unknown, into: Set<string>, depth = 0): void => {
  if (typeof value === "string") into.add(value);
  else if (depth < 4 && typeof value === "object" && value !== null) {
    for (const child of Object.values(value)) collectStrings(child, into, depth + 1);
  }
};

/**
 * While the provider's process runs, the session is running when its registry says busy or it
 * was just written, else idle. Otherwise it goes by file writes, and a turn whose end was never
 * written stops counting as running after a quiet hour.
 */
const liveness = (info: ExternalSessionInfo, now: number) => {
  const age = now - info.updatedAtMs;
  if (info.process !== undefined && isProcessAlive(info.process.pid)) {
    return info.busy || age < RUNNING_MS ? "running" : "idle";
  }
  // A busy flag from a process that has exited is stale.
  const busy = info.busy && info.process === undefined;
  return (busy && age < IDLE_MS) || age < RUNNING_MS
    ? "running"
    : age < IDLE_MS
      ? "idle"
      : "recent";
};

/** The tokens' cost at list rates, or null when no model's rate is known. */
const priceModelUsage = (
  table: RateTable,
  usage: ReadonlyArray<ExternalSessionModelUsage>,
): number | null => {
  let costUsd = 0;
  let priced = false;
  for (const { model, speed, totals } of usage) {
    const price = priceUsageWithCacheSavings(table, {
      model,
      totals,
      speed,
      reportedCostUsd: null,
    });
    if (price.costSource === "unpriced") continue;
    costUsd += price.costUsd;
    priced = true;
  }
  return priced ? costUsd : null;
};

const make = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const config = yield* ServerConfig.ServerConfig;
  const providerSessions = yield* ProviderSessionRuntime.ProviderSessionRuntimeRepository;
  const sql = yield* SqlClient.SqlClient;
  const continueExternalSession = yield* ContinueExternalSession.make;
  const archive = yield* ExternalSessionArchive.make;
  const codexNativeArchive = yield* CodexNativeArchive.make;
  const claudeDesktopArchive = yield* ClaudeDesktopArchive.make;
  const { handBack, release: releaseThread } = yield* HandBack.make;
  const origins = yield* OpenInOrigin.make(claudeDesktopArchive);
  const sources: ReadonlyArray<ExternalSessionSource> = [
    makeClaudeSource(claudeDesktopArchive),
    makeCodexSource(),
    makeGrokSource(),
    makePiSource(),
    makeAntigravitySource(),
    makeOpenCodeSource({ stateDir: config.stateDir }),
    makeCopilotSource(),
    makeOpenBotSource({ stateDir: config.stateDir }),
  ];
  // Runs for the server's lifetime, apart from the listing's watchers.
  const sync = yield* ExternalSessionSync.make((driver) => {
    const source = sources.find((candidate) => candidate.driver === driver);
    return source === undefined ? { push: () => [] } : source.createParser();
  });
  // Sessions T3 started itself (scratch threads, worktrees) already show as T3 threads.
  const excludedRoots = [
    config.baseDir,
    config.worktreesDir,
    NodePath.join(NodeOS.homedir(), ".t3"),
  ];
  const provide = Effect.provideService(FileSystem.FileSystem, fileSystem);
  const outputsReader = makeSessionOutputsReader();

  // The usage page's rate table as UsageService last saved it, re-read when it
  // changes. Null until the usage page has fetched rates once.
  const ratesPath = NodePath.join(config.stateDir, "usage-model-rates.json");
  let rates: { readonly mtimeMs: number; readonly table: RateTable } | null = null;
  const parseRatesDocument = (text: string | null): unknown => {
    try {
      return asRecord(JSON.parse(text ?? ""))?.document ?? null;
    } catch {
      return null;
    }
  };
  const serializeJson = (value: unknown): string => JSON.stringify(value);
  const readRates = Effect.gen(function* () {
    const mtimeMs = yield* statMtimeMs(ratesPath);
    if (mtimeMs === null) return null;
    if (rates?.mtimeMs === mtimeMs) return rates.table;
    const text = yield* readText(ratesPath);
    const table = parseRateTable(parseRatesDocument(text));
    rates = { mtimeMs, table };
    return table;
  });

  // Sessions T3 threads own: runtime rows for imported Claude and Codex sessions, provider
  // threads for the rest. Kept for the server's lifetime, so search shares it. An archived
  // continued thread owns nothing, so its session is listed again (handBack.ts).
  let owned: ReadonlySet<string> = new Set();
  let ownedAt = 0;
  const readReleasedThreadIds = sql<{ readonly thread_id: string }>`
    SELECT thread_id FROM orchestration_v2_projection_threads
    WHERE thread_id LIKE 'import:%' AND archived_at IS NOT NULL
  `.pipe(
    Effect.map((rows): ReadonlySet<string> => new Set(rows.map((row) => row.thread_id))),
    Effect.orElseSucceed((): ReadonlySet<string> => new Set()),
  );
  const readRuntimeOwned = (released: ReadonlySet<string>) =>
    providerSessions.list().pipe(
      Effect.map((rows) => {
        const ids = new Set<string>();
        for (const row of rows) {
          if (!released.has(row.threadId)) collectStrings(row.resumeCursor, ids);
        }
        return ids;
      }),
      Effect.orElseSucceed(() => new Set<string>()),
    );
  const readProviderThreadOwned = sql<{ readonly native_id: string | null }>`
    SELECT
      CASE
        WHEN json_valid(p.payload_json) THEN json_extract(p.payload_json, '$.nativeThreadRef.nativeId')
      END AS native_id
    FROM orchestration_v2_projection_provider_threads p
    LEFT JOIN orchestration_v2_projection_threads t ON t.thread_id = p.thread_id
    WHERE (
      CASE
        WHEN json_valid(p.payload_json) THEN json_extract(p.payload_json, '$.nativeThreadRef.nativeId')
      END
    ) IS NOT NULL
      AND t.deleted_at IS NULL
      AND NOT (p.thread_id LIKE 'import:%' AND t.archived_at IS NOT NULL)
  `.pipe(
    Effect.map((rows) => {
      const ids = new Set<string>();
      for (const row of rows) {
        if (typeof row.native_id !== "string") continue;
        ids.add(row.native_id);
        const piId = PI_SESSION_FILE.exec(row.native_id)?.[1];
        if (piId !== undefined) ids.add(piId);
      }
      return ids;
    }),
    Effect.orElseSucceed(() => new Set<string>()),
  );
  const refreshOwnedIds = readReleasedThreadIds.pipe(
    Effect.flatMap((released) =>
      Effect.all([readRuntimeOwned(released), readProviderThreadOwned, Clock.currentTimeMillis], {
        concurrency: "unbounded",
      }),
    ),
    Effect.map(([fromRuntime, fromProviderThreads, now]): ReadonlySet<string> => {
      owned = new Set([...fromRuntime, ...fromProviderThreads]);
      ownedAt = now;
      return owned;
    }),
  );
  const ownedSessionIds: ExternalSessions["Service"]["ownedSessionIds"] = Effect.flatMap(
    Clock.currentTimeMillis,
    (now) => (now - ownedAt <= OWNED_REFRESH_MS ? Effect.succeed(owned) : refreshOwnedIds),
  );

  // Fork add-on(serve-efficiency): track active UI subscribers so idle polling parks cleanly.
  let subscriberCount = 0;
  const trackSubscriber = (registry: Registry) =>
    Effect.acquireRelease(
      Effect.sync(() => {
        subscriberCount += 1;
      }).pipe(Effect.andThen(registry.wakePolling)),
      () =>
        Effect.sync(() => {
          subscriberCount = Math.max(0, subscriberCount - 1);
        }),
    );

  const acquireRegistry = Effect.gen(function* () {
    const entries = new Map<string, Entry>();
    const keysByPath = new Map<string, ReadonlyArray<string>>();
    const hiddenPaths = new Set<string>();
    const list = yield* SubscriptionRef.make<ExternalSessionListResult>({ sessions: [] });
    const archivedInClaude = yield* SubscriptionRef.make<
      ReadonlyArray<ExternalSessionArchivedSession>
    >([]);
    const changed = yield* PubSub.unbounded<ReadonlySet<string>>();

    const toSummary = (key: string, entry: Entry, now: number): ExternalSessionSummary => ({
      key,
      driver: entry.source.driver,
      origin: entry.info.origin,
      title: entry.info.title,
      cwd: entry.info.cwd,
      model: entry.info.model,
      updatedAt: DateTime.formatIso(DateTime.makeUnsafe(displayedUpdatedAtMs(entry, now))),
      liveness: liveness(entry.info, now),
      ...(entry.info.parentId !== undefined &&
      entry.info.parentId !== null &&
      entry.info.parentId.length > 0
        ? { parentSessionKey: sessionKey(entry.source, entry.info.parentId) }
        : {}),
    });

    const isListed = (entry: Entry, now: number) =>
      (entry.source.listsUntilArchived === true || now - entry.info.updatedAtMs < LIST_WINDOW_MS) &&
      // An empty launch shows while it is open or fresh, then drops out.
      !(entry.info.empty === true && liveness(entry.info, now) === "recent") &&
      !owned.has(entry.info.id) &&
      !owned.has(entry.path) &&
      !(entry.info.cwd !== null && excludedRoots.some((root) => isUnder(entry.info.cwd!, root)));

    // Keys whose ownership was read after they first appeared. A session T3
    // just started (a delegated subagent) would otherwise list until the
    // cached ownership expires; its provider thread exists by the time the
    // native file does, so one fresh read hides it.
    const ownershipChecked = new Set<string>();
    // Every listed session in list order as of the last publish; older pages read it.
    let ordered: ReadonlyArray<[string, Entry]> = [];
    let orderedNow = 0;

    const publish = Effect.gen(function* () {
      yield* ownedSessionIds;
      const checkNow = yield* Clock.currentTimeMillis;
      if (
        [...entries].some(([key, entry]) => !ownershipChecked.has(key) && isListed(entry, checkNow))
      ) {
        yield* refreshOwnedIds;
      }
      for (const key of entries.keys()) ownershipChecked.add(key);
      const inClaude = yield* claudeDesktopArchive.archivedIds;
      const claudeDesktopHas = yield* claudeDesktopArchive.hasRecord;
      const now = yield* Clock.currentTimeMillis;
      // Tagged as Claude desktop's but unknown to it: deleted there, or a
      // background run that inherited its tag. Claude desktop doesn't list it.
      const unknownToClaudeDesktop = (entry: Entry) =>
        entry.source.driver === "claudeAgent" &&
        entry.info.origin === "Desktop" &&
        claudeDesktopHas !== null &&
        !claudeDesktopHas(entry.info.id);
      const listable = [...entries].filter(
        ([, entry]) => isListed(entry, now) && !unknownToClaudeDesktop(entry),
      );
      // Claude desktop's archive hides a Claude session just as T3's does.
      const claudeArchivedAt = (entry: Entry) =>
        entry.source.driver === "claudeAgent" ? inClaude.get(entry.info.id) : undefined;
      // A session archived in T3 that runs again after that comes back to the list.
      for (const [key, entry] of listable) {
        const archived = archive.get(key);
        if (
          archived !== undefined &&
          toSummary(key, entry, now).liveness === "running" &&
          entry.info.updatedAtMs > Date.parse(archived.archivedAt)
        ) {
          yield* archive.remove(key).pipe(Effect.ignore);
        }
      }
      ordered = listable
        .filter(
          ([key, entry]) => archive.get(key) === undefined && claudeArchivedAt(entry) === undefined,
        )
        .sort(listOrder(now));
      orderedNow = now;
      // A prefix of `ordered`, so `listOlder` pages on from its last row.
      const live = ordered.findIndex(([, entry]) => now - entry.info.updatedAtMs >= LIVE_WINDOW_MS);
      const sessions = ordered
        .slice(0, Math.min(MAX_LISTED, live === -1 ? ordered.length : live))
        .map(([key, entry]) => toSummary(key, entry, now));
      const total = ordered.length;
      const current = yield* SubscriptionRef.get(list);
      if (current.total !== total || serializeJson(current.sessions) !== serializeJson(sessions)) {
        yield* SubscriptionRef.set(list, { sessions, total });
      }
      const mirrored = listable
        .flatMap(([key, entry]): Array<ExternalSessionArchivedSession> => {
          const archivedAtMs = claudeArchivedAt(entry);
          if (archivedAtMs === undefined) return [];
          return [
            {
              key,
              driver: entry.source.driver,
              title: entry.info.title,
              cwd: entry.info.cwd,
              archivedAt: DateTime.formatIso(DateTime.makeUnsafe(archivedAtMs)),
              nativeArchived: false,
              archivedIn: "claudeDesktop",
            },
          ];
        })
        .sort((left, right) => right.archivedAt.localeCompare(left.archivedAt));
      const currentMirrored = yield* SubscriptionRef.get(archivedInClaude);
      if (serializeJson(currentMirrored) !== serializeJson(mirrored)) {
        yield* SubscriptionRef.set(archivedInClaude, mirrored);
      }
    });

    // Hot per-session loop: keep outer batch span only to avoid flooding server.trace.ndjson.
    const summarizePath = Effect.fnUntraced(function* (
      source: ExternalSessionSource,
      path: string,
    ) {
      if (hiddenPaths.has(path)) return;
      const result = yield* provide(source.summarize(path));
      for (const key of keysByPath.get(path) ?? []) entries.delete(key);
      if (result === "hidden") {
        hiddenPaths.add(path);
        keysByPath.delete(path);
        return;
      }
      const keys = result.map((info) => {
        const key = sessionKey(source, info.id);
        entries.set(key, { source, path, info });
        return key;
      });
      keysByPath.set(path, keys);
    });

    // Initial discovery, before the first subscriber sees the list.
    yield* refreshOwnedIds;
    const discover = (source: ExternalSessionSource) =>
      Clock.currentTimeMillis.pipe(
        Effect.flatMap((now) =>
          provide(source.discover(source.listsUntilArchived ? 0 : now - LIST_WINDOW_MS)),
        ),
      );
    yield* Effect.forEach(
      sources,
      (source) =>
        discover(source).pipe(
          Effect.flatMap((paths) =>
            Effect.forEach(paths, (path) => summarizePath(source, path), { discard: true }),
          ),
        ),
      { concurrency: "unbounded", discard: true },
    );
    yield* publish;

    // File events collect here; one flush re-reads each touched session once.
    const pending = new Map<string, ExternalSessionSource>();
    const wake = yield* Queue.sliding<void>(1);
    // Fork add-on(serve-efficiency): park periodic polling when 0 sessions are running and 0 UI clients subscribe.
    const livenessWake = yield* Queue.sliding<void>(1);
    const heldOpenWake = yield* Queue.sliding<void>(1);
    const wakePolling = Queue.offer(livenessWake, undefined).pipe(
      Effect.andThen(Queue.offer(heldOpenWake, undefined)),
      Effect.asVoid,
    );
    const viewedKeys = new Map<string, number>();
    const trackViewed = (key: string) =>
      Effect.acquireRelease(
        Effect.sync(() => {
          viewedKeys.set(key, (viewedKeys.get(key) ?? 0) + 1);
        }).pipe(Effect.andThen(wakePolling)),
        () =>
          Effect.sync(() => {
            const remaining = (viewedKeys.get(key) ?? 1) - 1;
            if (remaining <= 0) viewedKeys.delete(key);
            else viewedKeys.set(key, remaining);
          }),
      );
    const hasRunningSession = (now: number) => {
      for (const entry of entries.values()) {
        if (liveness(entry.info, now) === "running") return true;
      }
      return false;
    };
    const shouldPollNow = (now: number) => subscriberCount > 0 || hasRunningSession(now);
    const shouldPollHeldOpen = (now: number) => viewedKeys.size > 0 || hasRunningSession(now);
    // Long-lived root watcher loop; untraced to avoid perpetual open spans on idle watchers.
    const watchRoot = Effect.fnUntraced(
      function* (source: ExternalSessionSource, root: ExternalSessionSource["roots"][number]) {
        // Skip watch/rediscovery churn on missing optional store roots until they appear.
        const existedBefore = yield* fileSystem
          .exists(root.path)
          .pipe(Effect.orElseSucceed(() => false));
        if (existedBefore) {
          yield* fileSystem.watch(root.path, { recursive: root.recursive }).pipe(
            Stream.mapEffect((event) =>
              provide(source.sessionPathsFor(NodePath.resolve(root.path, event.path))),
            ),
            Stream.runForEach((paths) =>
              Effect.gen(function* () {
                if (paths.length === 0) return;
                for (const path of paths) pending.set(path, source);
                yield* Queue.offer(wake, undefined);
                yield* wakePolling; // Fork add-on(serve-efficiency)
              }),
            ),
            // A missing store just means that agent is not installed here.
            Effect.ignore,
          );
        }
        // A watcher can also stop when the OS drops it. Start it again after a
        // pause (5m backoff for missing roots), then re-read if it existed or appeared.
        yield* Effect.sleep(existedBefore ? WATCH_RESTART_DELAY : WATCH_MISSING_ROOT_DELAY);
        const existsAfter = yield* fileSystem
          .exists(root.path)
          .pipe(Effect.orElseSucceed(() => false));
        if (!existedBefore && !existsAfter) return;
        const paths = yield* discover(source);
        for (const path of paths) pending.set(path, source);
        if (paths.length > 0) {
          yield* Queue.offer(wake, undefined);
          yield* wakePolling; // Fork add-on(serve-efficiency)
        }
      },
      (effect) => Effect.forever(effect),
    );
    yield* Effect.forEach(
      sources.flatMap((source) => source.roots.map((root) => watchRoot(source, root))),
      (watch) => Effect.forkScoped(watch),
      { discard: true },
    );

    const flush = Effect.gen(function* () {
      yield* Queue.take(wake);
      yield* Effect.sleep(FLUSH_DELAY);
      const batch = [...pending];
      pending.clear();
      yield* Effect.forEach(batch, ([path, source]) => summarizePath(source, path), {
        discard: true,
      });
      yield* publish;
      yield* wakePolling; // Fork add-on(serve-efficiency)
      yield* PubSub.publish(changed, new Set(batch.map(([path]) => path)));
    });
    yield* Effect.forkScoped(Effect.forever(flush));
    // Liveness is time-based: "running" decays to "idle" without any file event.
    // Fork add-on(serve-efficiency): park when no sessions are running and no UI clients subscribe.
    const livenessLoop = Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;
      if (!shouldPollNow(now)) {
        yield* Queue.take(livenessWake);
        const wokeNow = yield* Clock.currentTimeMillis;
        if (shouldPollNow(wokeNow)) yield* publish;
        return;
      }
      yield* Effect.sleep(LIVENESS_INTERVAL);
      const afterSleep = yield* Clock.currentTimeMillis;
      if (!shouldPollNow(afterSleep)) return;
      yield* publish;
    });
    yield* Effect.forkScoped(Effect.forever(livenessLoop));

    // Fork add-on: writes to files a provider holds open raise no event on macOS
    // until the file closes, so poll mtimes of active or viewed sessions only.
    const heldOpenMtimes = new Map<string, number>();
    const pollHeldOpen = Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;
      const watched = new Map<string, ExternalSessionSource>();
      for (const [key, entry] of entries) {
        if (
          entry.source.writesHeldOpen &&
          (viewedKeys.has(key) || liveness(entry.info, now) === "running") &&
          entry.source.transcriptPath(entry.path) !== null
        ) {
          watched.set(entry.path, entry.source);
        }
      }
      for (const path of heldOpenMtimes.keys()) {
        if (!watched.has(path)) heldOpenMtimes.delete(path);
      }
      let touched = false;
      for (const [path, source] of watched) {
        const mtimeMs = yield* provide(statMtimeMs(path));
        if (mtimeMs === null) continue;
        const previous = heldOpenMtimes.get(path);
        heldOpenMtimes.set(path, mtimeMs);
        if (previous === undefined || previous === mtimeMs) continue;
        pending.set(path, source);
        touched = true;
      }
      if (touched) yield* Queue.offer(wake, undefined);
    });
    if (sources.some((source) => source.writesHeldOpen)) {
      // Fork add-on(serve-efficiency): park held-open polling when no sessions are active or viewed.
      const heldOpenLoop = Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;
        if (!shouldPollHeldOpen(now)) {
          heldOpenMtimes.clear();
          yield* Queue.take(heldOpenWake);
          const wokeNow = yield* Clock.currentTimeMillis;
          if (shouldPollHeldOpen(wokeNow)) yield* pollHeldOpen;
          return;
        }
        yield* Effect.sleep(HELD_OPEN_POLL_INTERVAL);
        const afterSleep = yield* Clock.currentTimeMillis;
        if (!shouldPollHeldOpen(afterSleep)) return;
        yield* pollHeldOpen;
      });
      yield* Effect.forkScoped(Effect.forever(heldOpenLoop));
    }

    const registry: Registry = {
      entries,
      list,
      archivedInClaude,
      changed,
      publish,
      wakePolling, // Fork add-on(serve-efficiency)
      trackViewed, // Fork add-on(serve-efficiency)
      summaryFor: (key) => {
        const entry = entries.get(key);
        // Details ride only on the session stream; the list stays lean.
        return entry === undefined
          ? null
          : {
              ...toSummary(key, entry, DateTime.toEpochMillis(DateTime.nowUnsafe())),
              details: entry.info.details,
            };
      },
      listOlder: (beforeMs, beforeKey) => {
        const cursorNow = orderedNow || DateTime.toEpochMillis(DateTime.nowUnsafe());
        const start = ordered.findIndex(([key, entry]) => {
          const ms = displayedUpdatedAtMs(entry, cursorNow);
          return ms < beforeMs || (ms === beforeMs && key > beforeKey);
        });
        if (start === -1) return { sessions: [], more: false };
        return {
          sessions: ordered
            .slice(start, start + MAX_LISTED)
            .map(([key, entry]) => toSummary(key, entry, cursorNow)),
          more: start + MAX_LISTED < ordered.length,
        };
      },
      refreshOwned: Effect.andThen(refreshOwnedIds, publish),
      forget: (key) =>
        Effect.suspend(() => {
          const entry = entries.get(key);
          if (entry !== undefined) {
            entries.delete(key);
            const rest = (keysByPath.get(entry.path) ?? []).filter((other) => other !== key);
            if (rest.length > 0) keysByPath.set(entry.path, rest);
            else keysByPath.delete(entry.path);
          }
          return publish;
        }),
      resolve: Effect.fn("ExternalSessions.resolve")(function* (key: string) {
        const listed = entries.get(key);
        if (listed !== undefined) return listed;
        const separator = key.indexOf(":");
        const driver = key.slice(0, separator);
        const source = sources.find((candidate) => candidate.driver === driver);
        if (separator <= 0 || source === undefined) return undefined;
        // Summarizing registers the entry, and the store's watcher (already
        // running) keeps it current; the list still shows only its window.
        for (const path of yield* provide(findSessionPaths(source, key.slice(separator + 1)))) {
          yield* summarizePath(source, path);
          const found = entries.get(key);
          if (found !== undefined) {
            yield* wakePolling; // Fork add-on(serve-efficiency)
            return found;
          }
        }
        return undefined;
      }),
    };
    return registry;
  });

  const registryRef = yield* RcRef.make({
    acquire: acquireRegistry,
    // Keep the watchers through a quick reconnect or route change.
    idleTimeToLive: "30 seconds",
  });

  const subscribeList: ExternalSessions["Service"]["subscribeList"] = Stream.unwrap(
    Effect.gen(function* () {
      const registry = yield* RcRef.get(registryRef);
      yield* trackSubscriber(registry); // Fork add-on(serve-efficiency)
      return SubscriptionRef.changes(registry.list);
    }),
  );

  const listOlder: ExternalSessions["Service"]["listOlder"] = (before) =>
    Effect.scoped(
      Effect.map(RcRef.get(registryRef), (registry) => {
        const beforeMs = Date.parse(before.updatedAt);
        return Number.isNaN(beforeMs)
          ? { sessions: [], more: false }
          : registry.listOlder(beforeMs, before.key);
      }),
    );

  const NO_EARLIER: ExternalSessionReadEarlierResult = { messages: [], more: false };

  const readEarlier: ExternalSessions["Service"]["readEarlier"] = Effect.fn(
    "ExternalSessions.readEarlier",
  )(function* (input: ExternalSessionReadEarlierInput) {
    const registry = yield* RcRef.get(registryRef);
    const entry = yield* registry.resolve(input.key);
    const transcript = entry === undefined ? null : entry.source.transcriptPath(entry.path);
    if (entry === undefined || transcript === null) return NO_EARLIER;
    const { before } = input;
    const textStart = before.textStart.slice(0, EARLIER_TEXT_START);
    let maxBytes = SNAPSHOT_BYTES;
    while (true) {
      const slice = yield* provide(readLines(transcript, { fromEnd: true, maxBytes }));
      if (slice === null) return NO_EARLIER;
      const parser = entry.source.createParser();
      const parsed = new Map<string, ExternalSessionMessage>();
      for (const line of slice.lines) {
        for (const message of parser.push(line)) parsed.set(message.id, message);
      }
      const messages = [...parsed.values()];
      // Stores that number messages from where a read starts give the same message another id
      // in a longer read, so fall back to what the message itself says.
      const byId = messages.findLastIndex((message) => message.id === before.id);
      const index =
        byId !== -1
          ? byId
          : messages.findLastIndex(
              (message) =>
                message.createdAt === before.createdAt &&
                message.role === before.role &&
                message.text.startsWith(textStart),
            );
      const wholeFile = slice.start === 0;
      const atLimit = maxBytes >= EARLIER_MAX_BYTES;
      if (wholeFile || atLimit || index >= EXTERNAL_SESSION_EARLIER_MESSAGES) {
        if (index <= 0) return NO_EARLIER;
        const page = newestWithin(
          messages.slice(0, index),
          EXTERNAL_SESSION_EARLIER_MESSAGES,
          SNAPSHOT_FRAME_BYTES,
        );
        return {
          messages: page.messages,
          more: page.cut || (!wholeFile && !atLimit),
        };
      }
      maxBytes = Math.min(maxBytes * 4, EARLIER_MAX_BYTES);
    }
  }, Effect.scoped);

  const subscribeSession: ExternalSessions["Service"]["subscribeSession"] = (key) =>
    Stream.unwrap(
      Effect.gen(function* () {
        const registry = yield* RcRef.get(registryRef);
        yield* trackSubscriber(registry); // Fork add-on(serve-efficiency)
        const entry = yield* registry.resolve(key);
        const summary = registry.summaryFor(key);
        if (entry === undefined || summary === null) {
          return yield* new ExternalSessionError({
            message: "That session is no longer available.",
          });
        }
        yield* registry.trackViewed(key); // Fork add-on(serve-efficiency)
        // Subscribe before the snapshot read so no append is missed in between.
        const changes = yield* PubSub.subscribe(registry.changed);
        const transcript = entry.source.transcriptPath(entry.path);
        const parser = entry.source.createParser();

        const snapshotSlice =
          transcript === null
            ? null
            : yield* provide(readLines(transcript, { fromEnd: true, maxBytes: SNAPSHOT_BYTES }));
        const messages = new Map<string, ExternalSessionMessage>();
        for (const line of snapshotSlice?.lines ?? []) {
          for (const message of parser.push(line)) messages.set(message.id, message);
        }
        const newest = newestWithin(
          [...messages.values()],
          SNAPSHOT_MESSAGES,
          SNAPSHOT_FRAME_BYTES,
        );
        const snapshot: ExternalSessionEvent = {
          _tag: "snapshot",
          summary,
          messages: newest.messages,
          truncated: (snapshotSlice?.start ?? 0) > 0 || newest.cut,
        };

        let offset = snapshotSlice?.end ?? 0;
        let lastSummary = serializeJson(summary);
        let latestSummary = summary;
        const readAppended = Effect.gen(function* () {
          const out: Array<ExternalSessionEvent> = [];
          if (transcript !== null) {
            // By id, as the client upserts: a message that grew within the
            // burst keeps its first position and carries its latest text.
            const appended = new Map<string, ExternalSessionMessage>();
            // More new messages than a snapshot holds: the oldest are dropped
            // here, and the client gets a fresh truncated snapshot instead.
            let overflowed = false;
            const add = (line: string) => {
              for (const message of parser.push(line)) {
                appended.set(message.id, message);
                if (appended.size > SNAPSHOT_MESSAGES) {
                  appended.delete(appended.keys().next().value!);
                  overflowed = true;
                }
              }
            };
            // Loop so a large burst is read in bounded chunks.
            for (;;) {
              const slice = yield* provide(
                readLines(transcript, { from: offset, maxBytes: FOLLOW_BYTES }),
              );
              if (slice === null) break;
              // The file was replaced or truncated; continue from its new end.
              if (slice.size < offset) {
                offset = slice.size;
                break;
              }
              if (slice.end === offset) {
                // Either a line is still being written, or one line outgrows a
                // whole chunk (a huge tool result); skip that one to the tail.
                if (slice.size - offset < FOLLOW_BYTES) break;
                const tail = yield* provide(
                  readLines(transcript, { fromEnd: true, maxBytes: FOLLOW_BYTES }),
                );
                if (tail === null) break;
                for (const line of tail.lines) add(line);
                offset = tail.end;
                break;
              }
              for (const line of slice.lines) add(line);
              offset = slice.end;
              if (offset >= slice.size) break;
            }
            if (overflowed) {
              latestSummary = registry.summaryFor(key) ?? latestSummary;
              lastSummary = serializeJson(latestSummary);
              const newer = newestWithin(
                [...appended.values()],
                SNAPSHOT_MESSAGES,
                SNAPSHOT_FRAME_BYTES,
              );
              out.push({
                _tag: "snapshot",
                summary: latestSummary,
                messages: newer.messages,
                truncated: true,
              });
            } else {
              for (const messages of framesOf([...appended.values()])) {
                out.push({ _tag: "append", messages });
              }
            }
          }
          const next = registry.summaryFor(key);
          if (next !== null && serializeJson(next) !== lastSummary) {
            latestSummary = next;
            lastSummary = serializeJson(next);
            out.push({ _tag: "summary", summary: next });
          }
          return out;
        });

        const fileChanges = Stream.fromSubscription(changes).pipe(
          Stream.filter((paths) => paths.has(entry.path)),
        );
        // Liveness decays without file events; the list ticks it.
        const listChanges = SubscriptionRef.changes(registry.list);
        return Stream.make(snapshot).pipe(
          Stream.concat(
            Stream.merge(fileChanges, listChanges).pipe(
              Stream.mapEffect(() => readAppended),
              Stream.flattenIterable,
            ),
          ),
        );
      }),
    );

  const continueSession: ExternalSessions["Service"]["continueSession"] = ({ key }) =>
    Effect.scoped(
      Effect.gen(function* () {
        const registry = yield* RcRef.get(registryRef);
        const entry = yield* registry.resolve(key);
        const summary = registry.summaryFor(key);
        if (entry === undefined || summary === null) {
          return yield* new ExternalSessionNotFoundError({ key });
        }
        if (summary.liveness === "running") {
          return yield* new ExternalSessionBusyError({ key });
        }
        const reason = externalSessionUnsupportedReason(summary);
        const transcriptPath = entry.source.transcriptPath(entry.path);
        const driver = summary.driver;
        if (
          reason !== null ||
          summary.cwd === null ||
          transcriptPath === null ||
          !ContinueExternalSession.isContinueDriver(driver)
        ) {
          return yield* new ExternalSessionUnsupportedError({ key, reason: reason ?? "provider" });
        }
        const target: ContinueExternalSession.ContinueTarget = {
          key,
          driver,
          sessionId: entry.info.id,
          title: entry.info.title,
          cwd: summary.cwd,
          model: entry.info.model,
          effort: entry.info.details.effort ?? null,
          transcriptPath,
          updatedAtMs: entry.info.updatedAtMs,
          createParser: entry.source.createParser,
        };
        const { syncStart, ...result } = yield* continueExternalSession.continueSession(target);
        // The session now belongs to a T3 thread; drop it from the list right away.
        yield* registry.refreshOwned;
        // From here on, what the other app appends shows up in the thread.
        if (syncStart !== null) yield* sync.register(syncStart);
        return result;
      }),
    );

  const archiveSession: ExternalSessions["Service"]["archiveSession"] = ({ key }) =>
    Effect.scoped(
      Effect.gen(function* () {
        if (archive.get(key) !== undefined) return { warning: null };
        const registry = yield* RcRef.get(registryRef);
        const entry = yield* registry.resolve(key);
        const summary = registry.summaryFor(key);
        if (entry === undefined || summary === null) {
          return yield* new ExternalSessionNotFoundError({ key });
        }
        // It would come straight back on its next write.
        if (summary.liveness === "running") {
          return yield* new ExternalSessionError({
            message: "This session is still running. Stop it in the other app, then archive it.",
          });
        }
        yield* archive.put({
          key,
          driver: summary.driver,
          title: summary.title,
          cwd: summary.cwd,
          archivedAt: DateTime.formatIso(yield* DateTime.now),
          nativeArchived: false,
        });
        yield* registry.publish;
        return { warning: null };
      }),
    );

  const deleteSession: ExternalSessions["Service"]["deleteSession"] = ({ key }) =>
    Effect.scoped(
      Effect.gen(function* () {
        const registry = yield* RcRef.get(registryRef);
        const entry = yield* registry.resolve(key);
        const summary = registry.summaryFor(key);
        if (entry === undefined || summary === null) {
          return yield* new ExternalSessionNotFoundError({ key });
        }
        if (summary.liveness === "running") {
          return yield* new ExternalSessionError({
            message: "This session is still running. Stop it in the other app, then delete it.",
          });
        }
        if ((yield* ownedSessionIds).has(entry.info.id)) {
          return yield* new ExternalSessionError({
            message: "A T3 thread continues this session. Delete that thread instead.",
          });
        }
        const { source } = entry;
        if (source.driver === "codex") {
          const refused = yield* codexNativeArchive.run("thread/delete", entry.info.id);
          if (refused !== null) {
            return yield* new ExternalSessionError({
              message: `Codex could not delete this session: ${refused}`,
            });
          }
        } else if (source.sessionFiles !== undefined) {
          const roots = source.roots.map((root) => root.path);
          for (const target of source.sessionFiles(entry.path)) {
            // Never a store root itself, and never anything outside one.
            if (!roots.some((root) => target !== root && isUnder(target, root))) continue;
            yield* fileSystem
              .remove(target, { recursive: true, force: true })
              .pipe(
                Effect.mapError(
                  (cause) =>
                    new ExternalSessionError({ message: "Could not delete the session.", cause }),
                ),
              );
          }
          // Otherwise Claude desktop would still list it, with nothing to open.
          if (source.driver === "claudeAgent") {
            for (const record of yield* claudeDesktopArchive.recordPaths(entry.info.id)) {
              yield* fileSystem.remove(record, { force: true }).pipe(
                Effect.mapError(
                  (cause) =>
                    new ExternalSessionError({
                      message: "Deleted the session, but Claude desktop still lists it.",
                      cause,
                    }),
                ),
              );
            }
          }
        } else {
          return yield* new ExternalSessionError({
            message:
              "This agent keeps all its sessions in one database, so T3 can't delete one. Delete it in the agent's own app.",
          });
        }
        yield* archive.remove(key);
        yield* registry.forget(key);
        return {};
      }),
    );

  const unarchiveSession: ExternalSessions["Service"]["unarchiveSession"] = (key) =>
    Effect.scoped(
      Effect.gen(function* () {
        const archived = archive.get(key);
        if (archived === undefined) return { warning: null };
        // Codex first, so the rollout is back where the list reads it.
        const warning = archived.nativeArchived
          ? yield* codexNativeArchive.run("thread/unarchive", key.slice(key.indexOf(":") + 1))
          : null;
        yield* archive.remove(key);
        const registry = yield* RcRef.get(registryRef);
        yield* registry.publish;
        return { warning };
      }),
    );

  // Holds the registry, which knows the titles of sessions Claude desktop archived.
  const subscribeArchived: ExternalSessions["Service"]["subscribeArchived"] = Stream.unwrap(
    Effect.gen(function* () {
      const registry = yield* RcRef.get(registryRef);
      yield* trackSubscriber(registry); // Fork add-on(serve-efficiency)
      return Stream.zipLatestWith(
        SubscriptionRef.changes(archive.sessions),
        SubscriptionRef.changes(registry.archivedInClaude),
        (inT3, inClaude) => ({ sessions: mergeArchived(inT3, inClaude) }),
      );
    }),
  );

  // The session is listed again right away, not on the next ownership re-read.
  const release: ExternalSessions["Service"]["release"] = (threadId) =>
    Effect.scoped(
      Effect.gen(function* () {
        const result = yield* releaseThread(threadId);
        const registry = yield* RcRef.get(registryRef);
        yield* registry.refreshOwned;
        return result;
      }),
    );

  const openInOrigin: ExternalSessions["Service"]["openInOrigin"] = (key) =>
    Effect.scoped(
      Effect.gen(function* () {
        const registry = yield* RcRef.get(registryRef);
        const entry = yield* registry.resolve(key);
        const summary = registry.summaryFor(key);
        if (entry === undefined || summary === null) {
          return yield* new ExternalSessionError({ message: "This session is no longer listed." });
        }
        return yield* origins.openInOrigin({
          driver: summary.driver,
          origin: summary.origin,
          sessionId: entry.info.id,
        });
      }),
    );

  const insights: ExternalSessions["Service"]["insights"] = (key) =>
    Effect.scoped(
      Effect.gen(function* () {
        const registry = yield* RcRef.get(registryRef);
        const entry = yield* registry.resolve(key);
        const summary = registry.summaryFor(key);
        if (entry === undefined || summary === null) {
          return yield* new ExternalSessionError({ message: "This session is no longer listed." });
        }
        const host = NodeOS.hostname();
        const { driver } = summary;
        const transcript = entry.source.transcriptPath(entry.path);
        const outputPaths: Array<string> = [];
        if (transcript !== null && readsSessionOutputs(driver)) {
          outputPaths.push(transcript);
          if (driver === "claudeAgent") {
            const subagents = claudeSubagentDir(transcript);
            for (const name of yield* provide(listDirectory(subagents))) {
              if (!isClaudeSubagentTranscript(name)) continue;
              outputPaths.push(NodePath.join(subagents, name));
            }
          }
        }
        const partialOutputs = () => outputsReader.partial(driver, outputPaths);
        const readOutputs =
          outputPaths.length === 0
            ? Effect.succeed(null)
            : provide(outputsReader.read(driver, outputPaths)).pipe(
                Effect.timeoutOption(INSIGHTS_TIMEOUT),
                Effect.map(Option.getOrElse(partialOutputs)),
                Effect.catchCause(() => Effect.succeed(partialOutputs())),
              );
        const empty: ExternalSessionSourceInsights = {};
        const readInsights = entry.source.readInsights;
        const readSource =
          readInsights === undefined
            ? Effect.succeed(empty)
            : provide(readInsights(summary, transcript)).pipe(
                Effect.timeoutOption(INSIGHTS_TIMEOUT),
                Effect.map(Option.getOrElse(() => empty)),
                Effect.catchCause(() => Effect.succeed(empty)),
              );
        const [outputs, found] = yield* Effect.all([readOutputs, readSource], {
          concurrency: 2,
        });
        // A store without a cost is priced from its tokens; `modelUsage` stays server-side.
        let session = found.session;
        if (
          session?.costUsd === undefined &&
          found.modelUsage !== undefined &&
          found.modelUsage.length > 0
        ) {
          const modelUsage = found.modelUsage;
          const costUsd = yield* provide(readRates).pipe(
            Effect.map((table) => (table === null ? null : priceModelUsage(table, modelUsage))),
            Effect.catchCause(() => Effect.succeed(null)),
          );
          if (costUsd !== null) session = { ...session, costUsd, costEstimated: true };
        }
        return {
          host,
          outputs: outputs?.outputs ?? null,
          truncated: outputs?.truncated ?? false,
          ...(session === undefined ? {} : { session }),
          ...(found.context === undefined ? {} : { context: found.context }),
          ...(found.mcpServers === undefined ? {} : { mcpServers: found.mcpServers }),
        };
      }),
    );

  return ExternalSessions.of({
    subscribeList,
    listOlder,
    readEarlier,
    subscribeSession,
    continueSession,
    subscribeRunningElsewhere: sync.runningElsewhere,
    ownedSessionIds,
    archiveSession,
    deleteSession,
    unarchiveSession,
    subscribeArchived,
    handBack,
    release,
    openInOrigin,
    insights,
  });
});

/**
 * T3's archive plus Claude desktop's, newest first. A session in both shows
 * T3's entry, whose Unarchive still applies; it stays hidden after that.
 */
const mergeArchived = (
  inT3: ReadonlyArray<ExternalSessionArchivedSession>,
  inClaude: ReadonlyArray<ExternalSessionArchivedSession>,
): ReadonlyArray<ExternalSessionArchivedSession> => {
  if (inClaude.length === 0) return inT3;
  const keys = new Set(inT3.map((session) => session.key));
  return [...inT3, ...inClaude.filter((session) => !keys.has(session.key))].sort((left, right) =>
    right.archivedAt.localeCompare(left.archivedAt),
  );
};

export const layer = Layer.effect(ExternalSessions, make).pipe(
  Layer.provide(TurnItemPositionStore.layer),
);
