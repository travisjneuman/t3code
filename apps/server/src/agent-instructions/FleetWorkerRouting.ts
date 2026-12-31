/**
 * Offload hints and true auto-dispatch routing for read-only/advisory workers across linked peer
 * hosts, ranking reachable peers by load, project match, and preferred/avoid host rules with a
 * 15-second TTL availability cache. Fork add-on(fleet-worker-routing).
 */
import { EnvironmentId, type ProjectId } from "@t3tools/contracts/baseSchemas";
import { agentWorkerIsReadOnly, type AgentSettings } from "@t3tools/contracts/forkExports";
import type { OrchestratorMcpDelegateTaskInput } from "@t3tools/contracts/orchestratorMcp";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { projectsWithRepository } from "@t3tools/shared/repositoryProjects";
import type * as Tool from "effect/ai/Tool";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as NodeOS from "node:os";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import type * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import { type ProjectListRow, ProjectToolkit } from "../mcp/toolkits/project/tools.ts";
import * as PeerForwarding from "../peer/PeerForwarding.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";

const MIN_LOCAL_WORKERS_FOR_OFFLOAD = 2;
const PEER_PROBE_TIMEOUT_MS = 1_500;
const PEER_PROJECT_LIST_TIMEOUT_MS = 2_500;
const PEER_PROJECT_LIST_MAX_PAGES = 5;
const PEER_AVAILABILITY_CACHE_TTL_MS = 15_000;
const PEER_DISPATCH_COOLDOWN_MS = 15_000;
const MAX_PEER_CACHE_ENTRIES = 64;
const DNS_SUFFIX_PATTERN =
  /(?:\.[^.]+\.ts\.net|\.ts\.net|\.home\.arpa|\.local|\.lan|\.home|\.internal)$/i;

const ADVISORY_ROLES = new Set([
  "review",
  "reviewer",
  "research",
  "researcher",
  "audit",
  "auditor",
  "docs",
  "documentation",
  "explore",
  "explorer",
  "advisory",
  "read-only",
  "readonly",
]);

const ADVISORY_TITLE_PATTERN =
  /\b(?:review|research|audit|docs|documentation|explore|read[- ]only)\b/i;

const decodeUrlArray = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Array(Schema.String)),
);

const PeerDescriptorSchema = Schema.Struct({
  environmentId: Schema.String,
  label: Schema.optional(Schema.String),
});

const parseTimestampMs = (value: string | null): number | null =>
  value === null
    ? null
    : Option.getOrNull(Option.map(DateTime.make(value), DateTime.toEpochMillis));

interface PeerLinkCandidateRow {
  readonly environment_id: string;
  readonly label: string;
  readonly urls_json: string;
  readonly expires_at: string;
  readonly last_reached_at: string | null;
  readonly last_error: string | null;
}

interface RemoteActiveCountRow {
  readonly environment_id: string;
  readonly active_count: number;
}

interface LocalActiveCountRow {
  readonly active_count: number;
}

interface ProjectLinkKeyRow {
  readonly link_key: string;
}

interface NormalizedHostInfo {
  readonly base: string;
  readonly compact: string;
  readonly tokens: ReadonlyArray<string>;
  readonly primaryTokens: ReadonlyArray<string>;
}

function normalizeHostInfo(raw: string): NormalizedHostInfo | null {
  const trimmed = raw
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, "");
  if (trimmed.length === 0) return null;
  const base = trimmed.replace(DNS_SUFFIX_PATTERN, "");
  const compact = base.replace(/[^a-z0-9]/g, "");
  if (compact.length === 0) return null;
  const tokens = base.split(/[^a-z0-9]+/).filter((part) => part.length > 0);
  // Strip trailing parenthetical or space-separated qualifiers (e.g. "WORKSTATION-1 (Windows)" -> "workstation-1").
  const primarySegment = base.split(/[\s(]/)[0] ?? base;
  const primaryTokens = primarySegment.split(/[^a-z0-9]+/).filter((part) => part.length > 0);
  return { base, compact, tokens, primaryTokens };
}

function singleTokenMatchesMulti(single: string, multi: NormalizedHostInfo): boolean {
  if (single.length < 3) return false;
  const trailing = multi.primaryTokens[multi.primaryTokens.length - 1];
  if (trailing === single) return true;
  // Matches labels like "WORKSTATION (Windows)" where the primary segment itself is the single token.
  return multi.primaryTokens.length === 1 && multi.primaryTokens[0] === single;
}

/**
 * Case-insensitive host matcher across environmentId, label, and hostname forms
 * (e.g. `workstation-1` <-> `WORKSTATION-1`, `dev.laptop` <-> `LAPTOP`, `home-server` <-> `SERVER`).
 */
