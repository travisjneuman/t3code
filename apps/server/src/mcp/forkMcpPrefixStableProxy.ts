/**
 * Fork add-on(agent-instructions): canonical key-sorted MCP proxy helpers that keep
 * byte-0 `tools/list` schemas identical across calls and freeze deferred-proxy catalogs.
 */
import { canonicalJsonDigest } from "@t3tools/contracts/canonicalDigest";
import type { McpToolExposureMode } from "@t3tools/provider-core/server/mcpSession";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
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
const EMPTY_BYTES = new Uint8Array(0);
const MAX_BUFFERED_JSON_STREAM_BYTES = 8 * 1024 * 1024;
// UTF-8 bytes for `"tools"` so non-tools/list payloads skip TextDecoder and JSON.parse cleanly.
const TOOLS_KEY_BYTES = new Uint8Array([0x22, 0x74, 0x6f, 0x6f, 0x6c, 0x73, 0x22]);
// UTF-8 bytes for `"tools/list"` so non-tools/list gateway requests skip decoding cleanly.
const TOOLS_LIST_METHOD_BYTES = new Uint8Array([
  0x22, 0x74, 0x6f, 0x6f, 0x6c, 0x73, 0x2f, 0x6c, 0x69, 0x73, 0x74, 0x22,
]);

function bytesContainSequence(bytes: Uint8Array, needle: Uint8Array): boolean {
  const needleLen = needle.length;
  if (bytes.byteLength < needleLen) return false;
  const limit = bytes.byteLength - needleLen;
  const first = needle[0]!;
  for (let i = 0; i <= limit; i += 1) {
    if (bytes[i] !== first) continue;
    let matched = true;
    for (let j = 1; j < needleLen; j += 1) {
      if (bytes[i + j] !== needle[j]) {
        matched = false;
        break;
      }
    }
    if (matched) return true;
  }
  return false;
}

function bytesContainToolsKey(bytes: Uint8Array): boolean {
  return bytesContainSequence(bytes, TOOLS_KEY_BYTES);
}

const isToolsListRequestMessage = (value: unknown): boolean =>
  isPlainObject(value) && value.method === "tools/list";

/** Whether a raw JSON-RPC POST request body invokes `tools/list` (single or batch). */
export function isToolsListRequestBody(body: Uint8Array | undefined): boolean {
  if (body === undefined || body.byteLength === 0) return false;
  if (!bytesContainSequence(body, TOOLS_LIST_METHOD_BYTES)) return false;
  let parsed: unknown;
  try {
    parsed = JSON.parse(textDecoder.decode(body));
  } catch {
    return false;
  }
  return Array.isArray(parsed)
    ? parsed.some(isToolsListRequestMessage)
    : isToolsListRequestMessage(parsed);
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
  // `canonicalizeToolsListEnvelope` already deeply sorted every object & schema required array,
  // so serialize directly without a second `sortKeysDeep` pass.
  return {
    payload: normalized,
    json: JSON.stringify(normalized) ?? "null",
  };
}

function canonicalizeToolsListJsonBytes(
  bytes: Uint8Array,
  sessionId?: string,
  mode?: McpToolExposureMode,
  cache: PrefixStableCatalogCache = defaultPrefixStableCatalogCache,
): { readonly bytes: Uint8Array; readonly changed: boolean } {
  if (bytes.byteLength === 0 || !bytesContainToolsKey(bytes)) {
    return { bytes, changed: false };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(textDecoder.decode(bytes));
  } catch {
    return { bytes, changed: false };
  }
  const hasToolsList = Array.isArray(parsed)
    ? parsed.some(isToolsListEnvelope)
    : isToolsListEnvelope(parsed);
  if (!hasToolsList) return { bytes, changed: false };
  const { json } = canonicalizeToolsListResponse(parsed, sessionId, mode, cache);
  return { bytes: textEncoder.encode(json), changed: true };
}

