/** Fork add-on(provider-runtime-updates): managed runtime state and installs; see the .logic file. */
import { useAtomValue } from "@effect/atom-react";
import type {
  ProviderUpdateRun,
  updateProvidersOn,
} from "@t3tools/client-runtime/provider-update-all";
import type { AtomCommandResult } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, type ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ProviderInstallState } from "@t3tools/contracts/providerSetup";
import { AsyncResult, Atom } from "effect/reactivity";

import { appAtomRegistry } from "~/rpc/atomRegistry";
import { environmentAtomList, environmentIdsKey } from "~/state/environmentAtomList";
import { serverEnvironment } from "~/state/server";
import { useAtomCommand } from "~/state/use-atom-command";
import { runtimeNeedsInstall, TERMINAL_INSTALL_PHASES } from "./providerRuntimeUpdates.logic";

const ANTIGRAVITY_DRIVER = ProviderDriverKind.make("antigravity");

// A runtime download is a few hundred MB; past this the run reports it unfinished, not hung.
const RUNTIME_INSTALL_TIMEOUT_MS = 15 * 60_000;

export function providerInstallStateAtom(
  environmentId: EnvironmentId,
  instanceId: ProviderInstanceId,
) {
  return serverEnvironment.providerInstallState({ environmentId, input: { instanceId } });
}

// Watching install state also runs the server's throttled latest-release lookup, so only
// enabled managed instances are watched. Joined ids keep unchanged pushes from re-rendering.
const environmentRuntimeInstallsAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get): string => {
    const settings = get(serverEnvironment.settingsValueAtom(environmentId));
    const providers = get(serverEnvironment.providersValueAtom(environmentId));
    if (!settings || !providers) return "";
    return providers
      .filter(
        (live) =>
          live.driver === ANTIGRAVITY_DRIVER && live.enabled && live.setup?.canInstall === true,
      )
      .filter((live) =>
        runtimeNeedsInstall({
          instance: settings.providerInstances?.[live.instanceId] ?? { driver: live.driver },
          live,
          install: AsyncResult.getOrElse(
            get(providerInstallStateAtom(environmentId, live.instanceId)),
            () => null,
          ),
        }),
      )
      .map((live) => live.instanceId)
      .join("\n");
  }).pipe(Atom.withLabel(`web-provider-runtime-installs:${environmentId}`)),
);

/** Per environment, newline-joined instance ids whose managed runtime needs installing. */
const providerRuntimeInstallsAtom = environmentAtomList(
  "web-provider-runtime-installs",
  environmentRuntimeInstallsAtom,
);

function waitForRuntimeInstall(
  environmentId: EnvironmentId,
  instanceId: ProviderInstanceId,
  operationId: string,
): Promise<ProviderInstallState | null> {
  return new Promise((resolve) => {
    let done = false;
    let stop: (() => void) | null = null;
    const finish = (state: ProviderInstallState | null) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      stop?.();
      resolve(state);
    };
    const timer = setTimeout(() => finish(null), RUNTIME_INSTALL_TIMEOUT_MS);
    const unsubscribe = appAtomRegistry.subscribe(
      providerInstallStateAtom(environmentId, instanceId),
      (result) => {
        const state = AsyncResult.getOrElse(result, () => null);
        if (state?.operationId === operationId && TERMINAL_INSTALL_PHASES.has(state.phase)) {
          finish(state);
        }
      },
      { immediate: true },
    );
    if (done) unsubscribe();
    else stop = unsubscribe;
  });
}

type StartInstall = (args: {
  readonly environmentId: EnvironmentId;
  readonly input: { readonly instanceId: ProviderInstanceId };
}) => Promise<AtomCommandResult<ProviderInstallState, unknown>>;

/**
 * Starts the install and resolves once it finishes, so a server restart cannot cut it off. The
 * result reads like a provider update's, so Update all reports both the same way.
 */
async function runRuntimeInstall(
  startInstall: StartInstall,
  environmentId: EnvironmentId,
  instanceId: ProviderInstanceId,
): Promise<ProviderUpdateRun["result"]> {
  const live = appAtomRegistry
    .get(serverEnvironment.providersValueAtom(environmentId))
    ?.find((provider) => provider.instanceId === instanceId);
  const result = await startInstall({ environmentId, input: { instanceId } });
  if (result._tag === "Failure") return AsyncResult.failure(result.cause);
  const started = result.value;
  const final =
    TERMINAL_INSTALL_PHASES.has(started.phase) || started.operationId === null
      ? started
      : await waitForRuntimeInstall(environmentId, instanceId, started.operationId);
  const succeeded = final?.phase === "succeeded";
  return AsyncResult.success({
    providers: live
      ? [
          {
            ...live,
            updateState: {
              status: succeeded ? "succeeded" : "failed",
              startedAt: null,
              finishedAt: null,
              message: succeeded ? null : (final?.message ?? null),
              output: null,
            },
          },
        ]
      : [],
  });
}

type UpdateProvider = Parameters<typeof updateProvidersOn>[1];

/** The managed runtimes Update all installs besides its version updates. */
export function useRuntimeInstalls(environmentIds: ReadonlyArray<EnvironmentId>) {
  const installs = useAtomValue(providerRuntimeInstallsAtom(environmentIdsKey(environmentIds)));
  const startInstall = useAtomCommand(serverEnvironment.startProviderInstall, {
    reportFailure: false,
  });
  const instanceIds = (environmentId: EnvironmentId) =>
    (installs[environmentIds.indexOf(environmentId)] ?? "")
      .split("\n")
      .filter(Boolean) as ProviderInstanceId[];
  return {
    candidates: (environmentId: EnvironmentId) =>
      instanceIds(environmentId).map((instanceId) => ({ driver: ANTIGRAVITY_DRIVER, instanceId })),
    withInstalls:
      (updateProvider: UpdateProvider): UpdateProvider =>
      (target) =>
        instanceIds(target.environmentId).includes(target.input.instanceId)
          ? runRuntimeInstall(startInstall, target.environmentId, target.input.instanceId)
          : updateProvider(target),
  };
}