export function matchesHostPattern(candidate: string, pattern: string): boolean {
  const left = normalizeHostInfo(candidate);
  const right = normalizeHostInfo(pattern);
  if (left === null || right === null) return false;
  if (left.base === right.base) return true;
  if (left.compact.length >= 2 && left.compact === right.compact) return true;
  if (
    left.primaryTokens.length >= 2 &&
    right.primaryTokens.length >= 2 &&
    left.primaryTokens.length === right.primaryTokens.length &&
    left.primaryTokens.every((token, index) => token === right.primaryTokens[index])
  ) {
    return true;
  }
  if (left.tokens.length === 1 && right.tokens.length >= 2) {
    return singleTokenMatchesMulti(left.tokens[0]!, right);
  }
  if (right.tokens.length === 1 && left.tokens.length >= 2) {
    return singleTokenMatchesMulti(right.tokens[0]!, left);
  }
  return false;
}

/** Whether any identifier for a host matches an entry in `patterns`. */
export function isHostInList(
  identifiers: ReadonlyArray<string | null | undefined>,
  patterns: ReadonlyArray<string>,
): boolean {
  if (patterns.length === 0) return false;
  for (const identifier of identifiers) {
    if (identifier === null || identifier === undefined || identifier.trim().length === 0) {
      continue;
    }
    if (patterns.some((pattern) => matchesHostPattern(identifier, pattern))) {
      return true;
    }
  }
  return false;
}

/** Priority index in `preferredHosts` (lower wins), or `Infinity` when unlisted. */
export function preferredHostRank(
  identifiers: ReadonlyArray<string | null | undefined>,
  preferredHosts: ReadonlyArray<string>,
): number {
  if (preferredHosts.length === 0) return Number.POSITIVE_INFINITY;
  for (let index = 0; index < preferredHosts.length; index++) {
    const pattern = preferredHosts[index]!;
    if (pattern.trim().length === 0) continue;
    for (const identifier of identifiers) {
      if (identifier === null || identifier === undefined || identifier.trim().length === 0) {
        continue;
      }
      if (matchesHostPattern(identifier, pattern)) {
        return index;
      }
    }
  }
  return Number.POSITIVE_INFINITY;
}

function hostnamesFromUrls(urls: ReadonlyArray<string>): ReadonlyArray<string> {
  const hosts: string[] = [];
  for (const url of urls) {
    const parsed = URL.parse(url);
    if (parsed !== null && parsed.hostname.length > 0) {
      hosts.push(parsed.hostname);
    }
  }
  return hosts;
}

/** Recommended idle or lightly loaded peer for an advisory worker. */
export interface FleetWorkerRecommendation {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly linkKey: string;
  readonly activeRemoteWorkers: number;
  readonly routing: string;
}

/** Auto-dispatch peer target verified for a matching project/repository on a linked host. */
export interface FleetAutoDispatchTarget {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly projectId: ProjectId;
  readonly reason: string;
}

/** Candidate peer snapshot evaluated by `rankAutoDispatchPeers` / `selectAutoDispatchPeer`. */
export interface FleetAutoDispatchPeerCandidate {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly recordedLabel?: string;
  readonly hostnames?: ReadonlyArray<string>;
  readonly activeRemoteWorkers: number;
  readonly lastReachedAtMs: number;
  readonly projectId?: ProjectId | null;
}

/** Ranked peer candidate with computed preference metadata. */
export interface RankedAutoDispatchPeer extends FleetAutoDispatchPeerCandidate {
  readonly preferredRank: number;
  readonly identifiers: ReadonlyArray<string>;
}

interface ReachablePeer {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly recordedLabel: string;
  readonly hostnames: ReadonlyArray<string>;
  readonly lastReachedAtMs: number;
}

interface TtlCacheEntry<T> {
  readonly value: T;
  readonly cachedAtMs: number;
  readonly expiresAtMs: number;
}

const peerProbeCache = new Map<string, TtlCacheEntry<ReachablePeer | null>>();
const peerProjectMatchCache = new Map<string, TtlCacheEntry<ProjectId | null>>();
const peerDispatchCooldownUntil = new Map<string, number>();

function pruneTtlCache<T>(cache: Map<string, TtlCacheEntry<T>>, now: number): void {
  for (const [key, entry] of cache) {
    if (entry.expiresAtMs <= now || entry.cachedAtMs > now) {
      cache.delete(key);
    }
  }
  while (cache.size >= MAX_PEER_CACHE_ENTRIES) {
    const oldestKey = cache.keys().next().value;
    if (oldestKey === undefined) break;
    cache.delete(oldestKey);
  }
}

