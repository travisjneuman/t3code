/**
 * Fork add-on(keychain-free-secrets): re-encrypts legacy keychain-protected desktop
 * connection catalogs under the fork's file key, extracted from DesktopConnectionCatalogStore.ts.
 */
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import type * as ElectronSafeStorage from "../electron/ElectronSafeStorage.ts";

export function make<DecodeError, WriteError>(
  catalogPath: string,
  safeStorage: ElectronSafeStorage.ElectronSafeStorage["Service"],
  decodeSecretBytes: (
    catalogPath: string,
    encoded: string,
  ) => Effect.Effect<Uint8Array, DecodeError>,
  writeCatalog: (catalog: string) => Effect.Effect<void, WriteError>,
) {
  return Effect.fn("desktop.connectionCatalogStore.reencryptIfNeeded")(function* (
    encodedCatalog: string,
    decrypted: Option.Option<string>,
  ) {
    const encryptedCatalog = yield* decodeSecretBytes(catalogPath, encodedCatalog);
    if (Option.isSome(decrypted) && safeStorage.needsReencryption?.(encryptedCatalog)) {
      yield* writeCatalog(decrypted.value).pipe(
        Effect.catch((error) =>
          Effect.logWarning("Could not re-encrypt the desktop connection catalog.", {
            catalogPath,
            error,
          }),
        ),
      );
    }
  });
}
