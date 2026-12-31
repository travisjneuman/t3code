/**
 * Fork add-on(serve-efficiency): IndexedDB thread and VCS refs cache TTL expiry and
 * per-environment row-cap pruning, extracted from connection/storage.ts.
 */
import type { ConnectionTransientError } from "@t3tools/client-runtime/connection";
import {
  Persistence,
  decodeOrDiscardOrchestrationCache,
  decodeStoredThreadSnapshot,
  storedThreadIsOlderThan,
  type makeThreadCacheWriteOrder,
} from "@t3tools/client-runtime/platform";
import { EnvironmentId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import { VcsListRefsResult } from "@t3tools/contracts/git";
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
const ForkStoredVcsRefs = Schema.Struct({
  schemaVersion: Schema.Literal(1),
  environmentId: EnvironmentId,
  cwd: Schema.String,
  refs: VcsListRefsResult,
  updatedAt: Schema.optionalKey(Schema.Number),
});
const ForkStoredVcsRefsJson = Schema.fromJsonString(ForkStoredVcsRefs);
const decodeForkStoredVcsRefs = Schema.decodeUnknownEffect(ForkStoredVcsRefsJson);
const encodeForkStoredVcsRefs = Schema.encodeEffect(ForkStoredVcsRefsJson);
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

function threadCacheKey(environmentId: EnvironmentId, threadId: ThreadId) {
  return `${environmentId}:${threadId}`;
}

function vcsRefsCacheKey(environmentId: EnvironmentId, cwd: string) {
  return `${environmentId}:${cwd}`;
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
type EnvironmentCacheStoreService = typeof Persistence.EnvironmentCacheStore.Service;

export interface ForkCacheStoreDeps<
  DB,
  PackedThread extends { readonly head: string; readonly gzip: Uint8Array<ArrayBuffer> },
  EncodeError = never,
> {
  readonly database: DB;
  readonly withDatabase: <A>(
    database: DB,
    use: (opened: IDBDatabase) => Effect.Effect<A, ConnectionTransientError>,
  ) => Effect.Effect<A, ConnectionTransientError>;
  readonly readDatabaseValue: (
    database: DB,
    storeName: string,
    key: IDBValidKey,
  ) => Effect.Effect<unknown, ConnectionTransientError>;
  readonly removeDatabaseValue: (
    database: DB,
    storeName: string,
    key: IDBValidKey,
  ) => Effect.Effect<void, ConnectionTransientError>;
  readonly catalogError: (
    operation: StorageCatalogOperation,
    cause: unknown,
  ) => ConnectionTransientError;
  readonly catalogFailure: (
    operation: StorageCatalogOperation,
    cause: DOMException | null,
    fallback: string,
  ) => Effect.Effect<never, ConnectionTransientError>;
  readonly persistenceError: (
    operation: "load-thread" | "save-thread" | "load-vcs-refs" | "save-vcs-refs",
    cause: unknown,
  ) => Persistence.ConnectionPersistenceError;
  readonly encodeStoredThreadSnapshot: (stored: {
    readonly environmentId: EnvironmentId;
    readonly threadId: ThreadId;
    readonly snapshot: Parameters<EnvironmentCacheStoreService["saveThread"]>[1];
  }) => Effect.Effect<Option.Option<PackedThread>, EncodeError>;
  readonly unpackThread: (
    gzip: Uint8Array<ArrayBuffer>,
  ) => Effect.Effect<string, Persistence.ConnectionPersistenceError>;
  readonly isPackedThread: (value: unknown) => value is PackedThread;
  readonly threadWriteOrder: ReturnType<typeof makeThreadCacheWriteOrder>;
}

/** Wraps EnvironmentCacheStore thread & VCS ref methods with TTL expiry and row-cap pruning. */
export function wrapCacheStore<
  DB,
  PackedThread extends { readonly head: string; readonly gzip: Uint8Array<ArrayBuffer> },
  EncodeError,
>(
  base: EnvironmentCacheStoreService,
  deps: ForkCacheStoreDeps<DB, PackedThread, EncodeError>,
): EnvironmentCacheStoreService {
  const {
    database,
    withDatabase,
    readDatabaseValue,
    removeDatabaseValue,
    catalogError,
    catalogFailure,
    persistenceError,
    encodeStoredThreadSnapshot,
    unpackThread,
    isPackedThread,
    threadWriteOrder,
  } = deps;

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

  function replaceAndPruneDatabaseValueOnConnection(
    opened: IDBDatabase,
    storeName: string,
    key: IDBValidKey,
    value: unknown,
    replaces: (stored: unknown) => boolean,
    onWritten: (store: IDBObjectStore) => void,
  ) {
    return Effect.callback<boolean, ConnectionTransientError>((resume) => {
      try {
        const transaction = opened.transaction(storeName, "readwrite");
        const store = transaction.objectStore(storeName);
        let wrote = false;
        transaction.addEventListener("abort", () => {
          resume(catalogFailure("write", transaction.error, msg("Unknown IndexedDB write error")));
        });
        transaction.addEventListener("complete", () => {
          resume(Effect.succeed(wrote));
        });
        const read = store.get(key);
        read.addEventListener("success", () => {
          if (!replaces(read.result)) return;
          store.put(value, key);
          wrote = true;
          onWritten(store);
        });
      } catch (cause) {
        resume(Effect.fail(catalogError("write", cause)));
      }
    }).pipe(Effect.withSpan("web.connectionStorage.replaceDatabaseValue"));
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
          removeExpiredValueOnConnection(
            opened,
            THREAD_STORE_NAME,
            threadCacheKey(environmentId, threadId),
          ),
        );
        return undefined;
      }
    }
    return raw;
  });

  const savePrunedThread = Effect.fn("web.connectionStorage.savePrunedThread")(function* (
    environmentId: EnvironmentId,
    key: IDBValidKey,
    payload: PackedThread,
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
    payload: PackedThread,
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
          removeExpiredValueOnConnection(
            opened,
            VCS_REFS_STORE_NAME,
            vcsRefsCacheKey(environmentId, cwd),
          ),
        );
        return Option.none<R>();
      }
    }
    return Option.some(stored.refs);
  });

  const savePrunedVcsRefs = Effect.fn("web.connectionStorage.savePrunedVcsRefs")(function* (
    environmentId: EnvironmentId,
    cwd: string,
    encoded: string,
    now: number,
  ) {
    yield* withDatabase(database, (opened) =>
      writeAndPruneDatabaseValueOnConnection(
        opened,
        VCS_REFS_STORE_NAME,
        vcsRefsCacheKey(environmentId, cwd),
        encoded,
        environmentId,
        now,
        VCS_REFS_PRUNE_OPTIONS,
      ),
    );
  });

  return Persistence.EnvironmentCacheStore.of({
    ...base,
    loadThread: Effect.fn("Persistence.EnvironmentCacheStore.loadThread")(
      function (environmentId, threadId) {
        return readDatabaseValue(
          database,
          THREAD_STORE_NAME,
          threadCacheKey(environmentId, threadId),
        ).pipe(
          Effect.flatMap((raw) => expireThread(raw, environmentId, threadId)),
          Effect.flatMap((raw) => {
            if (typeof raw !== "string" && !isPackedThread(raw)) {
              return Effect.succeedNone;
            }
            return decodeOrDiscardOrchestrationCache(
              (typeof raw === "string" ? Effect.succeed(raw) : unpackThread(raw.gzip)).pipe(
                Effect.flatMap(decodeStoredThreadSnapshot),
                Effect.mapError((cause) => persistenceError("load-thread", cause)),
                Effect.map((stored) =>
                  stored.environmentId === environmentId && stored.threadId === threadId
                    ? Option.some(stored.snapshot)
                    : Option.none(),
                ),
              ),
              removeDatabaseValue(
                database,
                THREAD_STORE_NAME,
                threadCacheKey(environmentId, threadId),
              ),
            );
          }),
          Effect.mapError((cause) => persistenceError("load-thread", cause)),
        );
      },
    ),
    saveThread: Effect.fn("storage.saveThread")(
      function* (environmentId, snapshot) {
        const threadId = snapshot.projection.thread.id;
        const key = threadCacheKey(environmentId, threadId);
        yield* threadWriteOrder.save(environmentId, threadId, (isLatest) =>
          Effect.gen(function* () {
            const encoded = yield* encodeStoredThreadSnapshot({
              environmentId,
              threadId,
              snapshot,
            }).pipe(Effect.mapError((cause) => persistenceError("save-thread", cause)));
            if (!isLatest()) return;
            yield* Option.match(encoded, {
              onNone: () => removeDatabaseValue(database, THREAD_STORE_NAME, key),
              onSome: (payload) => savePrunedThread(environmentId, key, payload),
            });
          }),
        );
      },
      Effect.mapError((cause) =>
        cause._tag === "ConnectionPersistenceError"
          ? cause
          : persistenceError("save-thread", cause),
      ),
    ),
    saveThreadIfNewer: Effect.fn("storage.saveThreadIfNewer")(
      function* (environmentId, snapshot, wanted) {
        if (!wanted()) return false;
        const threadId = snapshot.projection.thread.id;
        const encoded = yield* encodeStoredThreadSnapshot({
          environmentId,
          threadId,
          snapshot,
        }).pipe(Effect.mapError((cause) => persistenceError("save-thread", cause)));
        if (Option.isNone(encoded)) return false;
        const stamped = yield* stampThread(encoded.value, environmentId);
        return yield* withDatabase(database, (opened) =>
          replaceAndPruneDatabaseValueOnConnection(
            opened,
            THREAD_STORE_NAME,
            threadCacheKey(environmentId, threadId),
            stamped.value,
            (stored) =>
              wanted() &&
              storedThreadIsOlderThan(isPackedThread(stored) ? stored.head : stored, snapshot),
            stamped.onWritten,
          ),
        );
      },
      Effect.mapError((cause) =>
        cause._tag === "ConnectionPersistenceError"
          ? cause
          : persistenceError("save-thread", cause),
      ),
    ),
    loadVcsRefs: Effect.fn("Persistence.EnvironmentCacheStore.loadVcsRefs")(
      function (environmentId, cwd) {
        return readDatabaseValue(
          database,
          VCS_REFS_STORE_NAME,
          vcsRefsCacheKey(environmentId, cwd),
        ).pipe(
          Effect.flatMap((raw) => {
            if (typeof raw !== "string") {
              return Effect.succeedNone;
            }
            return decodeForkStoredVcsRefs(raw).pipe(
              Effect.mapError((cause) => persistenceError("load-vcs-refs", cause)),
              Effect.flatMap((stored) => resolveVcsRefs(stored, environmentId, cwd)),
            );
          }),
          Effect.mapError((cause) =>
            cause._tag === "ConnectionPersistenceError"
              ? cause
              : persistenceError("load-vcs-refs", cause),
          ),
        );
      },
    ),
    saveVcsRefs: Effect.fn("storage.saveVcsRefs")(
      function* (environmentId, cwd, refs) {
        const now = yield* Clock.currentTimeMillis;
        const encoded = yield* encodeForkStoredVcsRefs({
          schemaVersion: 1,
          environmentId,
          cwd,
          refs,
          updatedAt: now,
        }).pipe(Effect.mapError((cause) => persistenceError("save-vcs-refs", cause)));
        yield* savePrunedVcsRefs(environmentId, cwd, encoded, now);
      },
      Effect.mapError((cause) =>
        cause._tag === "ConnectionPersistenceError"
          ? cause
          : persistenceError("save-vcs-refs", cause),
      ),
    ),
  });
}