function getCachedTtl<T>(
  cache: Map<string, TtlCacheEntry<T>>,
  key: string,
  now: number,
): Option.Option<T> {
  const entry = cache.get(key);
  if (entry === undefined) return Option.none();
  if (entry.expiresAtMs <= now || entry.cachedAtMs > now) {
    cache.delete(key);
    return Option.none();
  }
  return Option.some(entry.value);
}

function setCachedTtl<T>(
  cache: Map<string, TtlCacheEntry<T>>,
  key: string,
  value: T,
  now: number,
  ttlMs: number,
): void {
  cache.delete(key);
  pruneTtlCache(cache, now);
  cache.set(key, { value, cachedAtMs: now, expiresAtMs: now + ttlMs });
}

/** Temporarily suppresses auto-dispatch to a peer that just rejected or failed a remote launch. */
export function markPeerDispatchFailed(environmentId: EnvironmentId, now: number): void {
  peerDispatchCooldownUntil.set(environmentId, now + PEER_DISPATCH_COOLDOWN_MS);
  for (const key of peerProbeCache.keys()) {
    if (key.startsWith(`${environmentId}\n`)) {
      peerProbeCache.delete(key);
    }
  }
  for (const key of peerProjectMatchCache.keys()) {
    if (key.startsWith(`${environmentId}\n`)) {
      peerProjectMatchCache.delete(key);
    }
  }
}

/** Clears the 15-second peer availability, project match, and dispatch cooldown caches. */
export function clearFleetRoutingCaches(): void {
  peerProbeCache.clear();
  peerProjectMatchCache.clear();
  peerDispatchCooldownUntil.clear();
}

function isPeerInCooldown(environmentId: string, now: number): boolean {
  const until = peerDispatchCooldownUntil.get(environmentId);
  if (until === undefined) return false;
  if (until <= now || until > now + PEER_DISPATCH_COOLDOWN_MS * 2) {
    peerDispatchCooldownUntil.delete(environmentId);
    return false;
  }
  return true;
}

/** Whether a delegation is read-only/advisory and left target.environmentId unspecified. */
export function isAdvisoryFleetCandidate(
  settings: Pick<AgentSettings, "agentReadOnlyReviewers">,
  request: Pick<OrchestratorMcpDelegateTaskInput, "role" | "title" | "target">,
): boolean {
  if (request.target?.environmentId !== undefined) return false;
  if (agentWorkerIsReadOnly(settings, request.role)) return true;
  const role = request.role?.trim().toLowerCase();
  if (role !== undefined && role.length > 0) {
    return ADVISORY_ROLES.has(role);
  }
  return request.title !== undefined && ADVISORY_TITLE_PATTERN.test(request.title);
}

/**
 * Whether a delegation is eligible for automatic remote read-only offload: no explicit
 * `environmentId` or `projectId`, not requesting a local git `worktree`, and scoped to a
 * read-only/advisory role (`research`, `review`, `readonly`).
 */
export function isReadOnlyAutoDispatchCandidate(
  settings: Pick<AgentSettings, "agentReadOnlyReviewers">,
  request: Pick<OrchestratorMcpDelegateTaskInput, "role" | "title" | "target" | "isolation">,
): boolean {
  if (request.target?.environmentId !== undefined || request.target?.projectId !== undefined) {
    return false;
  }
  if (request.isolation === "worktree") return false;
  return isAdvisoryFleetCandidate(settings, request);
}

/** Whether local worker load crosses the fleet offload threshold. */
export function isLocalHostBusyForFleetRouting(
  settings: Pick<AgentSettings, "fleetWorkerRoutingEnabled" | "agentMaxParallelWorkers">,
  localActiveWorkers: number,
): boolean {
  if (!settings.fleetWorkerRoutingEnabled) return false;
  const halfCapacity = Math.ceil(settings.agentMaxParallelWorkers / 2);
  return localActiveWorkers >= MIN_LOCAL_WORKERS_FOR_OFFLOAD || localActiveWorkers >= halfCapacity;
}

/**
 * Ranks eligible peer candidates for read-only auto-dispatch, honoring
 * `fleetWorkerRoutingEnabled`, `fleetWorkerPreferredHosts`, and `fleetWorkerAvoidHosts`,
 * excluding avoided hosts and peers on failure cooldown, and sorting preferred -> least-busy ->
 * preferred order (`WORKSTATION-1 -> GPU-NODE -> LINUX-DEV`) -> healthiest recent reachability.
 */
