/**
 * The fork's composer banners, added in ChatView through this one hook: the
 * running-elsewhere warning for continued external sessions. Fork add-on.
 *
 * @module forkComposerBanners
 */
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";

import type { ComposerBannerStackItem } from "./components/chat/ComposerBannerStack";
import { useRunningElsewhereBanner } from "./external-sessions/RunningElsewhereBanner";

export function useForkComposerBanners(
  items: ReadonlyArray<ComposerBannerStackItem>,
  environmentId: EnvironmentId,
  threadId: ThreadId,
): ReadonlyArray<ComposerBannerStackItem> {
  return useRunningElsewhereBanner(items, environmentId, threadId);
}
