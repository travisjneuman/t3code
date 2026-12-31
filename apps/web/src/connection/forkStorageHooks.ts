/**
 * Fork add-on(serve-efficiency): IndexedDB thread and VCS refs cache TTL expiry and
 * per-environment row-cap pruning, extracted from connection/storage.ts.
 */
import type { ConnectionTransientError } from "@t3tools/client-runtime/connection";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { msg } from "gt-react";

const THREAD_STORE_NAME = "thread";
const VCS_REFS_STORE_NAME = "vcs-refs";
const THREAD_MAX_ROWS = 100;
const THREAD_MAX_AGE_MS = 30 * 24 * 60 * 60_000;
const THREAD_PRUNE_BATCH_ROWS = 16;
const VCS_REFS_MAX_ROWS = 64;
const VCS_REFS_MAX_AGE_MS = 30 * 24 * 60 * 60_000;
const VCS_REFS_PRUNE_BATCH_ROWS = 16;

const isRowBatch = Schema.is(Schema.Struct({ rows: Schema.Number }));
const isPackedThreadWithTimestamp = Schema.is(
  Schema.Struct({
    head: Schema.String,
    gzip: Schema.instanceOf(Uint8Array<ArrayBuffer>),
    updatedAt: Schema.optionalKey(Schema.Number),
  }),
);
const decodeVcsRefsUpdatedAt = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ updatedAt: Schema.Number })),
);

interface EnvironmentStorePruneOptions {
  readonly maxRows: number;
  readonly maxAgeMs: number;
  readonly batchRows: number;
  readonly readUpdatedAt: (value: unknown) => number | undefined;
}

function environmentPruneBatchKey(environmentId: EnvironmentId) {
  return `${environmentId}:\0batch`;
}

function extractVcsRefsUpdatedAt(raw: unknown): number | undefined {
  if (typeof raw !== "string") return undefined;
  const decoded = decodeVcsRefsUpdatedAt(raw);
  return Option.isSome(decoded) ? decoded.value.updatedAt : undefined;
}

const THREAD_PRUNE_OPTIONS: EnvironmentStorePruneOptions = {
  maxRows: THREAD_MAX_ROWS,
  maxAgeMs: THREAD_MAX_AGE_MS,
  batchRows: THREAD_PRUNE_BATCH_ROWS,
  readUpdatedAt: (value) => (isPackedThreadWithTimestamp(value) ? value.updatedAt : undefined),
};

const VCS_REFS_PRUNE_OPTIONS: EnvironmentStorePruneOptions = {
  maxRows: VCS_REFS_MAX_ROWS,
  maxAgeMs: VCS_REFS_MAX_AGE_MS,
  batchRows: VCS_REFS_PRUNE_BATCH_ROWS,
  readUpdatedAt: extractVcsRefsUpdatedAt,
};

function scheduleEnvironmentStorePrune(
  store: IDBObjectStore,
  environmentId: EnvironmentId,
  now: number,
  options: EnvironmentStorePruneOptions,
): void {
  const batchKey = environmentPruneBatchKey(environmentId);
  const batchRequest = store.get(batchKey);
  batchRequest.addEventListener("success", () => {
    const batch: unknown = batchRequest.result;
    const rows = (isRowBatch(batch) ? batch.rows : 0) + 1;
    if (isRowBatch(batch) && rows < options.batchRows) {
      store.put({ rows }, batchKey);
      return;
    }
    store.put({ rows: 0 }, batchKey);
    const entries: Array<{ readonly key: IDBValidKey; readonly updatedAt: number | undefined }> =
      [];
    const range = IDBKeyRange.bound(`${environmentId}:`, `${environmentId}:\uffff`);
    const cursorRequest = store.openCursor(range);
    cursorRequest.addEventListener("success", () => {
      const cursor = cursorRequest.result;
      if (cursor !== null) {
        if (cursor.key !== batchKey) {
          entries.push({ key: cursor.key, updatedAt: options.readUpdatedAt(cursor.value) });
        }
        cursor.continue();
        return;
      }
      const cutoff = now - options.maxAgeMs;
      const fresh: Array<{ readonly key: IDBValidKey; readonly updatedAt: number | undefined }> =
        [];
      for (const entry of entries) {
        if (entry.updatedAt !== undefined && entry.updatedAt < cutoff) {
          store.delete(entry.key);
        } else {
          fresh.push(entry);
        }
      }
      if (fresh.length <= options.maxRows) return;
      fresh.sort((left, right) => (right.updatedAt ?? 0) - (left.updatedAt ?? 0));
      for (let index = options.maxRows; index < fresh.length; index++) {
        const evicted = fresh[index];
        if (evicted !== undefined) store.delete(evicted.key);
      }
    });
  });
}

type StorageCatalogOperation = "write" | "remove";

