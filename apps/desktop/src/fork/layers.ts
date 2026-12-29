// Fork add-on layers that main.ts merges into the upstream desktop runtime.
import * as DesktopUpdates from "../updates/DesktopUpdates.ts";
// fork-addons:begin
import * as Layer from "effect/Layer"; // Fork add-on(host-releases)
import * as ForkDesktopUpdates from "../updates/ForkDesktopUpdates.ts"; // Fork add-on(upstream-sync)
import * as HostReleasePublisher from "../updates/HostReleasePublisher.ts"; // Fork add-on(host-releases)
// fork-addons:end

/** Replaces DesktopUpdates.layer. The host-release publisher follows the source updater's builds. */
export const updates = DesktopUpdates.layer.pipe(
  // fork-addons:begin
  () => ForkDesktopUpdates.layer, // Fork add-on(upstream-sync)
  (layer) => HostReleasePublisher.layer.pipe(Layer.provideMerge(layer)), // Fork add-on(host-releases)
  // fork-addons:end
);
