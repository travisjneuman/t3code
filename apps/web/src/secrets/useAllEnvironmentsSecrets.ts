/**
 * Fan-out secret provider mutations across every connected environment when
 * "All environments" is selected in Settings -> Secrets.
 * Fork add-on: all-environments-secrets.
 */
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { SecretProviderId } from "@t3tools/contracts/secretReference";
import {
  requiredScopesForServerSettingsPatch,
  type SecretProviderConfig,
  type ServerSettingsPatch,
} from "@t3tools/contracts/settings";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { msg, useMessages } from "gt-react";
import { useCallback, useMemo, useState } from "react";

import { toastManager } from "../components/ui/toast";
import { appAtomRegistry } from "../rpc/atomRegistry";
import type { EnvironmentPresentation } from "../state/environments";
import { serverEnvironment } from "../state/server";
import { environmentSession, readEnvironmentScope } from "../state/session";

export type SecretFanOutHostStatus = "saved" | "skipped" | "denied" | "failed";

export interface SecretFanOutHostResult {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly status: SecretFanOutHostStatus;
  readonly detail?: string;
}

export interface SecretFanOutSummary {
  readonly action: "save" | "remove";
  readonly providerLabel: string;
  readonly results: ReadonlyArray<SecretFanOutHostResult>;
}

export interface AllEnvironmentsSecretProviderEntry {
  readonly id: SecretProviderId;
  readonly config: SecretProviderConfig;
  readonly presentOn: ReadonlyArray<EnvironmentPresentation>;
  readonly missingOn: ReadonlyArray<EnvironmentPresentation>;
}

function mayWritePatch(
  environmentId: EnvironmentId,
  patch: ServerSettingsPatch,
): boolean {
  const session = appAtomRegistry.get(environmentSession.sessionStateAtom(environmentId));
  if (session._tag === "Initial") return true;
  return requiredScopesForServerSettingsPatch(patch).every((scope) =>
    readEnvironmentScope(environmentId, scope),
  );
}

export function useAllEnvironmentsSecrets(
  connectedEnvironments: ReadonlyArray<EnvironmentPresentation>,
) {
  const m = useMessages();
  const [isBusy, setIsBusy] = useState(false);
  const [lastFanOut, setLastFanOut] = useState<SecretFanOutSummary | null>(null);

  const eligibleEnvironments = useMemo(
    () =>
      connectedEnvironments.filter(
        (environment) =>
          environment.connection.phase === "connected" &&
          environment.serverConfig !== null &&
          environment.serverConfig.secretProviderSettings === true,
      ),
    [connectedEnvironments],
  );

  const unsupportedEnvironments = useMemo(
    () =>
      connectedEnvironments.filter(
        (environment) =>
          environment.connection.phase === "connected" &&
          environment.serverConfig !== null &&
          environment.serverConfig.secretProviderSettings !== true,
      ),
    [connectedEnvironments],
  );

  const entries = useMemo<ReadonlyArray<AllEnvironmentsSecretProviderEntry>>(() => {
    const byId = new Map<
      SecretProviderId,
      { config: SecretProviderConfig; presentOn: EnvironmentPresentation[] }
    >();
    for (const environment of eligibleEnvironments) {
      const providers = environment.serverConfig?.settings.secretProviders ?? {};
      for (const [rawId, config] of Object.entries(providers) as Array<
        [SecretProviderId, SecretProviderConfig]
      >) {
        const existing = byId.get(rawId);
        if (existing) {
          existing.presentOn.push(environment);
        } else {
          byId.set(rawId, { config, presentOn: [environment] });
        }
      }
    }
    return [...byId.entries()].map(([id, { config, presentOn }]) => {
      const presentIds = new Set(presentOn.map((env) => env.environmentId));
      const missingOn = eligibleEnvironments.filter((env) => !presentIds.has(env.environmentId));
      return { id, config, presentOn, missingOn };
    });
  }, [eligibleEnvironments]);

  const existingIds = useMemo(() => new Set<string>(entries.map((entry) => entry.id)), [entries]);

  const fanOutPatch = useCallback(
    async (
      action: "save" | "remove",
      providerLabel: string,
      patch: ServerSettingsPatch,
    ): Promise<SecretFanOutSummary> => {
      setIsBusy(true);
      try {
        const results = await Promise.all(
          connectedEnvironments.map(async (environment): Promise<SecretFanOutHostResult> => {
            if (environment.serverConfig?.secretProviderSettings !== true) {
              return {
                environmentId: environment.environmentId,
                label: environment.label,
                status: "skipped",
                detail: "Update T3 Code on this host to manage secret providers.",
              };
            }
            if (!mayWritePatch(environment.environmentId, patch)) {
              return {
                environmentId: environment.environmentId,
                label: environment.label,
                status: "denied",
                detail: "Connection lacks permission to change secret providers.",
              };
            }
            const result = await runAtomCommand(
              appAtomRegistry,
              serverEnvironment.updateSettings,
              { environmentId: environment.environmentId, input: { patch } },
              { reportFailure: false },
            );
            if (AsyncResult.isSuccess(result)) {
              return {
                environmentId: environment.environmentId,
                label: environment.label,
                status: "saved",
              };
            }
            if (isAtomCommandInterrupted(result)) {
              return {
                environmentId: environment.environmentId,
                label: environment.label,
                status: "failed",
                detail: "Save interrupted.",
              };
            }
            const error = squashAtomCommandFailure(result);
            return {
              environmentId: environment.environmentId,
              label: environment.label,
              status: "failed",
              detail:
                (error instanceof Error ? thrownErrorMessage(error, m) : null) ??
                "The save failed.",
            };
          }),
        );

        const summary: SecretFanOutSummary = { action, providerLabel, results };
        setLastFanOut(summary);

        const savedCount = results.filter((entry) => entry.status === "saved").length;
        const problems = results.filter((entry) => entry.status !== "saved");
        const verb = action === "save" ? "Saved" : "Removed";
        if (problems.length === 0) {
          toastManager.add({
            type: "success",
            title: `${verb} ${providerLabel}`,
            description: `Applied to ${savedCount} connected ${savedCount === 1 ? "environment" : "environments"}.`,
          });
        } else {
          const problemSummary = problems
            .map((entry) => `${entry.label} (${entry.status}${entry.detail ? `: ${entry.detail}` : ""})`)
            .join("; ");
          toastManager.add({
            type: savedCount > 0 ? "warning" : "error",
            title: `${verb} ${providerLabel} on ${savedCount} of ${results.length} environments`,
            description: problemSummary || m(msg("Some environments could not be updated.")),
          });
        }

        return summary;
      } finally {
        setIsBusy(false);
      }
    },
    [connectedEnvironments, m],
  );

  const saveSecretProvider = useCallback(
    (id: SecretProviderId, config: SecretProviderConfig) =>
      fanOutPatch("save", config.label, { secretProviders: { [id]: config } }),
    [fanOutPatch],
  );

  const removeSecretProvider = useCallback(
    (id: SecretProviderId, label: string) =>
      fanOutPatch("remove", label, { secretProviders: { [id]: null } }),
    [fanOutPatch],
  );

  const clearLastFanOut = useCallback(() => setLastFanOut(null), []);

  return {
    eligibleEnvironments,
    unsupportedEnvironments,
    entries,
    existingIds,
    isBusy,
    lastFanOut,
    saveSecretProvider,
    removeSecretProvider,
    clearLastFanOut,
  };
}
