/**
 * The fork's composer banners, added in ChatView through this one hook: the
 * running-elsewhere warning for continued external sessions. Fork add-on.
 *
 * @module forkComposerBanners
 */
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";

import type { ComposerBannerStackItem } from "./components/chat/ComposerBannerStack";
// fork-addons:begin
import { useRunningElsewhereBanner } from "./external-sessions/RunningElsewhereBanner"; // Fork add-on(other-agents)
import { useForkTeleportBanner } from "./fork-chat/forkTeleportBannerState"; // Fork add-on(agent-instructions)
// fork-addons:end

export function useForkComposerBanners(
  items: ReadonlyArray<ComposerBannerStackItem>,
  _environmentId: EnvironmentId,
  _threadId: ThreadId,
): ReadonlyArray<ComposerBannerStackItem> {
  let result = items;
  // fork-addons:begin
  result = useRunningElsewhereBanner(result, _environmentId, _threadId); // Fork add-on(other-agents)
  result = useForkTeleportBanner(result, _environmentId, _threadId); // Fork add-on(agent-instructions)
  // fork-addons:end
  return result;
}
