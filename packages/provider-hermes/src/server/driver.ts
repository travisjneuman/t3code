import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server"; // Fork add-on(serve-efficiency)
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime"; // Fork add-on(serve-efficiency)
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Schema from "effect/Schema";

import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import {
  defaultProviderContinuationIdentity,
  type ProviderDriver,
  type ProviderInstance,
} from "@t3tools/provider-core/server/driver";
import { ProviderDriverError } from "@t3tools/provider-core/server/errors";
import { withInstanceIdentity } from "@t3tools/provider-core/server/instanceIdentity";
import { makeManualOnlyProviderMaintenanceCapabilities } from "@t3tools/provider-core/server/maintenanceResolver";
import {
  DeferringFailedCheck,
  makeManagedServerProvider,
} from "@t3tools/provider-core/server/managedProvider";
import type { ServerProviderDraft } from "@t3tools/provider-core/server/snapshotProbe";
import {
  haveProviderSnapshotSettingsChanged,
  makeProviderSnapshotSettingsSource,
  type ProviderSnapshotSettings,
} from "@t3tools/provider-core/server/snapshotSettings";

import { HermesSettings } from "../settings.ts";
import { makeHermesAdapterV2 } from "./adapter.ts";
import {
  checkHermesCapabilitiesStatus,
  checkHermesProviderStatus,
  makePendingHermesProvider,
} from "./status.ts";
import { hermesTextGeneration } from "./textGeneration.ts";
import { hermesUsageReader } from "./usage.ts";

const DRIVER_KIND = ProviderDriverKind.make("hermes");
const decodeHermesSettings = Schema.decodeSync(HermesSettings);
// Hermes runs on its own machine; T3 neither installs nor updates it.
const MAINTENANCE = makeManualOnlyProviderMaintenanceCapabilities({
  provider: DRIVER_KIND,
  packageName: null,
});
// Routine healthy ticks use GET /v1/capabilities between 30m full catalog refreshes;
// 10s skew lets the 1m, 5m and 15m health presets hit the 30m mark cleanly despite jitter.
const HEALTHY_CATALOG_REFRESH_INTERVAL_MS = 30 * 60_000;
const HEALTHY_CATALOG_REFRESH_MIN_AGE_MS = HEALTHY_CATALOG_REFRESH_INTERVAL_MS - 10_000;
const HEALTHY_CATALOG_REFRESH_MIN_AGE_NANOS =
  BigInt(HEALTHY_CATALOG_REFRESH_MIN_AGE_MS) * 1_000_000n;

interface HealthyCatalogState {
  readonly snapshot: ServerProviderDraft;
  readonly wallMs: number;
  readonly monoNanos: bigint;
}

const isHealthyAuthenticatedHermes = (snapshot: ServerProviderDraft): boolean =>
  snapshot.enabled &&
  snapshot.installed &&
  snapshot.status === "ready" &&
  snapshot.auth.status === "authenticated";

const isHealthyCatalogRefreshDue = (
  lastCatalog: HealthyCatalogState,
  nowWallMs: number,
  nowMonoNanos: bigint,
): boolean => {
  const wallElapsedMs = nowWallMs - lastCatalog.wallMs;
  const monoElapsedNanos = nowMonoNanos - lastCatalog.monoNanos;
  return (
    wallElapsedMs < 0 ||
    wallElapsedMs >= HEALTHY_CATALOG_REFRESH_MIN_AGE_MS ||
    monoElapsedNanos >= HEALTHY_CATALOG_REFRESH_MIN_AGE_NANOS
  );
};

// Fork add-on(serve-efficiency): skip routine interval probes while Hermes is already ready/authenticated until the 30m catalog window.
const shouldRefreshHermesOnInterval = (snapshot: ServerProvider): boolean => {
  if (snapshot.status !== "ready" || snapshot.auth.status !== "authenticated") return true;
  const elapsedMs = DateTime.toEpochMillis(DateTime.nowUnsafe()) - Date.parse(snapshot.checkedAt);
  return (
    Number.isNaN(elapsedMs) || elapsedMs < 0 || elapsedMs >= HEALTHY_CATALOG_REFRESH_MIN_AGE_MS
  );
};

export type HermesDriverEnv =
  | IdAllocator.IdAllocatorV2
  | ProviderHost.ProviderHost
  | FileSystem.FileSystem;

