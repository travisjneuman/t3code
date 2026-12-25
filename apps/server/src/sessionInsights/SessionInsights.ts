import * as NodeOS from "node:os";

import type { ProviderThreadId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  SessionInsightsError,
  type SessionInsights as SessionInsightsResult,
  type SessionInsightsInput,
} from "@t3tools/contracts/forkExports";
import type { OrchestrationV2ProviderThread } from "@t3tools/contracts/orchestrationV2";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import { FORK_INSIGHTS_READERS } from "../forkInsightsReaders.ts";
import * as ProviderSessionManager from "../orchestration-v2/ProviderSessionManager.ts";
import * as SessionInsightsReports from "../persistence/SessionInsightsReports.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ServerSettings from "../serverSettings.ts";

/**
 * The context breakdown and MCP servers a thread's provider session reports,
 * read on demand from the live session. A stopped session is never started:
 * it answers with the last report read while it ran. Every live report is
 * stored (SessionInsightsReports), so that survives a server restart; the
 * memory map is a read-through cache in front of the table.
 * A driver that keeps its own session store, such as Hermes, is read through
 * its reader in forkInsightsReaders.ts instead, running or not.
 */
export class SessionInsights extends Context.Service<
  SessionInsights,
  {
    readonly get: (
      input: SessionInsightsInput,
    ) => Effect.Effect<SessionInsightsResult, SessionInsightsError>;
  }
>()("t3/sessionInsights/SessionInsights") {}

/** A provider thread whose driver keeps its own session store, with its instance's config. */
export interface DriverInsightsInput {
  readonly providerThread: OrchestrationV2ProviderThread;
  readonly config: unknown;
}

/** That driver's report, or undefined when its store answers nothing. */
export type DriverInsightsReader = (
  input: DriverInsightsInput,
) => Effect.Effect<SessionInsightsResult | undefined>;

/** Last reports cached in memory; the oldest is dropped past this, and stays stored. */
const MAX_REMEMBERED_REPORTS = 200;
/** A provider that does not answer leaves that part empty rather than the panel loading. */
const PART_TIMEOUT = "10 seconds";
// The server's machine: every report names it for the card's Environment rows.
const HOST = NodeOS.hostname() || undefined;
const withHost = (report: SessionInsightsResult): SessionInsightsResult =>
  HOST === undefined || report.host !== undefined ? report : { ...report, host: HOST };

