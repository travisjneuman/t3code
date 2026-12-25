import type { ServerProviderModel } from "@t3tools/contracts/server";
import {
  buildServerProvider,
  providerModelsFromSettings,
  type ProviderProbeResult,
  type ServerProviderDraft,
} from "@t3tools/provider-core/server/snapshotProbe";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import type { HermesSettings } from "../settings.ts";
import { capabilities, connectionOf, type HermesApiError, modelOptions } from "./api.ts";
import { HERMES_DEFAULT_MODEL_ENTRY, hermesModelsFromOptions } from "./models.ts";

const HERMES_PRESENTATION = {
  displayName: "Hermes Agent",
  badgeLabel: "Beta",
  showInteractionModeToggle: true,
  reportsContextWindow: false,
  // Hermes runs its own tools on its own host; T3 has no approval mode to apply there.
  supportedRuntimeModes: ["full-access"],
} as const;

const UNSUPPORTED_CAPABILITIES_STATUSES = new Set([404, 405, 501]);
const HERMES_CAPABILITIES_OBJECT = "hermes.api_server.capabilities";
const MODEL_OPTIONS_PATH_PATTERN = /^(?:\/[^/?#\s]+)*\/api\/model\/options$/;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const hasModelOptionsCapability = (value: unknown): boolean => {
  if (!isRecord(value)) return false;
  if (value.enabled !== undefined && value.enabled !== true) return false;
  return (
    value.method === "GET" &&
    typeof value.path === "string" &&
    MODEL_OPTIONS_PATH_PATTERN.test(value.path)
  );
};

const isValidHermesCapabilities = (body: unknown): boolean => {
  if (!isRecord(body)) return false;
  if (body.platform !== "hermes-agent") return false;
  if (body.object !== undefined && body.object !== HERMES_CAPABILITIES_OBJECT) return false;
  if (body.enabled === false) return false;
  if (isRecord(body.features) && body.features.model_options === false) return false;
  if (!isRecord(body.endpoints)) return false;
  return hasModelOptionsCapability(body.endpoints.model_options);
};

const snapshotFor = (
  settings: HermesSettings,
  checkedAt: string,
  probe: ProviderProbeResult,
  models: ReadonlyArray<ServerProviderModel>,
) =>
  buildServerProvider({
    presentation: HERMES_PRESENTATION,
    enabled: settings.enabled,
    checkedAt,
    models: providerModelsFromSettings(models, settings.customModels, null),
    slashCommands: [],
    probe,
  });

const errorSnapshotFor = (
  settings: HermesSettings,
  checkedAt: string,
  error: HermesApiError,
): ServerProviderDraft =>
  snapshotFor(
    settings,
    checkedAt,
    {
      installed: error.status !== undefined,
      version: null,
      status: "error",
      auth: { status: error.status === 401 ? "unauthenticated" : "unknown" },
      message: error.detail,
    },
    [HERMES_DEFAULT_MODEL_ENTRY],
  );

export type HermesCapabilitiesProbeResult =
  | { readonly kind: "snapshot"; readonly snapshot: ServerProviderDraft }
  | { readonly kind: "unsupported" };

export const makePendingHermesProvider = Effect.fn("makePendingHermesProvider")(function* (
  settings: HermesSettings,
) {
  return snapshotFor(
    settings,
    DateTime.formatIso(yield* DateTime.now),
    {
      installed: false,
      version: null,
      status: "warning",
      auth: { status: "unknown" },
      message: settings.enabled
        ? "Connecting to Hermes Agent..."
        : "Hermes Agent is disabled in T3 Code settings.",
    },
    [HERMES_DEFAULT_MODEL_ENTRY],
  );
});

/** Reads the model options over HTTP: that proves the URL, the key, and the catalog at once. */
export const checkHermesProviderStatus = Effect.fn("checkHermesProviderStatus")(function* (
  settings: HermesSettings,
) {
  if (!settings.enabled) return yield* makePendingHermesProvider(settings);
  const checkedAt = DateTime.formatIso(yield* DateTime.now);
  if (!settings.apiUrl)
    return snapshotFor(
      settings,
      checkedAt,
      {
        installed: false,
        version: null,
        status: "warning",
        auth: { status: "unknown" },
        message: "Set the Hermes API URL and key in Settings › Providers › Hermes Agent.",
      },
      [HERMES_DEFAULT_MODEL_ENTRY],
    );
  return yield* modelOptions(connectionOf(settings)).pipe(
    Effect.map((body) =>
      snapshotFor(
        settings,
        checkedAt,
        { installed: true, version: null, status: "ready", auth: { status: "authenticated" } },
        hermesModelsFromOptions(body, settings.hiddenProviders),
      ),
    ),
    Effect.catch((error) => Effect.succeed(errorSnapshotFor(settings, checkedAt, error))),
  );
});

/** Lightweight authenticated health probe for routine healthy ticks between catalog refreshes. */
export const checkHermesCapabilitiesStatus = Effect.fn("checkHermesCapabilitiesStatus")(function* (
  settings: HermesSettings,
  cachedSnapshot: ServerProviderDraft,
) {
  const checkedAt = DateTime.formatIso(yield* DateTime.now);
  return yield* capabilities(connectionOf(settings)).pipe(
    Effect.map((body): HermesCapabilitiesProbeResult =>
      isValidHermesCapabilities(body)
        ? { kind: "snapshot", snapshot: { ...cachedSnapshot, checkedAt } }
        : { kind: "unsupported" },
    ),
    Effect.catch((error): Effect.Effect<HermesCapabilitiesProbeResult> =>
      error.status !== undefined && UNSUPPORTED_CAPABILITIES_STATUSES.has(error.status)
        ? Effect.succeed({ kind: "unsupported" })
        : Effect.succeed({
            kind: "snapshot",
            snapshot: errorSnapshotFor(settings, checkedAt, error),
          }),
    ),
  );
});
