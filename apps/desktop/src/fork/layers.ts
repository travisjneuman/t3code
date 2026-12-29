// Fork add-on layers that main.ts merges into the upstream desktop runtime.
import * as Layer from "effect/Layer";

import * as ForkDesktopUpdates from "../updates/ForkDesktopUpdates.ts";
import * as HostReleasePublisher from "../updates/HostReleasePublisher.ts";

/** Replaces DesktopUpdates.layer. The host-release publisher follows the source updater's builds. */
export const updates = HostReleasePublisher.layer.pipe( // Fork add-on(host-releases)
  Layer.provideMerge(ForkDesktopUpdates.layer), // Fork add-on(upstream-sync)
);
