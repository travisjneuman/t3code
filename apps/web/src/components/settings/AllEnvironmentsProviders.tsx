/**
 * Fork add-on(all-environments-providers): Settings → Providers with "All environments" selected
 * edits one lead environment and mirrors each change to every other connected environment that
 * has the same provider instance with the same driver.
 */
import { useAtomValue } from "@effect/atom-react";
import { backgroundActivityOverrideSettings } from "@t3tools/client-runtime/provider-advanced";
import {
  buildProviderInstanceOverridePatch,
  withProviderEnabled,
} from "@t3tools/client-runtime/provider-instance-settings";
import { getProviderVersionLabel } from "@t3tools/client-runtime/provider-status";
import { canUpdateProvider, isProviderUpdateActive } from "@t3tools/client-runtime/provider-update";
import {
  AuthOrchestrationReadScope,
  AuthProvidersManageScope,
  AuthSettingsWriteScope,
} from "@t3tools/contracts/auth";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type {
  ProviderDriverKind,
  ProviderInstanceConfig,
  ProviderInstanceId,
} from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import {
  type ServerSettings,
  type ServerSettingsPatch,
  resolveProviderInstanceEnabled,
} from "@t3tools/contracts/settings";
import {
  type AtomCommandResult,
  isAtomCommandInterrupted,
} from "@t3tools/client-runtime/state/runtime";
import { resolveServerBackgroundActivitySettings } from "@t3tools/shared/backgroundActivitySettings";
import { resolveModelPreferences } from "@t3tools/shared/serverSettings";
import type * as Duration from "effect/Duration";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { getMessages, msg, T, useGT, Var } from "gt-react";
import { createContext, use, type ReactNode } from "react";

import { getClientSettings, prepareModelPreferencesPatch } from "../../hooks/useSettings";
import { useQueuedProviderUpdate } from "../../maintenance-queue/useQueuedUpdate";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { serverEnvironment } from "../../state/server";
import { environmentSession, readEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { providerInstallStateAtom } from "../providerRuntimeUpdates";
import { isRuntimeInstallActive, runtimeNeedsInstall } from "../providerRuntimeUpdates.logic";
import { ensureLocalApi } from "../../localApi";
import { Button } from "../ui/button";
import { toastManager } from "../ui/toast";
import { ProviderAuthenticationSection } from "./ProviderAuthenticationSection";
import { readProviderAuthCallbackMode } from "./providerSignInRouting";
import { SettingsRow } from "./settingsLayout";

export interface ProviderMirrorTarget {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly projectIds: readonly ProjectId[];
}

// Paths, launch arguments, credentials and env vars belong to one machine.
const HOST_SPECIFIC_KEYS: ReadonlySet<string> = new Set([
  "environment",
  "binaryPath",
  "homePath",
  "shadowHomePath",
  "launchArgs",
  "apiKey",
  "executablePath",
  "cwd",
]);

type PlainRecord = Readonly<Record<string, unknown>>;

function asRecord(value: unknown): PlainRecord {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as PlainRecord)
    : {};
}

