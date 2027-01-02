/**
 * Fork add-on(agent-instructions): canonical key-sorted MCP proxy helpers that keep
 * byte-0 `tools/list` schemas identical across calls and freeze deferred-proxy catalogs.
 */
import { canonicalJsonDigest } from "@t3tools/contracts/canonicalDigest";
import type { McpToolExposureMode } from "@t3tools/provider-core/server/mcpSession";
import * as HttpBody from "effect/http/HttpBody";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

export interface PrefixStableToolDescriptor {
  readonly name: string;
  readonly description?: string | undefined;
  readonly title?: string | undefined;
  readonly inputSchema?: unknown;
  readonly outputSchema?: unknown;
  readonly annotations?: unknown;
  readonly _meta?: unknown;
  readonly [key: string]: unknown;
}

export interface SortKeysOptions {
  /** Sort string-only JSON Schema `required` arrays for schema stability. */
  readonly sortSchemaRequired?: boolean | undefined;
}

export interface FrozenCatalogEntry {
  readonly tools: ReadonlyArray<PrefixStableToolDescriptor>;
  readonly digest: string;
  readonly canonicalJson: string;
  readonly frozenAt: number;
  readonly lastAccessAt: number;
  prefixBustCount: number;
}

export interface CatalogDriftReport {
  readonly drifted: boolean;
  readonly baselineDigest: string;
  readonly currentDigest: string;
  readonly prefixBustCount: number;
}

export interface PrefixStableCatalogCacheOptions {
  readonly maxSessions?: number | undefined;
  readonly ttlMs?: number | undefined;
  readonly now?: (() => number) | undefined;
}

const DEFAULT_MAX_SESSIONS = 256;
const DEFAULT_TTL_MS = 6 * 60 * 60 * 1000;

const compareAscii = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

const isPlainObject = (value: unknown): value is Record<string, unknown> => {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
};

const isStringArray = (value: unknown): value is ReadonlyArray<string> =>
  Array.isArray(value) && value.every((entry) => typeof entry === "string");

function normalizeValue(
  value: unknown,
  options: SortKeysOptions,
  ancestors: WeakSet<object>,
  parentKey?: string,
): unknown {
  if (value === null || typeof value !== "object") {
    return value;
  }
  if (ancestors.has(value)) {
    return null;
  }
  ancestors.add(value);
  try {
    if (Array.isArray(value)) {
      if (options.sortSchemaRequired === true && parentKey === "required" && isStringArray(value)) {
        return [...value].sort(compareAscii);
      }
      return value.map((item) => normalizeValue(item, options, ancestors));
    }
    if (!isPlainObject(value)) {
      return value;
    }
    const keys = Object.keys(value).sort(compareAscii);
    const sorted: Record<string, unknown> = {};
    for (const key of keys) {
      const entry = value[key];
      if (entry === undefined) continue;
      sorted[key] = normalizeValue(entry, options, ancestors, key);
    }
    return sorted;
  } finally {
    ancestors.delete(value);
  }
}

/**
 * Recursively sorts plain-object keys using locale-independent ASCII ordering
 * and drops `undefined` properties to match JSON semantics.
 */
export function sortKeysDeep<T>(value: T, options: SortKeysOptions = {}): T {
  return normalizeValue(value, options, new WeakSet<object>()) as T;
}

/** Byte-identical canonical JSON serializer with deep key sorting. */
export function canonicalJsonStringify(value: unknown, options: SortKeysOptions = {}): string {
  return JSON.stringify(sortKeysDeep(value, options)) ?? "null";
}

/** Normalizes a single MCP tool descriptor into a byte-stable object shape. */
export function canonicalizeToolDefinition<T extends PrefixStableToolDescriptor>(tool: T): T {
  return sortKeysDeep(tool, { sortSchemaRequired: true });
}

/**
 * Deterministically sorts an MCP tool catalog by ASCII tool name and deeply
 * canonicalizes every tool's schema and metadata.
 */
export function sortToolCatalog<T extends PrefixStableToolDescriptor>(
  tools: ReadonlyArray<T>,
): ReadonlyArray<T> {
  return tools
    .map((tool) => canonicalizeToolDefinition(tool))
    .sort((a, b) => compareAscii(a.name, b.name));
}

/** Deterministic digest of a canonicalized tool catalog for KV-cache drift detection. */
export function toolCatalogFingerprint(tools: ReadonlyArray<PrefixStableToolDescriptor>): string {
  return canonicalJsonDigest(sortToolCatalog(tools));
}

/**
 * In `deferred-proxy` mode (`tool_search` + `tool_call`), emitting
 * `tools/list_changed` mutates the byte-0 tool catalog and busts the prompt
 * KV cache. Keep the listed tool catalog frozen for the session instead.
 */
