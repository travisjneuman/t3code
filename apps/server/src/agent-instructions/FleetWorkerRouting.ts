/**
 * Offload hints for read-only/advisory workers across linked peer hosts, ranking
 * reachable peers by load and preferred/avoid host rules. Fork add-on(fleet-worker-routing).
 */
import { EnvironmentId, type ProjectId } from "@t3tools/contracts/baseSchemas";
import { agentWorkerIsReadOnly, type AgentSettings } from "@t3tools/contracts/forkExports";
import type { OrchestratorMcpDelegateTaskInput } from "@t3tools/contracts/orchestratorMcp";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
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
import * as ProjectService from "../project/ProjectService.ts";

const MIN_LOCAL_WORKERS_FOR_OFFLOAD = 2;
const PEER_PROBE_TIMEOUT_MS = 1_500;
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
  // Strip trailing parenthetical or space-separated qualifiers (e.g. "TJN-DESK (Windows)" -> "tjn-desk").
  const primarySegment = base.split(/[\s(]/)[0] ?? base;
  const primaryTokens = primarySegment.split(/[^a-z0-9]+/).filter((part) => part.length > 0);
  return { base, compact, tokens, primaryTokens };
}

function singleTokenMatchesMulti(single: string, multi: NormalizedHostInfo): boolean {
  if (single.length < 3) return false;
  const trailing = multi.primaryTokens[multi.primaryTokens.length - 1];
  if (trailing === single) return true;
  // Matches labels like "DESK (Windows)" where the primary segment itself is the single token.
  return multi.primaryTokens.length === 1 && multi.primaryTokens[0] === single;
}

/**
 * Case-insensitive host matcher across environmentId, label, and hostname forms
 * (e.g. `tjn-desk` <-> `DESK` / `TJN-DESK`, `tjn.mpm` <-> `TJNMPM`, `tjn-serve` <-> `SERVE`).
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

/** Whether local worker load crosses the fleet offload threshold. */
export function isLocalHostBusyForFleetRouting(
  settings: Pick<AgentSettings, "fleetWorkerRoutingEnabled" | "agentMaxParallelWorkers">,
  localActiveWorkers: number,
): boolean {
  if (!settings.fleetWorkerRoutingEnabled) return false;
  const halfCapacity = Math.ceil(settings.agentMaxParallelWorkers / 2);
  return localActiveWorkers >= MIN_LOCAL_WORKERS_FOR_OFFLOAD || localActiveWorkers >= halfCapacity;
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
) {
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

export const makeFleetWorkerRouter = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const projects = yield* ProjectService.ProjectService;
  const serverEnvironment = Option.getOrUndefined(
    yield* Effect.serviceOption(ServerEnvironment.ServerEnvironment),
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

    const reachable = (yield* Effect.forEach(eligibleRows, checkPeerReachable, {
      concurrency: "unbounded",
    })).filter((peer) => peer !== null);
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

  return { recommend } as const;
});