export function rankAutoDispatchPeers(input: {
  readonly settings: Pick<
    AgentSettings,
    | "fleetWorkerRoutingEnabled"
    | "fleetWorkerPreferredHosts"
    | "fleetWorkerAvoidHosts"
    | "agentMaxParallelWorkers"
  >;
  readonly localEnvironmentId: EnvironmentId | null;
  readonly localIdentifiers: ReadonlyArray<string>;
  readonly localLoad: number;
  readonly peers: ReadonlyArray<FleetAutoDispatchPeerCandidate>;
  readonly now: number;
}): ReadonlyArray<RankedAutoDispatchPeer> {
  if (!input.settings.fleetWorkerRoutingEnabled || input.peers.length === 0) {
    return [];
  }

  const avoidHosts = input.settings.fleetWorkerAvoidHosts;
  const preferredHosts = input.settings.fleetWorkerPreferredHosts;
  const localBusy = isLocalHostBusyForFleetRouting(input.settings, input.localLoad);
  const localAvoided = isHostInList(input.localIdentifiers, avoidHosts);
  const localPreferred =
    preferredHosts.length > 0 && isHostInList(input.localIdentifiers, preferredHosts);
  const preferRemoteIdle = preferredHosts.length > 0 && !localPreferred;

  if (!localBusy && !localAvoided && !preferRemoteIdle) {
    return [];
  }

  return input.peers
    .map((peer) => {
      const identifiers = [
        peer.environmentId,
        peer.label,
        ...(peer.recordedLabel === undefined ? [] : [peer.recordedLabel]),
        ...(peer.hostnames ?? []),
      ];
      return {
        ...peer,
        identifiers,
        preferredRank: preferredHostRank(identifiers, preferredHosts),
      };
    })
    .filter((peer) => {
      if (input.localEnvironmentId !== null && peer.environmentId === input.localEnvironmentId) {
        return false;
      }
      if (isPeerInCooldown(peer.environmentId, input.now)) {
        return false;
      }
      if (isHostInList(peer.identifiers, avoidHosts)) {
        return false;
      }
      if (peer.projectId === null) {
        return false;
      }
      if (localAvoided) {
        return peer.activeRemoteWorkers < input.settings.agentMaxParallelWorkers;
      }
      if (localBusy) {
        return peer.activeRemoteWorkers === 0 || peer.activeRemoteWorkers < input.localLoad;
      }
      // Local host is neither busy nor avoided, but is not on preferredHosts: offload to an idle preferred peer.
      return peer.activeRemoteWorkers === 0 && Number.isFinite(peer.preferredRank);
    })
    .toSorted((left, right) => {
      const leftUnlisted = Number(!Number.isFinite(left.preferredRank));
      const rightUnlisted = Number(!Number.isFinite(right.preferredRank));
      return (
        leftUnlisted - rightUnlisted ||
        left.activeRemoteWorkers - right.activeRemoteWorkers ||
        left.preferredRank - right.preferredRank ||
        right.lastReachedAtMs - left.lastReachedAtMs ||
        left.label.localeCompare(right.label)
      );
    });
}

/** Picks the single healthiest least-busy preferred peer from `rankAutoDispatchPeers`. */
export function selectAutoDispatchPeer(
  input: Parameters<typeof rankAutoDispatchPeers>[0],
): RankedAutoDispatchPeer | null {
  return rankAutoDispatchPeers(input)[0] ?? null;
}

const probePeerDescriptor = Effect.fn("FleetWorkerRouting.probePeerDescriptor")(function* (
  url: string,
  expectedEnvironmentId: string,
  fallbackLabel: string,
) {
  const parsed = URL.parse(url);
  if (parsed === null || (parsed.protocol !== "http:" && parsed.protocol !== "https:")) {
    return null;
  }
  const client = yield* HttpClient.HttpClient;
  const request = HttpClientRequest.get(`${parsed.origin}/.well-known/t3/environment`);
  return yield* client.execute(request).pipe(
    Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
    Effect.flatMap(HttpClientResponse.filterStatusOk),
    Effect.flatMap(HttpClientResponse.schemaBodyJson(PeerDescriptorSchema)),
    Effect.timeout(Duration.millis(PEER_PROBE_TIMEOUT_MS)),
    Effect.map((body) => {
      if (body.environmentId !== expectedEnvironmentId) return null;
      const label = body.label?.trim();
      return label !== undefined && label.length > 0 ? label : fallbackLabel;
    }),
    Effect.orElseSucceed(() => null),
  );
});

