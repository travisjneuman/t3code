// Fork add-on layers that main.ts merges into the upstream desktop runtime.
import * as Layer from "effect/Layer";
import * as ElectronSafeStorage from "../electron/ElectronSafeStorage.ts";
import * as DesktopUpdates from "../updates/DesktopUpdates.ts";
// fork-addons:begin
import * as ForkFileSafeStorage from "./fileSafeStorage.ts"; // Fork add-on(keychain-free-secrets)
import * as ForkDesktopUpdates from "../updates/ForkDesktopUpdates.ts"; // Fork add-on(upstream-sync)
import * as HostReleasePublisher from "../updates/HostReleasePublisher.ts"; // Fork add-on(host-releases)
// fork-addons:end

/** Replaces ElectronSafeStorage.layer when keychain-free-secrets is enabled. */
export const safeStorage = Layer.effect(
  ElectronSafeStorage.ElectronSafeStorage,
  ElectronSafeStorage.make,
).pipe(
  // fork-addons:begin
  () => ForkFileSafeStorage.layer, // Fork add-on(keychain-free-secrets)
  // fork-addons:end
);

/** Replaces DesktopUpdates.layer. The host-release publisher follows the source updater's builds. */
export const updates = DesktopUpdates.layer.pipe(
  // fork-addons:begin
  () => ForkDesktopUpdates.layer, // Fork add-on(upstream-sync)
  (layer) => HostReleasePublisher.layer.pipe(Layer.provideMerge(layer)), // Fork add-on(host-releases)
  // fork-addons:end
);
