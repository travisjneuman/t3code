/**
 * Fork extensions for ChatView.tsx (Hermes presentation, external-session banners, session details).
 * Fork add-on: core (bridges hermes, other-agents, session-details).
 *
 * @module ForkChatViewExtensions
 */
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerSettings } from "@t3tools/contracts/settings";

import {
  ComposerBannerStack,
  type ComposerBannerStackItem,
} from "../components/chat/ComposerBannerStack";
import { useForkComposerBanners } from "../forkComposerBanners";
import { forkThreadDetailsProps } from "./ForkChatViewHooks";
import { resolveHermesChatPresentation } from "./hermesChatPresentation";

/** Computes Hermes presentation overrides and combined BranchToolbar / ThreadDetails props for ChatView. */
export function resolveForkChatPresentation(
  selectedProvider: ProviderDriverKind,
  instanceId: ProviderInstanceId | null,
  multipleModelsSelected: boolean,
  settings: Pick<ServerSettings, "providerInstances">,
  environments: Parameters<typeof resolveHermesChatPresentation>[4],
) {
  const { hermesAgent, hermesFixedRunLocation } = resolveHermesChatPresentation(
    selectedProvider,
    instanceId,
    multipleModelsSelected,
    settings,
    environments,
  );
  const isHermes = hermesAgent !== null;
  return {
    hermesAgent,
    isHermes,
    headerProject: <T,>(activeProject: T | null | undefined): T | null =>
      isHermes ? null : (activeProject ?? null),
    branchToolbarProps: (workspaceModesOffered: boolean, isGitRepo: boolean) => ({
      showGitControls: workspaceModesOffered && !isHermes,
      showBranchControls: isGitRepo && !isHermes,
      fixedRunLocation: hermesFixedRunLocation,
    }),
    threadDetailsProps: (input: Parameters<typeof forkThreadDetailsProps>[0]) => ({
      ...forkThreadDetailsProps(input),
      ...(hermesAgent ? { hermesMachine: hermesAgent.machine } : {}),
    }),
  };
}

/** Merges fork composer banners and resolves inline vs detached hero banner rendering. */
export function useForkChatBanners(
  composerBannerItems: ReadonlyArray<ComposerBannerStackItem>,
  environmentId: EnvironmentId,
  threadId: ThreadId,
  isDraftHeroState: boolean,
  emptyBannerItems: ReadonlyArray<ComposerBannerStackItem>,
) {
  const bannerStack = useForkComposerBanners(composerBannerItems, environmentId, threadId);
  return {
    inlineItems: isDraftHeroState || bannerStack.length === 0 ? emptyBannerItems : bannerStack,
    detachedBanner:
      isDraftHeroState && bannerStack.length > 0 ? (
        <div className="absolute inset-x-0 top-full flex flex-col gap-1 pt-4 [@media(max-height:34rem)]:static">
          <ComposerBannerStack items={bannerStack} detached />
        </div>
      ) : null,
  };
}