/** Proves a linked peer currently answers as its recorded environment id. */
const checkPeerReachable = Effect.fn("FleetWorkerRouting.checkPeerReachable")(function* (
  row: PeerLinkCandidateRow,
): Effect.fn.Return<ReachablePeer | null> {
  const urls = Option.getOrElse(decodeUrlArray(row.urls_json), () => []);
  if (urls.length === 0) return null;
  const results = yield* Effect.forEach(
    urls,
    (url) => probePeerDescriptor(url, row.environment_id, row.label),
    { concurrency: 4 },
  ).pipe(Effect.provide(FetchHttpClient.layer));
  const liveLabel = results.find((value) => value !== null);
  if (liveLabel === undefined) return null;
  return {
    environmentId: EnvironmentId.make(row.environment_id),
    label: liveLabel,
    recordedLabel: row.label,
    hostnames: hostnamesFromUrls(urls),
    lastReachedAtMs: parseTimestampMs(row.last_reached_at) ?? 0,
  };
});

/** 15-second TTL cached peer reachability check. */
const checkPeerReachableCached = Effect.fn("FleetWorkerRouting.checkPeerReachableCached")(
  function* (row: PeerLinkCandidateRow, now: number): Effect.fn.Return<ReachablePeer | null> {
    const cacheKey = `${row.environment_id}\n${row.urls_json}`;
    const cached = getCachedTtl(peerProbeCache, cacheKey, now);
    if (Option.isSome(cached)) {
      return cached.value;
    }
    const result = yield* checkPeerReachable(row);
    setCachedTtl(peerProbeCache, cacheKey, result, now, PEER_AVAILABILITY_CACHE_TTL_MS);
    return result;
  },
);