export const HermesDriver: ProviderDriver<HermesSettings, HermesDriverEnv> = {
  driverKind: DRIVER_KIND,
  metadata: { displayName: "Hermes Agent", supportsMultipleInstances: true },
  configSchema: HermesSettings,
  defaultConfig: () => decodeHermesSettings({}),
  usage: hermesUsageReader,
  create: Effect.fn("HermesDriver.create")(function* ({
    instanceId,
    displayName,
    accentColor,
    enabled,
    config,
  }) {
    const effectiveConfig = { ...config, enabled } satisfies HermesSettings;
    const continuationIdentity = defaultProviderContinuationIdentity({
      driverKind: DRIVER_KIND,
      instanceId,
    });
    const stampIdentity = withInstanceIdentity({
      instanceId,
      driverKind: DRIVER_KIND,
      displayName,
      accentColor,
      continuationGroupKey: continuationIdentity.continuationKey,
    });
    const snapshotSettings = yield* makeProviderSnapshotSettingsSource(effectiveConfig);
    let lastHealthyCatalog: HealthyCatalogState | undefined;
    let capabilitiesUnsupported = false;
    const runFullStatusCheck = Effect.fn("HermesDriver.runFullStatusCheck")(function* (
      markCapabilitiesUnsupportedOnHealthy: boolean,
    ) {
      const wallMs = yield* Clock.currentTimeMillis;
      const monoNanos = yield* Clock.monotonicTimeNanos;
      const checked = yield* checkHermesProviderStatus(effectiveConfig);
      if (isHealthyAuthenticatedHermes(checked)) {
        lastHealthyCatalog = { snapshot: checked, wallMs, monoNanos };
        if (markCapabilitiesUnsupportedOnHealthy) {
          capabilitiesUnsupported = true;
        }
      } else {
        lastHealthyCatalog = undefined;
        capabilitiesUnsupported = false;
      }
      return stampIdentity(checked);
    });
    const checkProvider = Effect.gen(function* () {
      // Only non-recheck periodic ticks run with DeferringFailedCheck=true; startup,
      // explicit refresh, settings changes, and failure rechecks stay full catalog checks.
      const isRoutinePeriodicTick = yield* DeferringFailedCheck;
      if (!isRoutinePeriodicTick) {
        capabilitiesUnsupported = false;
        return yield* runFullStatusCheck(false);
      }
      let markCapabilitiesUnsupportedOnHealthy = false;
      if (
        effectiveConfig.enabled &&
        effectiveConfig.apiUrl !== "" &&
        !capabilitiesUnsupported &&
        lastHealthyCatalog !== undefined
      ) {
        const nowWallMs = yield* Clock.currentTimeMillis;
        const nowMonoNanos = yield* Clock.monotonicTimeNanos;
        if (!isHealthyCatalogRefreshDue(lastHealthyCatalog, nowWallMs, nowMonoNanos)) {
          const probe = yield* checkHermesCapabilitiesStatus(
            effectiveConfig,
            lastHealthyCatalog.snapshot,
          );
          if (probe.kind === "snapshot") {
            if (!isHealthyAuthenticatedHermes(probe.snapshot)) {
              lastHealthyCatalog = undefined;
              capabilitiesUnsupported = false;
            }
            return stampIdentity(probe.snapshot);
          }
          markCapabilitiesUnsupportedOnHealthy = true;
        }
      }
      return yield* runFullStatusCheck(markCapabilitiesUnsupportedOnHealthy);
    });
    const snapshot = yield* makeManagedServerProvider<ProviderSnapshotSettings<HermesSettings>>({
      resolveMaintenance: () => Effect.succeed(MAINTENANCE),
      getSettings: snapshotSettings.getSettings,
      streamSettings: snapshotSettings.streamSettings,
      haveSettingsChanged: haveProviderSnapshotSettingsChanged,
      initialSnapshot: (settings) =>
        makePendingHermesProvider(settings.provider).pipe(Effect.map(stampIdentity)),
      checkProvider,
      refreshOnInterval: shouldRefreshHermesOnInterval, // Fork add-on(serve-efficiency)
    }).pipe(
      Effect.mapError(
        (cause) =>
          new ProviderDriverError({
            driver: DRIVER_KIND,
            instanceId,
            detail: "Failed to build Hermes Agent snapshot.",
            cause,
          }),
      ),
    );
    const orchestrationAdapter = yield* makeHermesAdapterV2({
      instanceId,
      settings: effectiveConfig,
    });
    return {
      instanceId,
      driverKind: DRIVER_KIND,
      continuationIdentity,
      displayName,
      accentColor,
      enabled,
      snapshot,
      orchestrationAdapter,
      textGeneration: hermesTextGeneration,
    } satisfies ProviderInstance;
  }),
};