function canonicalizeSseEventBlock(
  block: string,
  sessionId?: string,
  mode?: McpToolExposureMode,
  cache: PrefixStableCatalogCache = defaultPrefixStableCatalogCache,
): { readonly text: string; readonly changed: boolean } {
  if (!block.includes('"tools"') || !block.includes("data:")) {
    return { text: block, changed: false };
  }
  const eol = block.includes("\r\n") ? "\r\n" : "\n";
  const lines = block.split(/\r?\n/);
  const dataLines: Array<string> = [];
  const otherLines: Array<string> = [];
  let firstDataIndex = -1;
  for (const line of lines) {
    if (line.startsWith("data:")) {
      if (firstDataIndex === -1) firstDataIndex = otherLines.length;
      const rawValue = line.slice(5);
      dataLines.push(rawValue.startsWith(" ") ? rawValue.slice(1) : rawValue);
    } else {
      otherLines.push(line);
    }
  }
  if (dataLines.length === 0) return { text: block, changed: false };
  const payloadText = dataLines.join("\n");
  if (!payloadText.includes('"tools"')) return { text: block, changed: false };
  let parsed: unknown;
  try {
    parsed = JSON.parse(payloadText);
  } catch {
    return { text: block, changed: false };
  }
  const hasToolsList = Array.isArray(parsed)
    ? parsed.some(isToolsListEnvelope)
    : isToolsListEnvelope(parsed);
  if (!hasToolsList) return { text: block, changed: false };
  const { json } = canonicalizeToolsListResponse(parsed, sessionId, mode, cache);
  const rebuilt = [
    ...otherLines.slice(0, firstDataIndex),
    `data: ${json}`,
    ...otherLines.slice(firstDataIndex),
  ].join(eol);
  return { text: rebuilt, changed: rebuilt !== block };
}

/** Stabilizes SSE `data: {...}` `tools/list` events in a buffered event-stream string. */
export function canonicalizeSseToolsListPayload(
  payload: string,
  sessionId?: string,
  mode?: McpToolExposureMode,
  cache: PrefixStableCatalogCache = defaultPrefixStableCatalogCache,
): { readonly text: string; readonly changed: boolean } {
  if (!payload.includes('"tools"') || !payload.includes("data:")) {
    return { text: payload, changed: false };
  }
  let out = "";
  let cursor = 0;
  let changed = false;
  while (cursor < payload.length) {
    const crlfIndex = payload.indexOf("\r\n\r\n", cursor);
    const lfIndex = payload.indexOf("\n\n", cursor);
    let sepIndex = -1;
    let sepLen = 0;
    if (crlfIndex !== -1 && (lfIndex === -1 || crlfIndex < lfIndex)) {
      sepIndex = crlfIndex;
      sepLen = 4;
    } else if (lfIndex !== -1) {
      sepIndex = lfIndex;
      sepLen = 2;
    }
    if (sepIndex === -1) {
      const tail = canonicalizeSseEventBlock(payload.slice(cursor), sessionId, mode, cache);
      out += tail.text;
      if (tail.changed) changed = true;
      break;
    }
    const block = canonicalizeSseEventBlock(
      payload.slice(cursor, sepIndex),
      sessionId,
      mode,
      cache,
    );
    out += block.text + payload.slice(sepIndex, sepIndex + sepLen);
    if (block.changed) changed = true;
    cursor = sepIndex + sepLen;
  }
  return { text: out, changed };
}

function canonicalizeSseStream<E, R>(
  stream: Stream.Stream<Uint8Array, E, R>,
  sessionId?: string,
  mode?: McpToolExposureMode,
  cache: PrefixStableCatalogCache = defaultPrefixStableCatalogCache,
): Stream.Stream<Uint8Array, E, R> {
  return Stream.suspend(() => {
    const decoder = new TextDecoder();
    let pending = "";
    const flushCompleteBlocks = (
      input: string,
    ): { readonly out: string; readonly rest: string } => {
      let out = "";
      let cursor = 0;
      while (cursor < input.length) {
        const crlfIndex = input.indexOf("\r\n\r\n", cursor);
        const lfIndex = input.indexOf("\n\n", cursor);
        let sepIndex = -1;
        let sepLen = 0;
        if (crlfIndex !== -1 && (lfIndex === -1 || crlfIndex < lfIndex)) {
          sepIndex = crlfIndex;
          sepLen = 4;
        } else if (lfIndex !== -1) {
          sepIndex = lfIndex;
          sepLen = 2;
        }
        if (sepIndex === -1) break;
        const block = canonicalizeSseEventBlock(
          input.slice(cursor, sepIndex),
          sessionId,
          mode,
          cache,
        );
        out += block.text + input.slice(sepIndex, sepIndex + sepLen);
        cursor = sepIndex + sepLen;
      }
      return { out, rest: input.slice(cursor) };
    };
    const transformed = stream.pipe(
      Stream.map((chunk) => {
        pending += decoder.decode(chunk, { stream: true });
        const { out, rest } = flushCompleteBlocks(pending);
        pending = rest;
        return out.length > 0 ? textEncoder.encode(out) : EMPTY_BYTES;
      }),
      Stream.filter((bytes) => bytes.byteLength > 0),
    );
    const tail = Stream.fromEffect(
      Effect.sync(() => {
        pending += decoder.decode();
        if (pending.length === 0) return EMPTY_BYTES;
        const remaining = canonicalizeSseEventBlock(pending, sessionId, mode, cache).text;
        pending = "";
        return textEncoder.encode(remaining);
      }),
    ).pipe(Stream.filter((bytes) => bytes.byteLength > 0));
    return Stream.concat(transformed, tail);
  });
}