export function make<DB>(
  database: DB,
  withDatabase: <A>(
    database: DB,
    use: (opened: IDBDatabase) => Effect.Effect<A, ConnectionTransientError>,
  ) => Effect.Effect<A, ConnectionTransientError>,
  catalogError: (operation: StorageCatalogOperation, cause: unknown) => ConnectionTransientError,
  catalogFailure: (
    operation: StorageCatalogOperation,
    cause: DOMException | null,
    fallback: string,
  ) => Effect.Effect<never, ConnectionTransientError>,
) {
  function writeAndPruneDatabaseValueOnConnection(
    opened: IDBDatabase,
    storeName: string,
    key: IDBValidKey,
    value: unknown,
    environmentId: EnvironmentId,
    now: number,
    options: EnvironmentStorePruneOptions,
  ) {
    return Effect.callback<void, ConnectionTransientError>((resume) => {
      try {
        const transaction = opened.transaction(storeName, "readwrite");
        transaction.addEventListener("abort", () => {
          resume(catalogFailure("write", transaction.error, msg("Unknown IndexedDB write error")));
        });
        transaction.addEventListener("complete", () => {
          resume(Effect.void);
        });
        const store = transaction.objectStore(storeName);
        store.put(value, key);
        scheduleEnvironmentStorePrune(store, environmentId, now, options);
      } catch (cause) {
        resume(Effect.fail(catalogError("write", cause)));
      }
    }).pipe(Effect.withSpan("web.connectionStorage.writeAndPruneDatabaseValue"));
  }

  function removeExpiredValueOnConnection(
    opened: IDBDatabase,
    storeName: string,
    key: IDBValidKey,
  ) {
    return Effect.callback<void, ConnectionTransientError>((resume) => {
      try {
        const transaction = opened.transaction(storeName, "readwrite");
        transaction.addEventListener("abort", () => {
          resume(
            catalogFailure("remove", transaction.error, msg("Unknown IndexedDB remove error")),
          );
        });
        transaction.addEventListener("complete", () => {
          resume(Effect.void);
        });
        transaction.objectStore(storeName).delete(key);
      } catch (cause) {
        resume(Effect.fail(catalogError("remove", cause)));
      }
    }).pipe(Effect.withSpan("web.connectionStorage.removeDatabaseValue"));
  }

  const expireThread = Effect.fn("web.connectionStorage.expireThread")(function* (
    raw: unknown,
    environmentId: EnvironmentId,
    threadId: ThreadId,
  ) {
    if (isPackedThreadWithTimestamp(raw) && raw.updatedAt !== undefined) {
      const now = yield* Clock.currentTimeMillis;
      if (raw.updatedAt < now - THREAD_MAX_AGE_MS) {
        yield* withDatabase(database, (opened) =>
          removeExpiredValueOnConnection(opened, THREAD_STORE_NAME, `${environmentId}:${threadId}`),
        );
        return undefined;
      }
    }
    return raw;
  });

  const saveThread = Effect.fn("web.connectionStorage.savePrunedThread")(function* (
    environmentId: EnvironmentId,
    key: IDBValidKey,
    payload: { readonly head: string; readonly gzip: Uint8Array<ArrayBuffer> },
  ) {
    const now = yield* Clock.currentTimeMillis;
    yield* withDatabase(database, (opened) =>
      writeAndPruneDatabaseValueOnConnection(
        opened,
        THREAD_STORE_NAME,
        key,
        { ...payload, updatedAt: now },
        environmentId,
        now,
        THREAD_PRUNE_OPTIONS,
      ),
    );
  });

  const stampThread = Effect.fn("web.connectionStorage.stampThread")(function* (
    payload: { readonly head: string; readonly gzip: Uint8Array<ArrayBuffer> },
    environmentId: EnvironmentId,
  ) {
    const now = yield* Clock.currentTimeMillis;
    return {
      value: { ...payload, updatedAt: now },
      onWritten: (store: IDBObjectStore) =>
        scheduleEnvironmentStorePrune(store, environmentId, now, THREAD_PRUNE_OPTIONS),
    };
  });

  const resolveVcsRefs = Effect.fn("web.connectionStorage.resolveVcsRefs")(function* <R>(
    stored: {
      readonly environmentId: EnvironmentId;
      readonly cwd: string;
      readonly refs: R;
      readonly updatedAt?: number | undefined;
    },
    environmentId: EnvironmentId,
    cwd: string,
  ) {
    if (stored.environmentId !== environmentId || stored.cwd !== cwd) {
      return Option.none<R>();
    }
    if (stored.updatedAt !== undefined) {
      const now = yield* Clock.currentTimeMillis;
      if (stored.updatedAt < now - VCS_REFS_MAX_AGE_MS) {
        yield* withDatabase(database, (opened) =>
          removeExpiredValueOnConnection(opened, VCS_REFS_STORE_NAME, `${environmentId}:${cwd}`),
        );
        return Option.none<R>();
      }
    }
    return Option.some(stored.refs);
  });

  const saveVcsRefs = Effect.fn("web.connectionStorage.savePrunedVcsRefs")(function* (
    environmentId: EnvironmentId,
    cwd: string,
    encoded: string,
    now: number,
  ) {
    yield* withDatabase(database, (opened) =>
      writeAndPruneDatabaseValueOnConnection(
        opened,
        VCS_REFS_STORE_NAME,
        `${environmentId}:${cwd}`,
        encoded,
        environmentId,
        now,
        VCS_REFS_PRUNE_OPTIONS,
      ),
    );
  });

  return {
    expireThread,
    saveThread,
    stampThread,
    resolveVcsRefs,
    saveVcsRefs,
  };
}