export function shouldSuppressListChanged(mode: McpToolExposureMode | undefined): boolean {
  return mode === "deferred-proxy";
}

export interface PrefixStableCatalogCache {
  /**
   * Returns a canonically sorted tool list. When `mode === "deferred-proxy"`
   * and `sessionId` is provided, the first catalog seen for the session is
   * frozen so later calls stay byte-identical at byte-0.
   */
  readonly stabilize: <T extends PrefixStableToolDescriptor>(
    tools: ReadonlyArray<T>,
    sessionId?: string,
    mode?: McpToolExposureMode,
  ) => ReadonlyArray<T>;
  /** Records and reports whether a fresh catalog drifted from a session's frozen baseline. */
  readonly detectDrift: (
    sessionId: string,
    tools: ReadonlyArray<PrefixStableToolDescriptor>,
  ) => CatalogDriftReport | undefined;
  readonly getFrozen: (sessionId: string) => FrozenCatalogEntry | undefined;
  readonly forgetSession: (sessionId: string) => void;
  readonly size: () => number;
}

/** Bounded LRU + TTL cache for frozen per-session MCP tool catalogs. */
export function createPrefixStableCatalogCache(
  options: PrefixStableCatalogCacheOptions = {},
): PrefixStableCatalogCache {
  const maxSessions = Math.max(1, options.maxSessions ?? DEFAULT_MAX_SESSIONS);
  const ttlMs = Math.max(1_000, options.ttlMs ?? DEFAULT_TTL_MS);
  const now = options.now ?? Date.now;
  const entries = new Map<string, FrozenCatalogEntry>();

  const pruneExpired = (timestamp: number) => {
    for (const [key, entry] of entries) {
      if (timestamp - entry.lastAccessAt >= ttlMs) {
        entries.delete(key);
      }
    }
  };

  const touch = (sessionId: string, entry: FrozenCatalogEntry, timestamp: number) => {
    entries.delete(sessionId);
    const updated: FrozenCatalogEntry = { ...entry, lastAccessAt: timestamp };
    entries.set(sessionId, updated);
    for (const oldest of entries.keys()) {
      if (entries.size <= maxSessions) break;
      entries.delete(oldest);
    }
    return updated;
  };

  const getFrozen = (sessionId: string): FrozenCatalogEntry | undefined => {
    const timestamp = now();
    const existing = entries.get(sessionId);
    if (existing === undefined) return undefined;
    if (timestamp - existing.lastAccessAt >= ttlMs) {
      entries.delete(sessionId);
      return undefined;
    }
    return touch(sessionId, existing, timestamp);
  };

  const stabilize = <T extends PrefixStableToolDescriptor>(
    tools: ReadonlyArray<T>,
    sessionId?: string,
    mode?: McpToolExposureMode,
  ): ReadonlyArray<T> => {
    const sorted = sortToolCatalog(tools);
    if (sessionId === undefined || sessionId.length === 0 || !shouldSuppressListChanged(mode)) {
      return sorted;
    }
    const timestamp = now();
    pruneExpired(timestamp);
    const existing = entries.get(sessionId);
    if (existing !== undefined && timestamp - existing.lastAccessAt < ttlMs) {
      const incomingDigest = canonicalJsonDigest(sorted);
      if (incomingDigest !== existing.digest) {
        existing.prefixBustCount += 1;
      }
      touch(sessionId, existing, timestamp);
      return existing.tools as ReadonlyArray<T>;
    }
    const canonicalJson = canonicalJsonStringify(sorted, { sortSchemaRequired: true });
    const fresh: FrozenCatalogEntry = {
      tools: sorted,
      digest: canonicalJsonDigest(sorted),
      canonicalJson,
      frozenAt: timestamp,
      lastAccessAt: timestamp,
      prefixBustCount: 0,
    };
    touch(sessionId, fresh, timestamp);
    return sorted;
  };

  const detectDrift = (
    sessionId: string,
    tools: ReadonlyArray<PrefixStableToolDescriptor>,
  ): CatalogDriftReport | undefined => {
    const existing = getFrozen(sessionId);
    if (existing === undefined) return undefined;
    const currentDigest = toolCatalogFingerprint(tools);
    const drifted = currentDigest !== existing.digest;
    if (drifted) {
      existing.prefixBustCount += 1;
    }
    return {
      drifted,
      baselineDigest: existing.digest,
      currentDigest,
      prefixBustCount: existing.prefixBustCount,
    };
  };

  return {
    stabilize,
    detectDrift,
    getFrozen,
    forgetSession: (sessionId) => {
      entries.delete(sessionId);
    },
    size: () => entries.size,
  };
}