function canonicalizeJsonStream<E, R>(
  stream: Stream.Stream<Uint8Array, E, R>,
  sessionId?: string,
  mode?: McpToolExposureMode,
  cache: PrefixStableCatalogCache = defaultPrefixStableCatalogCache,
): Stream.Stream<Uint8Array, E, R> {
  return Stream.unwrap(
    Stream.runCollect(stream).pipe(
      Effect.map((chunks) => {
        const list = Array.from(chunks);
        let total = 0;
        for (const chunk of list) total += chunk.byteLength;
        if (total === 0) return Stream.empty;
        if (total > MAX_BUFFERED_JSON_STREAM_BYTES) {
          return Stream.fromIterable(list);
        }
        const combined = new Uint8Array(total);
        let offset = 0;
        for (const chunk of list) {
          combined.set(chunk, offset);
          offset += chunk.byteLength;
        }
        const { bytes } = canonicalizeToolsListJsonBytes(combined, sessionId, mode, cache);
        return Stream.succeed(bytes);
      }),
    ),
  );
}

/**
 * Re-serializes JSON or SSE `tools/list` HTTP responses (buffered or streamed) using
 * deep canonical key sorting and per-session catalog freezing.
 */
export function canonicalizeToolsListHttpResponse(
  response: HttpServerResponse.HttpServerResponse,
  sessionId?: string,
  mode?: McpToolExposureMode,
  cache: PrefixStableCatalogCache = defaultPrefixStableCatalogCache,
): HttpServerResponse.HttpServerResponse {
  if (response.body._tag === "Uint8Array") {
    if (response.body.body.byteLength === 0) return response;
    const contentType = response.body.contentType.toLowerCase();
    if (contentType.includes("application/json")) {
      const { bytes, changed } = canonicalizeToolsListJsonBytes(
        response.body.body,
        sessionId,
        mode,
        cache,
      );
      if (!changed) return response;
      return HttpServerResponse.setBody(
        response,
        HttpBody.uint8Array(bytes, response.body.contentType),
      );
    }
    if (contentType.includes("text/event-stream")) {
      if (!bytesContainToolsKey(response.body.body)) return response;
      const { text, changed } = canonicalizeSseToolsListPayload(
        textDecoder.decode(response.body.body),
        sessionId,
        mode,
        cache,
      );
      if (!changed) return response;
      return HttpServerResponse.setBody(
        response,
        HttpBody.uint8Array(textEncoder.encode(text), response.body.contentType),
      );
    }
    return response;
  }
  if (response.body._tag === "Stream") {
    const contentType = response.body.contentType.toLowerCase();
    if (contentType.includes("text/event-stream")) {
      return HttpServerResponse.setBody(
        response,
        HttpBody.stream(
          canonicalizeSseStream(response.body.stream, sessionId, mode, cache),
          response.body.contentType,
        ),
      );
    }
    if (contentType.includes("application/json")) {
      return HttpServerResponse.setBody(
        response,
        HttpBody.stream(
          canonicalizeJsonStream(response.body.stream, sessionId, mode, cache),
          response.body.contentType,
        ),
      );
    }
  }
  return response;
}