const make = Effect.gen(function* () {
  const threadManagement = yield* ThreadManagementService.ThreadManagementService;
  const providerSessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const storedReports = yield* SessionInsightsReports.SessionInsightsReportRepository;
  // Insertion order is recency: a report is re-inserted whenever it is replaced.
  const lastReports = new Map<ProviderThreadId, SessionInsightsResult>();

  const cache = (report: SessionInsightsResult) => {
    lastReports.delete(report.providerThreadId);
    lastReports.set(report.providerThreadId, report);
    if (lastReports.size > MAX_REMEMBERED_REPORTS) {
      const oldest = lastReports.keys().next();
      if (oldest.done !== true) lastReports.delete(oldest.value);
    }
  };

  /** Caches and stores a live report; a failed write leaves it in memory only. */
  const remember = (threadId: ThreadId, report: SessionInsightsResult) => {
    cache(report);
    if (report.capturedAt === null) return Effect.void;
    return storedReports
      .put({
        providerThreadId: report.providerThreadId,
        threadId,
        capturedAt: report.capturedAt,
        context: report.context,
        mcpServers: report.mcpServers,
        ...(report.session === undefined ? {} : { session: report.session }),
        ...(report.outputs == null ? {} : { outputs: report.outputs }),
        ...(report.host === undefined ? {} : { host: report.host }),
      })
      .pipe(
        Effect.catch((error) =>
          Effect.logWarning("session-insights.store-failed", {
            providerThreadId: report.providerThreadId,
            error: error._tag,
          }),
        ),
      );
  };

  /**
   * The last report for a provider thread: memory first, then the table. A
   * stored report is cached as it was read, dated when it was captured.
   */
  const recall = Effect.fn("SessionInsights.recall")(function* (
    providerThread: OrchestrationV2ProviderThread,
  ) {
    const remembered = lastReports.get(providerThread.id);
    if (remembered !== undefined) return remembered;
    const stored = yield* storedReports.get(providerThread.id).pipe(
      Effect.catch((error) =>
        Effect.logWarning("session-insights.recall-failed", {
          providerThreadId: providerThread.id,
          error: error._tag,
        }).pipe(Effect.as(Option.none())),
      ),
    );
    if (Option.isNone(stored)) return undefined;
    const report: SessionInsightsResult = {
      providerThreadId: providerThread.id,
      instanceId: providerThread.providerInstanceId,
      driver: providerThread.driver,
      live: false,
      capturedAt: stored.value.capturedAt,
      context: stored.value.context,
      mcpServers: stored.value.mcpServers,
      ...(stored.value.session === undefined ? {} : { session: stored.value.session }),
      ...(stored.value.outputs === undefined ? {} : { outputs: stored.value.outputs }),
      ...(stored.value.host === undefined ? {} : { host: stored.value.host }),
    };
    cache(report);
    return report;
  });

  const fail = (threadId: ThreadId, reason: SessionInsightsError["reason"], cause?: unknown) =>
    new SessionInsightsError({ threadId, reason, ...(cause === undefined ? {} : { cause }) });

  /** One part of the report; a failure empties that part and leaves the other. */
  const readPart = <A>(
    part: "context" | "mcpServers",
    providerThreadId: ProviderThreadId,
    read: Effect.Effect<A, ProviderAdapter.ProviderAdapterError> | undefined,
  ): Effect.Effect<A | null> =>
    read === undefined
      ? Effect.succeed(null)
      : read.pipe(
          Effect.timeout(PART_TIMEOUT),
          Effect.catch((error) =>
            Effect.logWarning("session-insights.read-failed", {
              part,
              providerThreadId,
              error: error._tag,
              detail: error.message,
            }).pipe(Effect.as(null)),
          ),
        );

  /** A self-storing driver's report from its reader; undefined falls back to the live session. */
  const readOwnStore = Effect.fn("SessionInsights.readOwnStore")(function* (
    providerThread: OrchestrationV2ProviderThread,
  ) {
    const reader = FORK_INSIGHTS_READERS.get(providerThread.driver);
    if (reader === undefined) return undefined;
    const settings = yield* serverSettings.getSettings.pipe(Effect.orElseSucceed(() => undefined));
    const instance = settings?.providerInstances[providerThread.providerInstanceId];
    if (instance === undefined || instance.driver !== providerThread.driver) return undefined;
    return yield* reader({ providerThread, config: instance.config });
  });

  const get = Effect.fn("SessionInsights.get")(function* (input: SessionInsightsInput) {
    const projection = yield* threadManagement
      .getThreadRecords(input.threadId, ["providerThreads"])
      .pipe(Effect.mapError((cause) => fail(input.threadId, "request-failed", cause)));
    // The thread's current provider thread, as provider feedback picks it.
    const providerThread =
      projection.providerThreads.find(
        (candidate) => candidate.id === projection.thread.activeProviderThreadId,
      ) ?? projection.providerThreads.at(-1);
    if (providerThread === undefined) {
      return yield* fail(input.threadId, "no-provider-thread");
    }

    const ownStore = yield* readOwnStore(providerThread);
    if (ownStore !== undefined) {
      yield* remember(input.threadId, ownStore);
      return ownStore;
    }

    const runtime =
      providerThread.providerSessionId === null
        ? undefined
        : Option.getOrUndefined(
            yield* providerSessions
              .get(providerThread.providerSessionId)
              .pipe(Effect.mapError((cause) => fail(input.threadId, "request-failed", cause))),
          );
    const insights: ProviderAdapter.ProviderAdapterSessionInsights | undefined =
      runtime?.sessionInsights;
    if (runtime === undefined || insights === undefined) {
      const remembered = yield* recall(providerThread);
      return withHost(
        remembered === undefined
          ? {
              providerThreadId: providerThread.id,
              instanceId: providerThread.providerInstanceId,
              driver: providerThread.driver,
              live: false,
              capturedAt: null,
              context: null,
              mcpServers: null,
            }
          : { ...remembered, live: false },
      );
    }

    const [context, mcpServers] = yield* Effect.all(
      [
        readPart("context", providerThread.id, insights.contextBreakdown?.({ providerThread })),
        readPart("mcpServers", providerThread.id, insights.mcpServers?.({ providerThread })),
      ],
      { concurrency: 2 },
    );
    const report: SessionInsightsResult = {
      providerThreadId: providerThread.id,
      instanceId: providerThread.providerInstanceId,
      driver: providerThread.driver,
      live: true,
      capturedAt: DateTime.formatIso(yield* DateTime.now),
      context,
      mcpServers,
    };
    if (context !== null || mcpServers !== null) {
      yield* remember(input.threadId, report);
      return withHost(report);
    }
    // A reopened session answers nothing until its first turn (Claude opens its
    // query then), so the last report stands in, still dated when it was read.
    const remembered = yield* recall(providerThread);
    return withHost(remembered === undefined ? report : { ...remembered, live: true });
  });

  return SessionInsights.of({ get });
});

export const layer = Layer.effect(SessionInsights, make).pipe(
  Layer.provide(SessionInsightsReports.layer),
);