export const defaultPrefixStableCatalogCache = createPrefixStableCatalogCache();

const textDecoder = new TextDecoder();
const textEncoder = new TextEncoder();
// UTF-8 bytes for `"tools"` so non-tools/list payloads skip TextDecoder and JSON.parse cleanly.
const TOOLS_KEY_BYTES = new Uint8Array([0x22, 0x74, 0x6f, 0x6f, 0x6c, 0x73, 0x22]);

function bytesContainToolsKey(bytes: Uint8Array): boolean {
  const needleLen = TOOLS_KEY_BYTES.length;
  if (bytes.byteLength < needleLen) return false;
  const limit = bytes.byteLength - needleLen;
  const first = TOOLS_KEY_BYTES[0]!;
  for (let i = 0; i <= limit; i += 1) {
    if (bytes[i] !== first) continue;
    let matched = true;
    for (let j = 1; j < needleLen; j += 1) {
      if (bytes[i + j] !== TOOLS_KEY_BYTES[j]) {
        matched = false;
        break;
      }
    }
    if (matched) return true;
  }
  return false;
}

const isToolDescriptor = (value: unknown): value is PrefixStableToolDescriptor =>
  isPlainObject(value) && typeof value.name === "string";

const isToolsListEnvelope = (value: unknown): boolean =>
  isPlainObject(value) &&
  isPlainObject(value.result) &&
  Array.isArray(value.result.tools) &&
  value.result.tools.every(isToolDescriptor);

function canonicalizeToolsListEnvelope(
  envelope: unknown,
  sessionId?: string,
  mode?: McpToolExposureMode,
  cache: PrefixStableCatalogCache = defaultPrefixStableCatalogCache,
): unknown {
  if (!isPlainObject(envelope)) return envelope;
  const result = envelope.result;
  if (!isPlainObject(result) || !Array.isArray(result.tools)) {
    return sortKeysDeep(envelope);
  }
  const tools = result.tools;
  if (!tools.every(isToolDescriptor)) {
    return sortKeysDeep(envelope);
  }
  const stabilized = cache.stabilize(tools, sessionId, mode);
  return sortKeysDeep(
    {
      ...envelope,
      result: {
        ...result,
        tools: stabilized,
      },
    },
    { sortSchemaRequired: true },
  );
}

/**
 * Canonicalizes a JSON-RPC `tools/list` response (or batch) into byte-identical
 * JSON with sorted tool catalogs and deep-sorted schema keys.
 */
export function canonicalizeToolsListResponse(
  payload: unknown,
  sessionId?: string,
  mode?: McpToolExposureMode,
  cache: PrefixStableCatalogCache = defaultPrefixStableCatalogCache,
): { readonly payload: unknown; readonly json: string } {
  const normalized = Array.isArray(payload)
    ? payload.map((entry) => canonicalizeToolsListEnvelope(entry, sessionId, mode, cache))
    : canonicalizeToolsListEnvelope(payload, sessionId, mode, cache);
  return {
    payload: normalized,
    json: canonicalJsonStringify(normalized, { sortSchemaRequired: true }),
  };
}

/**
 * Re-serializes a buffered JSON `tools/list` HTTP response using deep canonical
 * key sorting and per-session catalog freezing. Skips streams, non-JSON, and
 * non-`tools/list` responses before parsing or reserializing.
 */
export function canonicalizeToolsListHttpResponse(
  response: HttpServerResponse.HttpServerResponse,
  sessionId?: string,
  mode?: McpToolExposureMode,
  cache: PrefixStableCatalogCache = defaultPrefixStableCatalogCache,
): HttpServerResponse.HttpServerResponse {
  if (response.body._tag !== "Uint8Array" || response.body.body.byteLength === 0) {
    return response;
  }
  const contentType = response.body.contentType.toLowerCase();
  if (!contentType.includes("application/json")) return response;
  if (!bytesContainToolsKey(response.body.body)) return response;
  let parsed: unknown;
  try {
    parsed = JSON.parse(textDecoder.decode(response.body.body));
  } catch {
    return response;
  }
  const hasToolsList = Array.isArray(parsed)
    ? parsed.some(isToolsListEnvelope)
    : isToolsListEnvelope(parsed);
  if (!hasToolsList) return response;
  const { json } = canonicalizeToolsListResponse(parsed, sessionId, mode, cache);
  const bytes = textEncoder.encode(json);
  return HttpServerResponse.setBody(
    response,
    HttpBody.uint8Array(bytes, response.body.contentType),
  );
}
