/**
 * Fork extensions for ChatView.tsx (Hermes presentation, external-session banners, session details).
 * Fork add-on: core (bridges hermes, other-agents, session-details).
 *
 * @module ForkChatViewExtensions
 */
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerSettings } from "@t3tools/contracts/settings";

import type { ComposerBannerStackItem } from "../components/chat/ComposerBannerStack";
import { useForkComposerBanners } from "../forkComposerBanners";
import { forkThreadDetailsProps } from "./ForkChatViewHooks";
import { resolveHermesChatPresentation } from "./hermesChatPresentation";

const EMPTY_FORK_BANNERS: ReadonlyArray<ComposerBannerStackItem> = [];

/** Resolves Hermes presentation, fork composer banners, and ThreadDetails / BranchToolbar props. */
export function useForkChatView(input: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly selectedProvider: ProviderDriverKind;
  readonly instanceId: ProviderInstanceId | null;
  readonly multipleModelsSelected: boolean;
  readonly settings: Pick<ServerSettings, "providerInstances">;
  readonly environments: Parameters<typeof resolveHermesChatPresentation>[4];
}) {
  const extraBanners = useForkComposerBanners(
    EMPTY_FORK_BANNERS,
    input.environmentId,
    input.threadId,
  );
  const { hermesAgent, hermesFixedRunLocation } = resolveHermesChatPresentation(
    input.selectedProvider,
    input.instanceId,
    input.multipleModelsSelected,
    input.settings,
    input.environments,
  );
  const isHermes = hermesAgent !== null;
  return {
    extraBanners,
    hermesAgent,
    isHermes,
    headerProject: <T,>(activeProject: T | null | undefined): T | null =>
      isHermes ? null : (activeProject ?? null),
    branchToolbarProps: (workspaceModesOffered: boolean, isGitRepo: boolean) => ({
      showGitControls: workspaceModesOffered && !isHermes,
      showBranchControls: isGitRepo && !isHermes,
      fixedRunLocation: hermesFixedRunLocation,
    }),
    threadDetailsProps: (details: Parameters<typeof forkThreadDetailsProps>[0]) => ({
      ...forkThreadDetailsProps(details),
      ...(hermesAgent ? { hermesMachine: hermesAgent.machine } : {}),
    }),
  };
}