export const makeFleetWorkerRouter = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const projects = yield* ProjectService.ProjectService;
  const serverEnvironment = Option.getOrUndefined(
    yield* Effect.serviceOption(ServerEnvironment.ServerEnvironment),
  );
  const peerForwarding = Option.getOrUndefined(
    yield* Effect.serviceOption(PeerForwarding.PeerForwarding),
  );
  const repositoryIdentities = Option.getOrUndefined(
    yield* Effect.serviceOption(RepositoryIdentityResolver.RepositoryIdentityResolver),
  );

  const readLocalHostIdentity = Effect.fn("FleetWorkerRouting.readLocalHostIdentity")(function* () {
    const hostname = NodeOS.hostname();
    if (serverEnvironment === undefined) {
      return {
        environmentId: null as EnvironmentId | null,
        identifiers: [hostname] as ReadonlyArray<string>,
      };
    }
    const descriptor = yield* serverEnvironment.getDescriptor.pipe(
      Effect.orElseSucceed(() => null),
    );
    if (descriptor === null) {
      const environmentId = yield* serverEnvironment.getEnvironmentId.pipe(
        Effect.orElseSucceed(() => null),
      );
      return {
        environmentId,
        identifiers: [hostname, ...(environmentId === null ? [] : [environmentId])],
      };
    }
    return {
      environmentId: descriptor.environmentId,
      identifiers: [hostname, descriptor.environmentId, descriptor.label],
    };
  });

  const readProjectLinkKey = Effect.fn("FleetWorkerRouting.readProjectLinkKey")(function* (
    projectId: ProjectId,
  ) {
    const fromProject = yield* projects.getById(projectId).pipe(
      Effect.map((project) => Option.getOrUndefined(project)?.linkKey ?? null),
      Effect.orElseSucceed(() => null),
    );
    if (fromProject !== null) return fromProject;
    return yield* sql<ProjectLinkKeyRow>`
      SELECT link_key FROM fork_project_links WHERE project_id = ${projectId}
    `.pipe(
      NodeSqliteClient.readOnly,
      Effect.map((rows) => rows[0]?.link_key ?? null),
      Effect.orElseSucceed(() => null),
    );
  });

  const readLocalActiveWorkers = sql<LocalActiveCountRow>`
    SELECT COUNT(*) AS active_count
    FROM orchestration_v2_projection_subagents
    WHERE status IN ('pending', 'running', 'waiting')
      AND json_extract(payload_json, '$.origin') = 'app_owned'
      AND json_type(payload_json, '$.remoteChild') IS NULL
  `.pipe(
    NodeSqliteClient.readOnly,
    Effect.map((rows) => Number(rows[0]?.active_count ?? 0)),
    Effect.orElseSucceed(() => 0),
  );

  const readRemoteActiveCounts = sql<RemoteActiveCountRow>`
    SELECT
      json_extract(payload_json, '$.remoteChild.environmentId') AS environment_id,
      COUNT(*) AS active_count
    FROM orchestration_v2_projection_subagents
    WHERE status IN ('pending', 'running', 'waiting')
      AND json_extract(payload_json, '$.remoteChild.environmentId') IS NOT NULL
    GROUP BY environment_id
  `.pipe(
    NodeSqliteClient.readOnly,
    Effect.map(
      (rows) =>
        new Map(
          rows
            .filter(
              (row) => typeof row.environment_id === "string" && row.environment_id.length > 0,
            )
            .map((row) => [row.environment_id, Number(row.active_count ?? 0)] as const),
        ),
    ),
    Effect.orElseSucceed(() => new Map<string, number>()),
  );

  const readHealthyPeerLinks = (now: number) =>
    sql<PeerLinkCandidateRow>`
      SELECT environment_id, label, urls_json, expires_at, last_reached_at, last_error
      FROM peer_environment_links
      WHERE fenced = 1
      ORDER BY label, environment_id
    `.pipe(
      NodeSqliteClient.readOnly,
      Effect.map((rows) =>
        rows.filter((row) => {
          if (row.last_error !== null) return false;
          const expiresAtMs = parseTimestampMs(row.expires_at);
          return expiresAtMs !== null && expiresAtMs > now;
        }),
      ),
      Effect.orElseSucceed((): ReadonlyArray<PeerLinkCandidateRow> => []),
    );

  const recommend = Effect.fn("FleetWorkerRouting.recommend")(function* (input: {
    readonly projectId: ProjectId;
    readonly settings: AgentSettings;
    readonly request: OrchestratorMcpDelegateTaskInput;
    readonly activeWorkers: number;
    readonly isRetry: boolean;
    readonly now: number;
  }): Effect.fn.Return<FleetWorkerRecommendation | null> {
    if (
      input.isRetry ||
      !input.settings.fleetWorkerRoutingEnabled ||
      !isAdvisoryFleetCandidate(input.settings, input.request)
    ) {
      return null;
    }

    const avoidHosts = input.settings.fleetWorkerAvoidHosts;
    const preferredHosts = input.settings.fleetWorkerPreferredHosts;

    const [hostActiveWorkers, localIdentity] = yield* Effect.all(
      [readLocalActiveWorkers, readLocalHostIdentity()],
      { concurrency: "unbounded" },
    );
    const localLoad = Math.max(input.activeWorkers, hostActiveWorkers);
    const localBusy = isLocalHostBusyForFleetRouting(input.settings, localLoad);
    const localAvoided = isHostInList(localIdentity.identifiers, avoidHosts);
    if (!localBusy && !localAvoided) {
      return null;
    }

    const linkKey = yield* readProjectLinkKey(input.projectId);
    if (linkKey === null) return null;

    const [peerRows, remoteCounts] = yield* Effect.all(
      [readHealthyPeerLinks(input.now), readRemoteActiveCounts],
      { concurrency: "unbounded" },
    );
    if (peerRows.length === 0) return null;

    // Filter out self and strictly avoided hosts before probing to save network hops.
    const eligibleRows = peerRows.filter((row) => {
      if (
        localIdentity.environmentId !== null &&
        row.environment_id === localIdentity.environmentId
      ) {
        return false;
      }
      const urls = Option.getOrElse(decodeUrlArray(row.urls_json), () => []);
      const rowIdentifiers = [row.environment_id, row.label, ...hostnamesFromUrls(urls)];
      return !isHostInList(rowIdentifiers, avoidHosts);
    });
    if (eligibleRows.length === 0) return null;

    const reachable = (yield* Effect.forEach(
      eligibleRows,
      (row) => checkPeerReachableCached(row, input.now),
      {
        concurrency: "unbounded",
      },
    )).filter((peer) => peer !== null);
    if (reachable.length === 0) return null;

    const candidates = reachable
      .map((peer) => {
        const identifiers = [peer.environmentId, peer.label, peer.recordedLabel, ...peer.hostnames];
        return {
          ...peer,
          identifiers,
          activeRemoteWorkers: remoteCounts.get(peer.environmentId) ?? 0,
          preferredRank: preferredHostRank(identifiers, preferredHosts),
        };
      })
      .filter((peer) => {
        if (
          localIdentity.environmentId !== null &&
          peer.environmentId === localIdentity.environmentId
        ) {
          return false;
        }
        // Re-check strict avoid list against the live descriptor label.
        if (isHostInList(peer.identifiers, avoidHosts)) {
          return false;
        }
        // When offloading solely because this host is avoided, require an idle peer.
        return localBusy
          ? peer.activeRemoteWorkers === 0 || peer.activeRemoteWorkers < localLoad
          : peer.activeRemoteWorkers === 0;
      })
      .toSorted(
        (left, right) =>
          left.activeRemoteWorkers - right.activeRemoteWorkers ||
          left.preferredRank - right.preferredRank ||
          right.lastReachedAtMs - left.lastReachedAtMs ||
          left.label.localeCompare(right.label),
      );

    const chosen = candidates[0];
    if (chosen === undefined) return null;

    const loadLabel =
      chosen.activeRemoteWorkers === 0
        ? "idle"
        : `${chosen.activeRemoteWorkers} active ${chosen.activeRemoteWorkers === 1 ? "worker" : "workers"}`;
    const priorityTag = Number.isFinite(chosen.preferredRank)
      ? `, preferred #${chosen.preferredRank + 1}`
      : "";
    const triggerReason =
      !localBusy && localAvoided
        ? "is preferred because this host is on fleetWorkerAvoidHosts"
        : `is available while this host has ${localLoad} active workers`;
    return {
      environmentId: chosen.environmentId,
      label: chosen.label,
      linkKey,
      activeRemoteWorkers: chosen.activeRemoteWorkers,
      routing: `Fleet routing: ${chosen.label} (${chosen.environmentId}, ${loadLabel}${priorityTag}, linked project "${linkKey}") ${triggerReason}; pass target.environmentId="${chosen.environmentId}" to offload read-only/advisory work.`,
    };
  });

  const resolvePeerMatchingProject = Effect.fn("FleetWorkerRouting.resolvePeerMatchingProject")(
    function* (input: {
      readonly scope: McpInvocationContext.McpThreadInvocationScope;
      readonly peerEnvironmentId: EnvironmentId;
      readonly localProjectId: ProjectId;
      readonly localLinkKey: string | null;
      readonly now: number;
    }): Effect.fn.Return<ProjectId | null> {
      if (peerForwarding === undefined) return null;
      const cacheKey = `${input.peerEnvironmentId}\n${input.localProjectId}`;
      const cached = getCachedTtl(peerProjectMatchCache, cacheKey, input.now);
      if (Option.isSome(cached)) {
        return cached.value;
      }

      const localProject = yield* projects.getById(input.localProjectId).pipe(
        Effect.map(Option.getOrUndefined),
        Effect.orElseSucceed(() => undefined),
      );
      if (localProject === undefined) {
        setCachedTtl(
          peerProjectMatchCache,
          cacheKey,
          null,
          input.now,
          PEER_AVAILABILITY_CACHE_TTL_MS,
        );
        return null;
      }

      const identity =
        repositoryIdentities === undefined
          ? (localProject.repositoryIdentity ?? null)
          : yield* repositoryIdentities
              .resolve(localProject.workspaceRoot)
              .pipe(Effect.orElseSucceed(() => localProject.repositoryIdentity ?? null));
      const linkKey = input.localLinkKey ?? localProject.linkKey ?? null;
      if (identity === null && linkKey === null) {
        setCachedTtl(
          peerProjectMatchCache,
          cacheKey,
          null,
          input.now,
          PEER_AVAILABILITY_CACHE_TTL_MS,
        );
        return null;
      }

      const rows = yield* Effect.gen(function* () {
        const collected: Array<ProjectListRow> = [];
        let cursor: number | null = 0;
        for (let page = 0; page < PEER_PROJECT_LIST_MAX_PAGES && cursor !== null; page += 1) {
          const listed: Tool.Success<typeof ProjectToolkit.tools.t3_project_list> =
            yield* peerForwarding.call(
              input.scope,
              ProjectToolkit.tools.t3_project_list,
              input.peerEnvironmentId,
              { cursor, limit: 100 },
            );
          collected.push(...listed.projects);
          cursor = listed.nextCursor;
        }
        return collected;
      }).pipe(
        Effect.timeout(Duration.millis(PEER_PROJECT_LIST_TIMEOUT_MS)),
        Effect.orElseSucceed(() => null),
      );

      let matchedProjectId: ProjectId | null = null;
      if (rows !== null) {
        if (identity !== null) {
          const repoMatches = projectsWithRepository(rows, identity);
          if (repoMatches.length === 1) {
            matchedProjectId = repoMatches[0]!.id;
          } else if (repoMatches.length > 1 && linkKey !== null) {
            const linkedMatches = repoMatches.filter((project) => project.linkKey === linkKey);
            if (linkedMatches.length === 1) {
              matchedProjectId = linkedMatches[0]!.id;
            }
          }
        }
        if (matchedProjectId === null && linkKey !== null) {
          const activeLinked = rows.filter(
            (project) => project.archivedAt == null && project.linkKey === linkKey,
          );
          if (activeLinked.length === 1) {
            matchedProjectId = activeLinked[0]!.id;
          }
        }
      }

      setCachedTtl(
        peerProjectMatchCache,
        cacheKey,
        matchedProjectId,
        input.now,
        PEER_AVAILABILITY_CACHE_TTL_MS,
      );
      return matchedProjectId;
    },
  );

  /**
   * Selects the healthiest, least-busy preferred linked peer that holds a matching project or
   * repository so read-only workers can auto-dispatch remotely (with local fallback on failure).
   */
  const selectAutoDispatchTarget = Effect.fn("FleetWorkerRouting.selectAutoDispatchTarget")(
    function* (input: {
      readonly scope: McpInvocationContext.McpThreadInvocationScope;
      readonly projectId: ProjectId;
      readonly settings: AgentSettings;
      readonly request: OrchestratorMcpDelegateTaskInput;
      readonly activeWorkers: number;
      readonly isRetry: boolean;
      readonly now: number;
    }): Effect.fn.Return<FleetAutoDispatchTarget | null> {
      if (
        input.isRetry ||
        input.scope.client?.linked === true ||
        !input.settings.fleetWorkerRoutingEnabled ||
        !isReadOnlyAutoDispatchCandidate(input.settings, input.request) ||
        peerForwarding === undefined
      ) {
        return null;
      }

      const avoidHosts = input.settings.fleetWorkerAvoidHosts;
      const preferredHosts = input.settings.fleetWorkerPreferredHosts;
      const [hostActiveWorkers, localIdentity] = yield* Effect.all(
        [readLocalActiveWorkers, readLocalHostIdentity()],
        { concurrency: "unbounded" },
      );
      const localLoad = Math.max(input.activeWorkers, hostActiveWorkers);
      const localBusy = isLocalHostBusyForFleetRouting(input.settings, localLoad);
      const localAvoided = isHostInList(localIdentity.identifiers, avoidHosts);
      const localPreferred =
        preferredHosts.length > 0 && isHostInList(localIdentity.identifiers, preferredHosts);
      if (!localBusy && !localAvoided && !(preferredHosts.length > 0 && !localPreferred)) {
        return null;
      }

      const [peerRows, remoteCounts, localLinkKey] = yield* Effect.all(
        [
          readHealthyPeerLinks(input.now),
          readRemoteActiveCounts,
          readProjectLinkKey(input.projectId),
        ],
        { concurrency: "unbounded" },
      );
      if (peerRows.length === 0) return null;

      // Skip self, cooldown peers, and strictly avoided hosts before probing.
      const eligibleRows = peerRows.filter((row) => {
        if (
          localIdentity.environmentId !== null &&
          row.environment_id === localIdentity.environmentId
        ) {
          return false;
        }
        if (isPeerInCooldown(row.environment_id, input.now)) {
          return false;
        }
        const urls = Option.getOrElse(decodeUrlArray(row.urls_json), () => []);
        const rowIdentifiers = [row.environment_id, row.label, ...hostnamesFromUrls(urls)];
        return !isHostInList(rowIdentifiers, avoidHosts);
      });
      if (eligibleRows.length === 0) return null;

      const reachable = (yield* Effect.forEach(
        eligibleRows,
        (row) => checkPeerReachableCached(row, input.now),
        {
          concurrency: "unbounded",
        },
      )).filter((peer) => peer !== null);
      if (reachable.length === 0) return null;

      const ranked = rankAutoDispatchPeers({
        settings: input.settings,
        localEnvironmentId: localIdentity.environmentId,
        localIdentifiers: localIdentity.identifiers,
        localLoad,
        peers: reachable.map((peer) => ({
          environmentId: peer.environmentId,
          label: peer.label,
          recordedLabel: peer.recordedLabel,
          hostnames: peer.hostnames,
          activeRemoteWorkers: remoteCounts.get(peer.environmentId) ?? 0,
          lastReachedAtMs: peer.lastReachedAtMs,
        })),
        now: input.now,
      });

      for (const candidate of ranked) {
        const matchedProjectId = yield* resolvePeerMatchingProject({
          scope: input.scope,
          peerEnvironmentId: candidate.environmentId,
          localProjectId: input.projectId,
          localLinkKey,
          now: input.now,
        });
        if (matchedProjectId === null) continue;

        const loadLabel =
          candidate.activeRemoteWorkers === 0
            ? "idle"
            : `${candidate.activeRemoteWorkers} active ${candidate.activeRemoteWorkers === 1 ? "worker" : "workers"}`;
        const priorityTag = Number.isFinite(candidate.preferredRank)
          ? `, preferred #${candidate.preferredRank + 1}`
          : "";
        const triggerReason = localAvoided
          ? "local host is on fleetWorkerAvoidHosts"
          : localBusy
            ? `local host has ${localLoad} active workers`
            : "preferred peer is idle";

        return {
          environmentId: candidate.environmentId,
          label: candidate.label,
          projectId: matchedProjectId,
          reason: `Fleet auto-dispatch: routed read-only worker to ${candidate.label} (${candidate.environmentId}, ${loadLabel}${priorityTag}, project ${matchedProjectId}; ${triggerReason}).`,
        };
      }

      return null;
    },
  );

  return { recommend, selectAutoDispatchTarget, markPeerDispatchFailed } as const;
});
