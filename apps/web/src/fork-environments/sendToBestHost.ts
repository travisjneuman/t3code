/**
 * One-click "Send to best host" thread menu action using fleet routing preferences,
 * matching project/checkout, and lowest active thread load. Fork add-on: fleet-worker-routing.
 */
import { connectionCatalogDisplayUrl } from "@t3tools/client-runtime/connection";
import {
  threadRuntimeCanArchive,
  threadRuntimeIsActive,
  type EnvironmentProject,
} from "@t3tools/client-runtime/state/models";
import { threadCanStartHandoff } from "@t3tools/client-runtime/state/peerLinks";
import {
  executeAtomQuery,
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { ContextMenuItem } from "@t3tools/contracts/ipc";
import type { ThreadHandoffOption } from "@t3tools/contracts/rpc";
import { getMessages, mSource, msg } from "gt-react";

import { stackedThreadToast, toastManager } from "../components/ui/toast";
import type { MessageResolver } from "../i18n/messages";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { readProjects, readThreadShell, readThreadShells } from "../state/entities";
import { readPrimaryEnvironmentId } from "../state/environments";
import { environmentPresentations, environmentSummaries } from "../state/presentation";
import {
  openThreadHandoffDialog,
  readCanMoveThreads,
  threadHandoffEnvironment,
} from "../state/threadHandoff";

export type SendToBestHostMenuId = "send-to-best-host";

export const isSendToBestHostMenuId = (value: string | null): value is SendToBestHostMenuId =>
  value === "send-to-best-host";

const DNS_SUFFIX_PATTERN =
  /(?:\.[^.]+\.ts\.net|\.ts\.net|\.home\.arpa|\.local|\.lan|\.home|\.internal)$/i;

interface NormalizedHostInfo {
  readonly base: string;
  readonly compact: string;
  readonly tokens: ReadonlyArray<string>;
  readonly primaryTokens: ReadonlyArray<string>;
}

function normalizeHostInfo(raw: string): NormalizedHostInfo | null {
  const trimmed = raw
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, "");
  if (trimmed.length === 0) return null;
  const base = trimmed.replace(DNS_SUFFIX_PATTERN, "");
  const compact = base.replace(/[^a-z0-9]/g, "");
  if (compact.length === 0) return null;
  const tokens = base.split(/[^a-z0-9]+/).filter((part) => part.length > 0);
  const primarySegment = base.split(/[\s(]/)[0] ?? base;
  const primaryTokens = primarySegment.split(/[^a-z0-9]+/).filter((part) => part.length > 0);
  return { base, compact, tokens, primaryTokens };
}

function singleTokenMatchesMulti(single: string, multi: NormalizedHostInfo): boolean {
  if (single.length < 3) return false;
  const trailing = multi.primaryTokens[multi.primaryTokens.length - 1];
  if (trailing === single) return true;
  return multi.primaryTokens.length === 1 && multi.primaryTokens[0] === single;
}

function matchesHostPattern(candidate: string, pattern: string): boolean {
  const left = normalizeHostInfo(candidate);
  const right = normalizeHostInfo(pattern);
  if (left === null || right === null) return false;
  if (left.base === right.base) return true;
  if (left.compact.length >= 2 && left.compact === right.compact) return true;
  if (
    left.primaryTokens.length >= 2 &&
    right.primaryTokens.length >= 2 &&
    left.primaryTokens.length === right.primaryTokens.length &&
    left.primaryTokens.every((token, index) => token === right.primaryTokens[index])
  ) {
    return true;
  }
  if (left.tokens.length === 1 && right.tokens.length >= 2) {
    return singleTokenMatchesMulti(left.tokens[0]!, right);
  }
  if (right.tokens.length === 1 && left.tokens.length >= 2) {
    return singleTokenMatchesMulti(right.tokens[0]!, left);
  }
  return false;
}

function isHostInList(
  identifiers: ReadonlyArray<string | null | undefined>,
  patterns: ReadonlyArray<string>,
): boolean {
  if (patterns.length === 0) return false;
  for (const identifier of identifiers) {
    if (identifier === null || identifier === undefined || identifier.trim().length === 0) {
      continue;
    }
    if (patterns.some((pattern) => matchesHostPattern(identifier, pattern))) {
      return true;
    }
  }
  return false;
}

function preferredHostRank(
  identifiers: ReadonlyArray<string | null | undefined>,
  preferredHosts: ReadonlyArray<string>,
): number {
  if (preferredHosts.length === 0) return Number.POSITIVE_INFINITY;
  for (let index = 0; index < preferredHosts.length; index += 1) {
    const pattern = preferredHosts[index]!;
    if (pattern.trim().length === 0) continue;
    for (const identifier of identifiers) {
      if (identifier === null || identifier === undefined || identifier.trim().length === 0) {
        continue;
      }
      if (matchesHostPattern(identifier, pattern)) {
        return index;
      }
    }
  }
  return Number.POSITIVE_INFINITY;
}

function hostnameFromUrl(rawUrl: string | null | undefined): string | null {
  if (!rawUrl) return null;
  try {
    const parsed = new URL(rawUrl);
    return parsed.hostname.length > 0 ? parsed.hostname : null;
  } catch {
    return null;
  }
}

function workspaceBasename(workspaceRoot: string): string {
  const normalized = workspaceRoot.replace(/[\\/]+$/, "");
  const parts = normalized.split(/[\\/]/);
  return (parts[parts.length - 1] ?? "").trim().toLowerCase();
}

function projectsMatch(source: EnvironmentProject, candidate: EnvironmentProject): boolean {
  if (candidate.archivedAt !== null) return false;
  if (source.linkKey && candidate.linkKey && source.linkKey === candidate.linkKey) {
    return true;
  }
  const sourceRepoKey = source.repositoryIdentity?.canonicalKey?.trim().toLowerCase();
  const candidateRepoKey = candidate.repositoryIdentity?.canonicalKey?.trim().toLowerCase();
  if (sourceRepoKey && candidateRepoKey) {
    return sourceRepoKey === candidateRepoKey;
  }
  if (!source.isScratch && !candidate.isScratch && !sourceRepoKey && !candidateRepoKey) {
    const sourceBase = workspaceBasename(source.workspaceRoot);
    const candidateBase = workspaceBasename(candidate.workspaceRoot);
    if (sourceBase.length > 0 && sourceBase === candidateBase) {
      return true;
    }
  }
  return false;
}

function readFleetRoutingPreferences(sourceEnvironmentId: EnvironmentId): {
  readonly preferredHosts: ReadonlyArray<string>;
  readonly avoidHosts: ReadonlyArray<string>;
} {
  const configs = appAtomRegistry.get(environmentPresentations.serverConfigsAtom);
  const primaryId = readPrimaryEnvironmentId();
  const settings =
    configs.get(sourceEnvironmentId)?.settings ??
    (primaryId === null ? undefined : configs.get(primaryId)?.settings);
  return {
    preferredHosts: settings?.fleetWorkerPreferredHosts ?? [],
    avoidHosts: settings?.fleetWorkerAvoidHosts ?? [],
  };
}

function readActiveWorkingThreadsByEnvironment(): ReadonlyMap<EnvironmentId, number> {
  const counts = new Map<EnvironmentId, number>();
  for (const shell of readThreadShells()) {
    if (shell.archivedAt !== null || shell.handoff?.state === "departed") continue;
    if (!threadRuntimeIsActive(shell.runtime)) continue;
    counts.set(shell.environmentId, (counts.get(shell.environmentId) ?? 0) + 1);
  }
  return counts;
}

function readHostIdentifiers(
  environmentId: EnvironmentId,
  fallbackLabel?: string,
): {
  readonly label: string;
  readonly identifiers: ReadonlyArray<string>;
} {
  const presentation = appAtomRegistry
    .get(environmentPresentations.presentationsAtom)
    .get(environmentId);
  const serverConfig = appAtomRegistry
    .get(environmentPresentations.serverConfigsAtom)
    .get(environmentId);
  const label =
    presentation?.entry.target.label ??
    serverConfig?.environment.label ??
    fallbackLabel ??
    environmentId;

  const identifiers: Array<string> = [environmentId, label];
  if (serverConfig?.environment.label && serverConfig.environment.label !== label) {
    identifiers.push(serverConfig.environment.label);
  }
  if (fallbackLabel && fallbackLabel !== label) {
    identifiers.push(fallbackLabel);
  }
  const displayHostname = hostnameFromUrl(
    presentation ? connectionCatalogDisplayUrl(presentation.entry) : null,
  );
  if (displayHostname !== null) {
    identifiers.push(displayHostname);
  }
  for (const endpoint of serverConfig?.directEndpoints ?? []) {
    const endpointHost = hostnameFromUrl(endpoint.httpBaseUrl);
    if (endpointHost !== null) {
      identifiers.push(endpointHost);
    }
  }
  return { label, identifiers };
}

interface BestHostCandidate {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly hasMatchingProject: boolean;
  readonly matchedProjectId: ProjectId | null;
  readonly activeWorkingThreads: number;
  readonly preferredRank: number;
}

function compareBestHostCandidates(left: BestHostCandidate, right: BestHostCandidate): number {
  if (left.hasMatchingProject !== right.hasMatchingProject) {
    return left.hasMatchingProject ? -1 : 1;
  }
  if (left.activeWorkingThreads !== right.activeWorkingThreads) {
    return left.activeWorkingThreads - right.activeWorkingThreads;
  }
  if (left.preferredRank !== right.preferredRank) {
    return left.preferredRank - right.preferredRank;
  }
  return left.label.localeCompare(right.label);
}

function findMatchingProjectOnEnvironment(
  sourceEnvironmentId: EnvironmentId,
  sourceProjectId: ProjectId,
  targetEnvironmentId: EnvironmentId,
): EnvironmentProject | null {
  const projects = readProjects();
  const sourceProject = projects.find(
    (project) => project.environmentId === sourceEnvironmentId && project.id === sourceProjectId,
  );
  if (!sourceProject) return null;
  return (
    projects.find(
      (project) =>
        project.environmentId === targetEnvironmentId && projectsMatch(sourceProject, project),
    ) ?? null
  );
}

function rankConnectedTargetHosts(
  sourceEnvironmentId: EnvironmentId,
  sourceProjectId: ProjectId,
): ReadonlyArray<BestHostCandidate> {
  const connectedIds = appAtomRegistry.get(environmentSummaries.connectedEnvironmentIdsAtom);
  if (connectedIds.length < 2) return [];

  const { preferredHosts, avoidHosts } = readFleetRoutingPreferences(sourceEnvironmentId);
  const activeByEnv = readActiveWorkingThreadsByEnvironment();

  const candidates: Array<BestHostCandidate> = [];
  for (const environmentId of connectedIds) {
    if (environmentId === sourceEnvironmentId) continue;
    const { label, identifiers } = readHostIdentifiers(environmentId);
    if (isHostInList(identifiers, avoidHosts)) continue;
    const matchedProject = findMatchingProjectOnEnvironment(
      sourceEnvironmentId,
      sourceProjectId,
      environmentId,
    );
    candidates.push({
      environmentId,
      label,
      hasMatchingProject: matchedProject !== null,
      matchedProjectId: matchedProject?.id ?? null,
      activeWorkingThreads: activeByEnv.get(environmentId) ?? 0,
      preferredRank: preferredHostRank(identifiers, preferredHosts),
    });
  }

  return candidates.toSorted(compareBestHostCandidates);
}

function pickBestReadyHandoffOption(
  threadRef: ScopedThreadRef,
  sourceProjectId: ProjectId | null,
  options: ReadonlyArray<ThreadHandoffOption>,
): ThreadHandoffOption | null {
  const connectedSet = new Set(
    appAtomRegistry.get(environmentSummaries.connectedEnvironmentIdsAtom),
  );
  const { preferredHosts, avoidHosts } = readFleetRoutingPreferences(threadRef.environmentId);
  const activeByEnv = readActiveWorkingThreadsByEnvironment();

  const eligible = options.filter((option) => {
    if (option.environmentId === threadRef.environmentId) return false;
    if (option.reason !== null) return false;
    const { identifiers } = readHostIdentifiers(option.environmentId, option.label);
    return !isHostInList(identifiers, avoidHosts);
  });
  if (eligible.length === 0) return null;

  const connectedEligible = eligible.filter((option) => connectedSet.has(option.environmentId));
  const pool = connectedEligible.length > 0 ? connectedEligible : eligible;

  const ranked = pool
    .map((option) => {
      const { identifiers } = readHostIdentifiers(option.environmentId, option.label);
      const clientMatch =
        sourceProjectId === null
          ? null
          : findMatchingProjectOnEnvironment(
              threadRef.environmentId,
              sourceProjectId,
              option.environmentId,
            );
      const score: BestHostCandidate = {
        environmentId: option.environmentId,
        label: option.label,
        hasMatchingProject: option.projectId !== null || clientMatch !== null,
        matchedProjectId: option.projectId ?? clientMatch?.id ?? null,
        activeWorkingThreads: activeByEnv.get(option.environmentId) ?? 0,
        preferredRank: preferredHostRank(identifiers, preferredHosts),
      };
      return { option, score };
    })
    .toSorted((left, right) => compareBestHostCandidates(left.score, right.score));

  return ranked[0]?.option ?? null;
}

interface ThreadMenuInput {
  readonly id: ThreadId;
  readonly environmentId: EnvironmentId;
}

/**
 * Adds one-click "Send to best host" right after "Continue on another machine…"
 * (or "Hand off") whenever at least two environments are connected and the thread
 * can be handed off.
 */
export const withSendToBestHostMenuItem = <T extends string>(
  items: ReadonlyArray<ContextMenuItem<T>>,
  thread: ThreadMenuInput,
  resolve: MessageResolver = mSource,
): ReadonlyArray<ContextMenuItem<T | SendToBestHostMenuId>> => {
  const connectedIds = appAtomRegistry.get(environmentSummaries.connectedEnvironmentIdsAtom);
  if (connectedIds.length < 2) return items;

  const shell = readThreadShell({ environmentId: thread.environmentId, threadId: thread.id });
  if (shell === null || shell.archivedAt !== null) return items;
  if (!threadCanStartHandoff(shell.handoff) || !readCanMoveThreads(thread.environmentId)) {
    return items;
  }

  const bestCandidate = rankConnectedTargetHosts(thread.environmentId, shell.projectId)[0];
  if (bestCandidate === undefined) return items;

  const isRunning = !threadRuntimeCanArchive(shell.runtime);
  const item: ContextMenuItem<SendToBestHostMenuId> = {
    id: "send-to-best-host",
    label: resolve(msg`Send to best host (${{ host: bestCandidate.label }})`),
    icon: "monitor-up",
    disabled: isRunning,
  };

  const continueIndex = items.findIndex((entry) => entry.id === "continue-elsewhere");
  if (continueIndex !== -1) {
    return [...items.slice(0, continueIndex + 1), item, ...items.slice(continueIndex + 1)];
  }
  const handOffIndex = items.findIndex((entry) => entry.id === "hand-off");
  if (handOffIndex !== -1) {
    return [...items.slice(0, handOffIndex + 1), item, ...items.slice(handOffIndex + 1)];
  }
  const copyIndex = items.findIndex((entry) => entry.id === "copy-thread");
  if (copyIndex !== -1) {
    return [...items.slice(0, copyIndex), item, ...items.slice(copyIndex)];
  }
  return [...items, item];
};

/**
 * Queries live handoff options, picks the highest-ranked ready non-avoided host,
 * and starts the handoff directly. Falls back to the standard handoff dialog when
 * project selection or peer linking is required.
 */
export const sendThreadToBestHost = async (threadRef: ScopedThreadRef): Promise<void> => {
  const shell = readThreadShell(threadRef);
  const optionsResult = await executeAtomQuery(
    appAtomRegistry,
    threadHandoffEnvironment.options({
      environmentId: threadRef.environmentId,
      input: { threadId: threadRef.threadId },
    }),
    { reportFailure: false },
  );

  if (optionsResult._tag === "Failure") {
    if (isAtomCommandInterrupted(optionsResult)) return;
    const error = squashAtomCommandFailure(optionsResult);
    const m = await getMessages();
    toastManager.add(
      stackedThreadToast({
        type: "error",
        title: m(msg("Could not check linked hosts")),
        ...(error instanceof Error ? { description: error.message } : {}),
      }),
    );
    openThreadHandoffDialog(threadRef);
    return;
  }

  const bestOption = pickBestReadyHandoffOption(
    threadRef,
    shell?.projectId ?? null,
    optionsResult.value.options,
  );

  if (bestOption === null) {
    const m = await getMessages();
    toastManager.add({
      type: "info",
      title: m(msg("Select a destination host")),
      description: m(
        msg(
          "No linked host could accept this thread automatically; pick or link a destination below.",
        ),
      ),
    });
    openThreadHandoffDialog(threadRef);
    return;
  }

  const startResult = await runAtomCommand(
    appAtomRegistry,
    threadHandoffEnvironment.start,
    {
      environmentId: threadRef.environmentId,
      input: {
        threadId: threadRef.threadId,
        environmentId: bestOption.environmentId,
        ...(bestOption.projectId === null ? {} : { projectId: bestOption.projectId }),
      },
    },
    { reportFailure: false },
  );

  if (startResult._tag === "Failure") {
    if (isAtomCommandInterrupted(startResult)) return;
    const error = squashAtomCommandFailure(startResult);
    const m = await getMessages();
    toastManager.add(
      stackedThreadToast({
        type: "error",
        title: m(msg`Could not move thread to ${{ host: bestOption.label }}`),
        ...(error instanceof Error ? { description: error.message } : {}),
      }),
    );
    return;
  }

  const m = await getMessages();
  toastManager.add({
    type: "success",
    title: m(msg`Moving thread to ${{ host: bestOption.label }}`),
    description: m(msg("Conversation and workspace changes are transferring now.")),
  });
};