function same(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

function changedKeys(previous: PlainRecord, next: PlainRecord): string[] {
  return [...new Set([...Object.keys(previous), ...Object.keys(next)])].filter(
    (key) => !HOST_SPECIFIC_KEYS.has(key) && !same(previous[key], next[key]),
  );
}

function applyChanges(base: PlainRecord, previous: PlainRecord, next: PlainRecord): PlainRecord {
  const result: Record<string, unknown> = { ...base };
  for (const key of changedKeys(previous, next)) {
    if (next[key] === undefined) delete result[key];
    else result[key] = next[key];
  }
  return result;
}

/** Applies only what the user changed on the lead, keeping the target's machine-specific values. */
function mirrorInstanceConfig(
  target: ProviderInstanceConfig,
  previous: ProviderInstanceConfig,
  next: ProviderInstanceConfig,
): ProviderInstanceConfig | null {
  const { config: previousConfig, ...previousTop } = previous;
  const { config: nextConfig, ...nextTop } = next;
  const { config: targetConfig, ...targetTop } = target;
  const topChanges = changedKeys(previousTop, nextTop);
  const configChanges = changedKeys(asRecord(previousConfig), asRecord(nextConfig));
  const config =
    configChanges.length > 0
      ? applyChanges(asRecord(targetConfig), asRecord(previousConfig), asRecord(nextConfig))
      : targetConfig;
  const base = {
    ...applyChanges(targetTop, previousTop, nextTop),
    ...(config === undefined ? {} : { config }),
    driver: target.driver,
  } as ProviderInstanceConfig;
  const previousEnabled = resolveProviderInstanceEnabled(previous);
  const nextEnabled = resolveProviderInstanceEnabled(next);
  const toggledOn =
    nextEnabled && (!previousEnabled || (previous.enabled !== true && next.enabled === true));
  const toggledOff = !nextEnabled && previousEnabled;
  const hasMirroredChanges = topChanges.length > 0 || configChanges.length > 0;
  // Always write explicit `enabled: true` when toggling On or mirroring an enabled provider so
  // remote hosts never leave `enabled` omitted/undefined or keep a stale `config.enabled: false`.
  const result =
    toggledOn || (nextEnabled && hasMirroredChanges && base.enabled !== false)
      ? withProviderEnabled(base, true)
      : toggledOff
        ? withProviderEnabled(base, false)
        : base;
  return same(result, target) ? null : result;
}

// A cold session has no grants yet; the server still authorizes the request.
function mayUse(environmentId: EnvironmentId, scope: Parameters<typeof readEnvironmentScope>[1]) {
  const session = appAtomRegistry.get(environmentSession.sessionStateAtom(environmentId));
  return session._tag === "Initial" || readEnvironmentScope(environmentId, scope);
}

interface TargetInstance {
  readonly target: ProviderMirrorTarget;
  readonly settings: ServerSettings;
  readonly instance: ProviderInstanceConfig;
  readonly explicit: boolean;
  readonly live: ServerProvider | undefined;
}

function findInstance(
  environmentId: EnvironmentId,
  instanceId: ProviderInstanceId,
  settings: ServerSettings | null,
  providers: ReadonlyArray<ServerProvider> | null,
) {
  if (!settings) return null;
  const explicit = settings.providerInstances?.[instanceId];
  const live = providers?.find((provider) => provider.instanceId === instanceId);
  const driver = explicit?.driver ?? live?.driver;
  if (driver === undefined) return null;
  return { environmentId, settings, instance: explicit ?? { driver }, explicit: !!explicit, live };
}

function readInstance(environmentId: EnvironmentId, instanceId: ProviderInstanceId) {
  return findInstance(
    environmentId,
    instanceId,
    appAtomRegistry.get(serverEnvironment.settingsValueAtom(environmentId)),
    appAtomRegistry.get(serverEnvironment.providersValueAtom(environmentId)),
  );
}

function targetsWith(
  targets: readonly ProviderMirrorTarget[],
  instanceId: ProviderInstanceId,
  driver: ProviderDriverKind,
): TargetInstance[] {
  return targets.flatMap((target) => {
    const found = readInstance(target.environmentId, instanceId);
    return found && found.instance.driver === driver ? [{ ...found, target }] : [];
  });
}

function modelPreferencesFor(settings: ServerSettings, instanceId: ProviderInstanceId) {
  const resolved = resolveModelPreferences(settings, getClientSettings());
  const preferences = resolved.providerModelPreferences[instanceId];
  return {
    hidden: preferences?.hiddenModels ?? [],
    order: preferences?.modelOrder ?? [],
    favorites: resolved.favorites
      .filter((favorite) => favorite.provider === instanceId)
      .map((favorite) => favorite.model),
  };
}

function listChanges(current: ReadonlyArray<string>, desired: ReadonlyArray<string>) {
  const currentSet = new Set(current);
  const desiredSet = new Set(desired);
  return [...new Set([...current, ...desired])]
    .filter((model) => currentSet.has(model) !== desiredSet.has(model))
    .map((model) => ({ model, on: desiredSet.has(model) }));
}

/** The model preference patch that makes the target match the lead for one instance. */
function alignModelPreferencesPatch(
  lead: ServerSettings,
  target: ServerSettings,
  instanceId: ProviderInstanceId,
): ServerSettingsPatch | null {
  const from = modelPreferencesFor(lead, instanceId);
  const to = modelPreferencesFor(target, instanceId);
  const hidden = listChanges(to.hidden, from.hidden);
  const favorites = listChanges(to.favorites, from.favorites);
  const patch: ServerSettingsPatch = {
    ...(hidden.length > 0
      ? {
          setModelsHidden: hidden.map(({ model, on }) => ({
            provider: instanceId,
            model,
            hidden: on,
          })),
        }
      : {}),
    ...(favorites.length > 0
      ? {
          setModelFavorites: favorites.map(({ model, on }) => ({
            provider: instanceId,
            model,
            favorite: on,
          })),
        }
      : {}),
    ...(!same(from.order, to.order)
      ? { setProviderModelOrder: { provider: instanceId, modelOrder: from.order } }
      : {}),
  };
  return Object.keys(patch).length > 0 ? patch : null;
}

function filterModelPreferencesPatch(
  patch: ServerSettingsPatch,
  keep: (instanceId: ProviderInstanceId) => boolean,
): ServerSettingsPatch | null {
  const hidden = patch.setModelsHidden?.filter((entry) => keep(entry.provider)) ?? [];
  const favorites = patch.setModelFavorites?.filter((entry) => keep(entry.provider)) ?? [];
  const order = patch.setProviderModelOrder;
  const next: ServerSettingsPatch = {
    ...(hidden.length > 0 ? { setModelsHidden: hidden } : {}),
    ...(favorites.length > 0 ? { setModelFavorites: favorites } : {}),
    ...(order && keep(order.provider) ? { setProviderModelOrder: order } : {}),
  };
  return Object.keys(next).length > 0 ? next : null;
}

function readInstallState(environmentId: EnvironmentId, instanceId: ProviderInstanceId) {
  return AsyncResult.getOrElse(
    appAtomRegistry.get(providerInstallStateAtom(environmentId, instanceId)),
    () => null,
  );
}

async function outcome<A, E>(
  label: string,
  run: () => Promise<AtomCommandResult<A, E>>,
): Promise<string[]> {
  const result = await run().catch(() => null);
  const failed =
    result === null || (result._tag === "Failure" && !isAtomCommandInterrupted(result));
  return failed ? [label] : [];
}

function reportOutcomes(title: string, jobs: ReadonlyArray<Promise<string[]>>) {
  if (jobs.length === 0) return;
  void Promise.all(jobs).then(async (results) => {
    const failed = results.flat();
    if (failed.length === 0) return;
    const m = await getMessages();
    toastManager.add({
      type: "warning",
      title,
      description: m(
        msg`Could not change ${{ environments: failed.join(", ") }}. Select that environment above to change it there.`,
      ),
    });
  });
}

function useCreateProviderMirror(
  leadId: EnvironmentId,
  leadLabel: string,
  targets: readonly ProviderMirrorTarget[],
) {
  const commandOptions = { reportFailure: false, reportDefect: false };
  const saveSettings = useAtomCommand(serverEnvironment.updateSettings, commandOptions);
  const mutateInstance = useAtomCommand(serverEnvironment.mutateProviderInstance, commandOptions);
  const refreshProviders = useAtomCommand(serverEnvironment.refreshProviders, commandOptions);
  const startInstall = useAtomCommand(serverEnvironment.startProviderInstall, commandOptions);
  const updateProvider = useQueuedProviderUpdate(serverEnvironment.updateProvider);

  const writable = (instances: TargetInstance[]) =>
    instances.filter(({ target }) => mayUse(target.environmentId, AuthSettingsWriteScope));
  const upsert = (
    found: TargetInstance,
    instanceId: ProviderInstanceId,
    instance: ProviderInstanceConfig,
  ) => {
    const normalized = resolveProviderInstanceEnabled(instance)
      ? withProviderEnabled(instance, true)
      : instance;
    return outcome(found.target.label, () =>
      mutateInstance({
        environmentId: found.target.environmentId,
        input: {
          patch: {},
          providerInstanceMutation: { operation: "upsert", instanceId, instance: normalized },
        },
      }),
    );
  };
  const saveModelPreferences = (
    target: ProviderMirrorTarget,
    settings: ServerSettings,
    patch: ServerSettingsPatch,
  ) =>
    outcome(target.label, () =>
      prepareModelPreferencesPatch(settings, patch).then((prepared) =>
        saveSettings({ environmentId: target.environmentId, input: { patch: prepared } }),
      ),
    );
  const leadDriver = (instanceId: ProviderInstanceId) =>
    readInstance(leadId, instanceId)?.instance.driver;

  const runtimeInstallJobs = (
    instanceId: ProviderInstanceId,
    driver: ProviderDriverKind,
    includeLead: boolean,
  ) =>
    targetsWith(
      includeLead
        ? [{ environmentId: leadId, label: leadLabel, projectIds: [] }, ...targets]
        : targets,
      instanceId,
      driver,
    )
      .filter(({ target }) => mayUse(target.environmentId, AuthProvidersManageScope))
      .filter((found) =>
        runtimeNeedsInstall({
          ...found,
          install: readInstallState(found.target.environmentId, instanceId),
        }),
      )
      .map((found) =>
        outcome(found.target.label, () =>
          startInstall({ environmentId: found.target.environmentId, input: { instanceId } }),
        ),
      );
  const providerUpdateJobs = (instanceId: ProviderInstanceId, driver: ProviderDriverKind) =>
    targetsWith(targets, instanceId, driver)
      .filter(({ target }) => mayUse(target.environmentId, AuthProvidersManageScope))
      .flatMap(({ target, live }) =>
        live && canUpdateProvider(live) && !isProviderUpdateActive(live)
          ? [
              outcome(target.label, () =>
                updateProvider({
                  environmentId: target.environmentId,
                  input: { provider: live.driver, instanceId },
                }),
              ),
            ]
          : [],
      );

  return {
    leadId,
    leadLabel,
    targets,
    /** Labels of the other environments that have this instance. */
    labelsWith: (instanceId: ProviderInstanceId, driver: ProviderDriverKind) =>
      targetsWith(targets, instanceId, driver).map(({ target }) => target.label),
    instance: (
      instanceId: ProviderInstanceId,
      previous: ProviderInstanceConfig,
      next: ProviderInstanceConfig,
    ) => {
      const nextEnabled = resolveProviderInstanceEnabled(next);
      const toggledOn = nextEnabled && !resolveProviderInstanceEnabled(previous);
      reportOutcomes(
        "Provider not changed everywhere",
        writable(targetsWith(targets, instanceId, next.driver)).flatMap((found) => {
          const mirrored = mirrorInstanceConfig(found.instance, previous, next);
          if (mirrored) return [upsert(found, instanceId, mirrored)];
          if (
            nextEnabled &&
            (toggledOn || (found.instance.enabled !== false && found.live?.enabled === false)) &&
            (found.instance.enabled !== true || found.live?.enabled === false)
          ) {
            return [upsert(found, instanceId, withProviderEnabled(found.instance, true))];
          }
          return [];
        }),
      );
    },
    remove: (instanceId: ProviderInstanceId, driver: ProviderDriverKind) => {
      reportOutcomes(
        "Provider not removed everywhere",
        writable(targetsWith(targets, instanceId, driver))
          .filter((found) => found.explicit)
          .map((found) =>
            outcome(found.target.label, () =>
              mutateInstance({
                environmentId: found.target.environmentId,
                input: { patch: {}, providerInstanceMutation: { operation: "remove", instanceId } },
              }),
            ),
          ),
      );
    },
    modelPreferences: (patch: ServerSettingsPatch) => {
      reportOutcomes(
        "Model preferences not saved everywhere",
        targets.flatMap((target) => {
          if (!mayUse(target.environmentId, AuthSettingsWriteScope)) return [];
          const settings = appAtomRegistry.get(
            serverEnvironment.settingsValueAtom(target.environmentId),
          );
          if (!settings) return [];
          const filtered = filterModelPreferencesPatch(patch, (instanceId) => {
            const driver = leadDriver(instanceId);
            return (
              driver !== undefined &&
              readInstance(target.environmentId, instanceId)?.instance.driver === driver
            );
          });
          return filtered ? [saveModelPreferences(target, settings, filtered)] : [];
        }),
      );
    },
    projectOverride: (
      instanceId: ProviderInstanceId,
      driver: ProviderDriverKind,
      value: boolean | undefined,
    ) => {
      reportOutcomes(
        "Project override not saved everywhere",
        writable(targetsWith(targets, instanceId, driver))
          .filter(({ target }) => target.projectIds.length > 0)
          .map(({ target, settings }) =>
            outcome(target.label, () =>
              saveSettings({
                environmentId: target.environmentId,
                input: {
                  patch: {
                    projectSettingsOverrides: buildProviderInstanceOverridePatch(
                      settings,
                      target.projectIds,
                      instanceId,
                      value,
                    ),
                  },
                },
              }),
            ),
          ),
      );
    },
    healthInterval: (interval: Duration.Duration | undefined) => {
      reportOutcomes(
        "Health check interval not saved everywhere",
        targets.flatMap((target) => {
          if (!mayUse(target.environmentId, AuthSettingsWriteScope)) return [];
          const settings = appAtomRegistry.get(
            serverEnvironment.settingsValueAtom(target.environmentId),
          );
          if (!settings) return [];
          const patch = backgroundActivityOverrideSettings(
            settings.backgroundActivity,
            resolveServerBackgroundActivitySettings(settings),
            { providerHealthRefreshInterval: interval },
          );
          return [
            outcome(target.label, () =>
              saveSettings({ environmentId: target.environmentId, input: { patch } }),
            ),
          ];
        }),
      );
    },
    refresh: () => {
      for (const target of targets) {
        if (!mayUse(target.environmentId, AuthOrchestrationReadScope)) continue;
        void refreshProviders({
          environmentId: target.environmentId,
          input: { refreshModels: true, reloadSecrets: true },
        });
      }
    },
    providerUpdate: (instanceId: ProviderInstanceId, driver: ProviderDriverKind) => {
      reportOutcomes("Provider not updated everywhere", providerUpdateJobs(instanceId, driver));
    },
    /** The lead's own button already started its install unless `includeLead` asks for it. */
    runtimeInstall: (
      instanceId: ProviderInstanceId,
      driver: ProviderDriverKind,
      includeLead = false,
    ) => {
      reportOutcomes(
        "Runtime not updated everywhere",
        runtimeInstallJobs(instanceId, driver, includeLead),
      );
    },
    /** Makes every other environment match the lead's on/off state and model preferences. */
    align: (instanceId: ProviderInstanceId, driver: ProviderDriverKind) => {
      const lead = readInstance(leadId, instanceId);
      if (!lead) return;
      const enabled = resolveProviderInstanceEnabled(lead.instance);
      reportOutcomes(
        "Provider not matched everywhere",
        writable(targetsWith(targets, instanceId, driver)).flatMap((found) => [
          ...(resolveProviderInstanceEnabled(found.instance) !== enabled ||
          (enabled && (found.instance.enabled !== true || found.live?.enabled === false))
            ? [upsert(found, instanceId, withProviderEnabled(found.instance, enabled))]
            : []),
          ...((patch) =>
            patch ? [saveModelPreferences(found.target, found.settings, patch)] : [])(
            alignModelPreferencesPatch(lead.settings, found.settings, instanceId),
          ),
        ]),
      );
    },
  };
}

export type ProviderMirror = ReturnType<typeof useCreateProviderMirror>;

const ProviderMirrorContext = createContext<ProviderMirror | null>(null);

export function ProviderMirrorProvider({
  leadId,
  leadLabel,
  targets,
  children,
}: {
  readonly leadId: EnvironmentId;
  readonly leadLabel: string;
  readonly targets: readonly ProviderMirrorTarget[];
  readonly children: ReactNode;
}) {
  const mirror = useCreateProviderMirror(leadId, leadLabel, targets);
  return (
    <ProviderMirrorContext value={targets.length > 0 ? mirror : null}>
      {children}
    </ProviderMirrorContext>
  );
}

/** Null unless Settings → Providers is showing All environments; only the lead's view mirrors. */
export function useProviderMirror(environmentId: EnvironmentId | undefined): ProviderMirror | null {
  const mirror = use(ProviderMirrorContext);
  return mirror?.leadId === environmentId ? mirror : null;
}

/** Under a provider's models: where changing them applies. */
export function ModelPreferencesScopeNote({
  environmentId,
}: {
  readonly environmentId: EnvironmentId;
}) {
  const mirrored = useProviderMirror(environmentId) !== null;
  return (
    <p className="px-3 text-xs text-muted-foreground sm:px-4">
      {mirrored ? (
        <T>
          Hiding, showing, reordering and favoriting models apply on every connected environment
          with this provider.
        </T>
      ) : (
        <T>
          Model preferences and custom models are saved on the selected environment. Choose All
          environments above to change them everywhere.
        </T>
      )}
    </p>
  );
}

// Fork add-on(fleet-sign-in): sign-in state per environment, so lapses show before a session fails.
interface SignInStatus {
  readonly state: "in" | "out" | "unknown";
  readonly canSignIn: boolean;
  readonly endsInDays: number | null;
}

const DAY_MS = 24 * 60 * 60 * 1000;
const RENEW_WITHIN_DAYS = 7;

function signInStatusOf(live: ServerProvider | undefined, enabled: boolean): SignInStatus | null {
  if (!live || !enabled || !live.installed) return null;
  const endsAt = live.auth.loginExpiresAt ? Date.parse(live.auth.loginExpiresAt) : Number.NaN;
  return {
    state:
      live.auth.status === "authenticated"
        ? "in"
        : live.auth.status === "unauthenticated"
          ? "out"
          : "unknown",
    canSignIn: live.setup?.canAuthenticate === true,
    endsInDays: Number.isFinite(endsAt)
      ? Math.max(0, Math.ceil((endsAt - Date.now()) / DAY_MS))
      : null,
  };
}

function signInLapsing(signIn: SignInStatus | null): boolean {
  return (
    signIn !== null &&
    (signIn.state === "out" ||
      (signIn.endsInDays !== null && signIn.endsInDays <= RENEW_WITHIN_DAYS))
  );
}

function describeSignIn(signIn: SignInStatus | null): string | null {
  if (signIn?.state === "out") return "signed out";
  if (signIn?.state !== "in" || signIn.endsInDays === null) return null;
  if (signIn.endsInDays === 0) return "sign-in ends today";
  return `sign-in ends in ${signIn.endsInDays} ${signIn.endsInDays === 1 ? "day" : "days"}`;
}

interface EnvironmentStatus {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly enabled: boolean;
  readonly version: string | null;
  readonly latestVersion: string | null;
  /** "manual" is a newer release T3 Code cannot install there, such as a system package. */
  readonly update: "available" | "manual" | "running" | null;
  readonly differs: readonly string[];
  readonly signIn: SignInStatus | null;
}

// One derived string per editor keeps status pushes that restamp checkedAt from re-rendering.
const providerStatusesAtom = Atom.family((key: string) => {
  const { leadId, leadLabel, instanceId, targets } = JSON.parse(key) as {
    leadId: EnvironmentId;
    leadLabel: string;
    instanceId: ProviderInstanceId;
    targets: ReadonlyArray<{ environmentId: EnvironmentId; label: string }>;
  };
  return Atom.make((get): string => {
    const read = (environmentId: EnvironmentId) =>
      findInstance(
        environmentId,
        instanceId,
        get(serverEnvironment.settingsValueAtom(environmentId)),
        get(serverEnvironment.providersValueAtom(environmentId)),
      );
    const lead = read(leadId);
    if (!lead) return "[]";
    const statusOf = (
      environmentId: EnvironmentId,
      label: string,
      found: NonNullable<ReturnType<typeof read>>,
    ): EnvironmentStatus => {
      const install =
        found.live?.driver === "antigravity"
          ? AsyncResult.getOrElse(
              get(providerInstallStateAtom(environmentId, instanceId)),
              () => null,
            )
          : null;
      const live = found.live;
      const running =
        (live !== undefined && isProviderUpdateActive(live)) || isRuntimeInstallActive(install);
      const available =
        (live !== undefined && canUpdateProvider(live)) ||
        runtimeNeedsInstall({ ...found, install });
      const latestStatus = live?.compatibilityAdvisory?.latestVersionStatus;
      const behind =
        live?.versionAdvisory?.status === "behind_latest" &&
        latestStatus !== "broken" &&
        latestStatus !== "unsupported";
      const enabled = resolveProviderInstanceEnabled(found.instance);
      const leadEnabled = resolveProviderInstanceEnabled(lead.instance);
      const differs =
        environmentId === leadId
          ? []
          : [
              ...(enabled !== leadEnabled || (leadEnabled && found.live?.enabled === false)
                ? ["on/off"]
                : []),
              ...(alignModelPreferencesPatch(lead.settings, found.settings, instanceId)
                ? ["models"]
                : []),
            ];
      return {
        environmentId,
        label,
        enabled,
        // The live version is the executable in use; a PATH CLI can run instead of the managed runtime.
        version: live?.version ?? install?.installedVersion ?? null,
        latestVersion: behind ? (live?.versionAdvisory?.latestVersion ?? null) : null,
        update: running ? "running" : available ? "available" : behind && enabled ? "manual" : null,
        differs,
        signIn: signInStatusOf(live, enabled),
      };
    };
    const statuses = [
      statusOf(leadId, leadLabel, lead),
      ...targets.flatMap((target) => {
        const found = read(target.environmentId);
        return found && found.instance.driver === lead.instance.driver
          ? [statusOf(target.environmentId, target.label, found)]
          : [];
      }),
    ];
    return JSON.stringify(statuses);
  });
});

function describeStatus(status: EnvironmentStatus): string {
  return [
    status.enabled ? "On" : "Off",
    status.version ? getProviderVersionLabel(status.version) : null,
    status.update === "running"
      ? "updating"
      : status.update === "available"
        ? status.latestVersion
          ? `${getProviderVersionLabel(status.latestVersion)} available`
          : "update available"
        : status.update === "manual"
          ? `${status.latestVersion ? getProviderVersionLabel(status.latestVersion) : "update"} available, update it on that machine`
          : null,
    status.differs.length > 0 ? `${status.differs.join(" and ")} differ` : null,
    describeSignIn(status.signIn),
  ]
    .filter(Boolean)
    .join(" · ");
}

/** Where this provider runs, where it differs from the lead, and one-click fixes for both. */
export function AllEnvironmentsProviderSummary({
  mirror,
  instanceId,
  driver,
  readOnly,
  onUpdateLead,
}: {
  readonly mirror: ProviderMirror;
  readonly instanceId: ProviderInstanceId;
  readonly driver: ProviderDriverKind;
  readonly readOnly: boolean;
  readonly onUpdateLead: (() => void) | undefined;
}) {
  const gt = useGT();
  const leadLabel = mirror.leadLabel;
  const startSignIn = useAtomCommand(serverEnvironment.startProviderAuth, {
    reportFailure: false,
    reportDefect: false,
  });
  const key = JSON.stringify({
    leadId: mirror.leadId,
    leadLabel,
    instanceId,
    targets: mirror.targets.map(({ environmentId, label }) => ({ environmentId, label })),
  });
  const statuses = JSON.parse(useAtomValue(providerStatusesAtom(key))) as EnvironmentStatus[];
  if (statuses.length < 2) {
    return (
      <SettingsRow
        title={gt`All environments`}
        description={gt`Only ${{ leadLabel }} has this provider, so changes here apply there.`}
      />
    );
  }
  const drift = statuses.some((status) => status.differs.length > 0);
  const updatable = statuses.some((status) => status.update === "available");
  const renewable = statuses.filter(
    (status) => status.signIn?.canSignIn === true && signInLapsing(status.signIn),
  );
  const renewSignIns = async () => {
    const labels = renewable.map((status) => status.label).join(", ");
    const confirmed = await ensureLocalApi().dialogs.confirm(
      gt`Start sign-in on ${{ labels }}? Each one shows a link and a code box on this page. Running threads keep going, and the current sign-in stays until the new one finishes.`,
    );
    if (!confirmed) return;
    const results = await Promise.all(
      renewable.map((status) =>
        startSignIn({
          environmentId: status.environmentId,
          input: {
            instanceId,
            callbackMode: readProviderAuthCallbackMode(status.environmentId),
          },
        }).then(
          (result) =>
            result._tag === "Success" || isAtomCommandInterrupted(result) ? [] : [status.label],
          () => [status.label],
        ),
      ),
    );
    const failed = results.flat();
    if (failed.length > 0)
      toastManager.add({
        type: "warning",
        title: gt`Sign-in did not start everywhere`,
        description: gt`Could not start sign-in on ${{ environments: failed.join(", ") }}. Use that environment's Sign in button below.`,
      });
  };
  return (
    <>
      <SettingsRow
        title={gt`All environments`}
        description={gt`Changes here apply on every environment listed. Paths, launch arguments, keys and sign-in stay per machine. Values shown are from ${{ leadLabel }}.`}
        status={
          <ul className="space-y-0.5 text-xs text-muted-foreground">
            {statuses.map((status) => (
              <li
                key={status.label}
                className={
                  status.differs.length > 0 || signInLapsing(status.signIn)
                    ? "text-warning"
                    : undefined
                }
              >
                <span className="text-foreground">{status.label}</span>: {describeStatus(status)}
              </li>
            ))}
          </ul>
        }
        control={
          readOnly ? undefined : (
            <div className="flex shrink-0 flex-col gap-2">
              {drift ? (
                <Button
                  size="xs"
                  variant="outline"
                  onClick={() => mirror.align(instanceId, driver)}
                >
                  <T>
                    Match <Var>{leadLabel}</Var> everywhere
                  </T>
                </Button>
              ) : null}
              {updatable ? (
                <Button
                  size="xs"
                  variant="outline"
                  onClick={() => {
                    if (driver === "antigravity") mirror.runtimeInstall(instanceId, driver, true);
                    // The lead's own update already mirrors to the other environments.
                    if (onUpdateLead) onUpdateLead();
                    else mirror.providerUpdate(instanceId, driver);
                  }}
                >
                  <T>Update everywhere</T>
                </Button>
              ) : null}
              {renewable.length > 0 ? (
                <Button size="xs" variant="outline" onClick={() => void renewSignIns()}>
                  {renewable.length === statuses.length
                    ? gt`Sign in again everywhere`
                    : gt`Sign in again where needed`}
                </Button>
              ) : null}
            </div>
          )
        }
      />
      {/* The lead's own sign-in is in the editor below. */}
      {statuses
        .slice(1)
        .map((status) =>
          status.signIn?.canSignIn ? (
            <EnvironmentSignIn
              key={status.environmentId}
              environmentId={status.environmentId}
              label={status.label}
              instanceId={instanceId}
              readOnly={readOnly || !mayUse(status.environmentId, AuthProvidersManageScope)}
            />
          ) : null,
        )}
    </>
  );
}

function EnvironmentSignIn({
  environmentId,
  label,
  instanceId,
  readOnly,
}: {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly instanceId: ProviderInstanceId;
  readonly readOnly: boolean;
}) {
  const provider = useAtomValue(serverEnvironment.providersValueAtom(environmentId))?.find(
    (candidate) => candidate.instanceId === instanceId,
  );
  if (!provider?.setup?.canAuthenticate) return null;
  return (
    <div className="space-y-1">
      <p className="text-xs font-medium text-muted-foreground">{label}</p>
      <ProviderAuthenticationSection
        environmentId={environmentId}
        environmentLabel={label}
        instanceId={instanceId}
        provider={provider}
        readOnly={readOnly}
      />
    </div>
  );
}
