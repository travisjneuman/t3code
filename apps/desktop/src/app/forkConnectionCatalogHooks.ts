/**
 * Fork add-on(keychain-free-secrets): defers keychain probes on empty legacy
 * registries and re-encrypts legacy catalogs under the fork's file key.
 */
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import type * as ElectronSafeStorage from "../electron/ElectronSafeStorage.ts";

/** Skip the keychain probe when there are no legacy environments to migrate. */
export const canMigrateLegacyRecords = Effect.fnUntraced(function* <E, R>(
  records: ReadonlyArray<unknown>,
  encryptionAvailable: Effect.Effect<boolean, E, R>,
): Effect.fn.Return<boolean, E, R> {
  if (records.length === 0) return false;
  return yield* encryptionAvailable;
});

export function wrapDecryptDocument<
  TDocument extends { readonly document: { readonly encryptedCatalog: string } },
  DecryptError,
  DecodeError,
  WriteError,
>(input: {
  readonly catalogPath: string;
  readonly safeStorage: ElectronSafeStorage.ElectronSafeStorage["Service"];
  readonly decodeSecretBytes: (
    catalogPath: string,
    encoded: string,
  ) => Effect.Effect<Uint8Array, DecodeError>;
  readonly decryptDocument: (
    snapshot: TDocument,
  ) => Effect.Effect<Option.Option<string>, DecryptError>;
  readonly writeCatalog: (catalog: string) => Effect.Effect<void, WriteError>;
}) {
  const reencryptIfNeeded = Effect.fn("desktop.connectionCatalogStore.reencryptIfNeeded")(
    function* (encodedCatalog: string, decrypted: Option.Option<string>) {
      const encryptedCatalog = yield* input.decodeSecretBytes(input.catalogPath, encodedCatalog);
      if (Option.isSome(decrypted) && input.safeStorage.needsReencryption?.(encryptedCatalog)) {
        yield* input.writeCatalog(decrypted.value).pipe(
          Effect.catch((error) =>
            Effect.logWarning("Could not re-encrypt the desktop connection catalog.", {
              catalogPath: input.catalogPath,
              error,
            }),
          ),
        );
      }
    },
  );
  return (snapshot: TDocument) =>
    input
      .decryptDocument(snapshot)
      .pipe(
        Effect.tap((decrypted) => reencryptIfNeeded(snapshot.document.encryptedCatalog, decrypted)),
      );
}
