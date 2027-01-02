// Fork add-on: rewrites saved references to a model the provider retired.
// It follows a model's `supersedes`, never its `aliases`: an alias such as "opus" or "default" is
// a floating shorthand the user may have chosen on purpose, while a superseded id no longer exists.
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import type {
  ProjectSettingsOverrides,
  ServerSettings,
  ServerSettingsPatch,
} from "@t3tools/contracts/settings";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as Settings from "../serverSettings.ts";
import * as ProviderRegistry from "./ProviderRegistry.ts";

/** Retired slug → successor slug, per provider instance. */
export type ModelRenames = ReadonlyMap<ProviderInstanceId, ReadonlyMap<string, string>>;

const WORKER_SELECTION_KEYS = [
  "agentWorkerModelSelection",
  "agentReviewWorkerModelSelection",
  "agentResearchWorkerModelSelection",
] as const;

const SELECTION_KEYS = [
  "defaultModelSelection",
  "textGenerationModelSelection",
  "sourceControlWriterModelSelection",
  "reviewGuideModelSelection",
  ...WORKER_SELECTION_KEYS,
] as const;

/**
 * Only a complete snapshot may drive a rewrite. Pi reports a failed discovery
 * as ready with just its `default` model, so a missing slug alone proves
 * nothing; the successor itself must be listed, and the retired slug not.
 */
function collectModelRenames(providers: ReadonlyArray<ServerProvider>): ModelRenames {
  const renames = new Map<ProviderInstanceId, Map<string, string>>();
  for (const provider of providers) {
    if (!provider.enabled || provider.auth.status !== "authenticated") continue;
    const listed = new Set(provider.models.map((model) => model.slug));
    for (const model of provider.models) {
      for (const retired of model.supersedes ?? []) {
        if (listed.has(retired)) continue;
        const instanceRenames = renames.get(provider.instanceId) ?? new Map<string, string>();
        instanceRenames.set(retired, model.slug);
        renames.set(provider.instanceId, instanceRenames);
      }
    }
  }
  return renames;
}

function repairSelection<T extends ModelSelection | null | undefined>(
  selection: T,
  renames: ModelRenames,
): T {
  if (!selection) return selection;
  const successor = renames.get(selection.instanceId)?.get(selection.model);
  return successor === undefined ? selection : { ...selection, model: successor };
}

function repairSlugList(
  slugs: ReadonlyArray<string>,
  renames: ReadonlyMap<string, string>,
): ReadonlyArray<string> {
  const out: Array<string> = [];
  for (const slug of slugs) {
    const next = renames.get(slug) ?? slug;
    if (!out.includes(next)) out.push(next);
  }
  return out;
}

type SelectionFields = Partial<Record<(typeof SELECTION_KEYS)[number], ModelSelection | null>> & {
  readonly agentWorkerBalanceModels?: ReadonlyArray<ModelSelection>;
};

function repairSelectionList(
  selections: ReadonlyArray<ModelSelection> | undefined,
  renames: ModelRenames,
): ReadonlyArray<ModelSelection> | undefined {
  if (selections === undefined) return undefined;
  const repaired = selections.map((selection) => repairSelection(selection, renames));
  return repaired.some((selection, index) => selection !== selections[index])
    ? repaired
    : selections;
}

function repairSelectionFields<T extends SelectionFields>(
  fields: T,
  renames: ModelRenames,
  keys: ReadonlyArray<(typeof SELECTION_KEYS)[number]>,
): T {
  let next = fields;
  for (const key of keys) {
    if (!(key in fields)) continue;
    const repaired = repairSelection(fields[key], renames);
    if (repaired !== fields[key]) {
      if (next === fields) next = { ...fields };
      Object.assign(next, { [key]: repaired });
    }
  }
  const balance = repairSelectionList(fields.agentWorkerBalanceModels, renames);
  if (balance !== fields.agentWorkerBalanceModels) {
    next = { ...next, agentWorkerBalanceModels: balance };
  }
  return next;
}

/** The patch that moves every saved reference to a retired slug onto its successor. */
function buildModelReferenceRepairPatch(
  settings: ServerSettings,
  renames: ModelRenames,
): ServerSettingsPatch | null {
  if (renames.size === 0) return null;
  const patch: Record<string, unknown> = {};

  for (const key of SELECTION_KEYS) {
    const current = settings[key];
    const repaired = repairSelection(current, renames);
    if (repaired !== current) patch[key] = repaired;
  }
  const balance = repairSelectionList(settings.agentWorkerBalanceModels, renames);
  if (balance !== settings.agentWorkerBalanceModels) patch.agentWorkerBalanceModels = balance;

  let presetsChanged = false;
  const agentPresets = settings.agentPresets.map((preset) => {
    const repaired = repairSelectionFields(preset.settings, renames, WORKER_SELECTION_KEYS);
    if (repaired === preset.settings) return preset;
    presetsChanged = true;
    return { ...preset, settings: repaired };
  });
  if (presetsChanged) patch.agentPresets = agentPresets;

  const overrides: Record<string, ProjectSettingsOverrides> = {};
  for (const [projectId, entry] of Object.entries(settings.projectSettingsOverrides)) {
    const repaired = repairSelectionFields(entry, renames, SELECTION_KEYS);
    if (repaired !== entry) overrides[projectId] = repaired;
  }
  if (Object.keys(overrides).length > 0) patch.projectSettingsOverrides = overrides;

  if (settings.providerModelPreferences) {
    let changed = false;
    const preferences = Object.fromEntries(
      Object.entries(settings.providerModelPreferences).map(([instanceId, entry]) => {
        const instanceRenames = renames.get(instanceId as ProviderInstanceId);
        if (!instanceRenames) return [instanceId, entry];
        const hiddenModels = repairSlugList(entry.hiddenModels, instanceRenames);
        const modelOrder = repairSlugList(entry.modelOrder, instanceRenames);
        const same =
          hiddenModels.every((slug, index) => slug === entry.hiddenModels[index]) &&
          hiddenModels.length === entry.hiddenModels.length &&
          modelOrder.every((slug, index) => slug === entry.modelOrder[index]) &&
          modelOrder.length === entry.modelOrder.length;
        if (same) return [instanceId, entry];
        changed = true;
        return [instanceId, { hiddenModels, modelOrder }];
      }),
    );
    if (changed) patch.providerModelPreferences = preferences;
  }

  if (settings.favorites) {
    const favorites: Array<{ provider: ProviderInstanceId; model: string }> = [];
    for (const favorite of settings.favorites) {
      const model = renames.get(favorite.provider)?.get(favorite.model) ?? favorite.model;
      if (!favorites.some((entry) => entry.provider === favorite.provider && entry.model === model))
        favorites.push({ provider: favorite.provider, model });
    }
    const same =
      favorites.length === settings.favorites.length &&
      favorites.every((entry, index) => entry.model === settings.favorites?.[index]?.model);
    if (!same) patch.favorites = favorites;
  }

  return Object.keys(patch).length === 0 ? null : (patch as ServerSettingsPatch);
}

/**
 * Unhides `$0` `google-ai-ultra/*` 4th-gen models in Pi's picker when discovered and currently
 * hidden alongside visible metered `google/*` API models, and migrates metered `google/gemini-helium`
 * textGenerationModelSelection to `$0` `google-ai-ultra/gemini-helium` to stop paid API leakage.
 */
function buildGoogleAiUltraUnhidePatch(
  settings: ServerSettings,
  snapshot: ReadonlyArray<ServerProvider>,
): ServerSettingsPatch | null {
  const patch: Record<string, unknown> = {};
  const nextPreferences = settings.providerModelPreferences
    ? { ...settings.providerModelPreferences }
    : undefined;
  let prefsChanged = false;

  for (const provider of snapshot) {
    if (provider.driver !== "pi" || !provider.enabled) continue;
    const ultraFourthGen = provider.models
      .map((model) => model.slug)
      .filter(
        (slug) =>
          slug.startsWith("google-ai-ultra/") &&
          (slug.includes("gemini-4-") || slug.includes("gemini-helium")),
      );
    if (ultraFourthGen.length === 0) continue;

    // Migrate metered `google/gemini-helium` textGenerationModelSelection to $0 Ultra OAuth.
    const textGen = settings.textGenerationModelSelection;
    if (
      textGen?.instanceId === provider.instanceId &&
      textGen.model === "google/gemini-helium" &&
      ultraFourthGen.includes("google-ai-ultra/gemini-helium")
    ) {
      patch.textGenerationModelSelection = {
        ...textGen,
        model: "google-ai-ultra/gemini-helium",
      };
    }

    const pref = nextPreferences?.[provider.instanceId];
    if (pref === undefined || pref.hiddenModels.length === 0) continue;
    const hiddenSet = new Set(pref.hiddenModels);
    const hasHiddenUltra = ultraFourthGen.some((slug) => hiddenSet.has(slug));
    const hasVisibleMeteredGoogle = provider.models.some(
      (model) =>
        model.slug.startsWith("google/") &&
        (model.slug.includes("gemini-4-") || model.slug.includes("gemini-helium")) &&
        !hiddenSet.has(model.slug),
    );
    if (hasHiddenUltra && hasVisibleMeteredGoogle && nextPreferences !== undefined) {
      const ultraToUnhide = new Set(ultraFourthGen);
      nextPreferences[provider.instanceId] = {
        ...pref,
        hiddenModels: pref.hiddenModels.filter((slug) => !ultraToUnhide.has(slug)),
      };
      prefsChanged = true;
    }
  }

  if (prefsChanged && nextPreferences !== undefined) {
    patch.providerModelPreferences = nextPreferences;
  }
  return Object.keys(patch).length === 0 ? null : (patch as ServerSettingsPatch);
}

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const providers = yield* ProviderRegistry.ProviderRegistry;
    const serverSettings = yield* Settings.ServerSettingsService;
    // Fork add-on(serve-efficiency): untrace 0ms no-op snapshot checks; trace only actual repairs.
    const repair = Effect.fnUntraced(
      function* (snapshot: ReadonlyArray<ServerProvider>) {
        const currentSettings = yield* serverSettings.getSettings;
        const renames = collectModelRenames(snapshot);
        const renamePatch =
          renames.size === 0 ? null : buildModelReferenceRepairPatch(currentSettings, renames);
        const ultraPatch = buildGoogleAiUltraUnhidePatch(
          renamePatch
            ? ({ ...currentSettings, ...renamePatch } as ServerSettings)
            : currentSettings,
          snapshot,
        );
        const patch =
          renamePatch === null
            ? ultraPatch
            : ultraPatch === null
              ? renamePatch
              : ({ ...renamePatch, ...ultraPatch } as ServerSettingsPatch);
        if (patch === null) return;
        yield* Effect.gen(function* () {
          yield* serverSettings.updateSettings(patch);
          yield* Effect.logInfo("Repaired saved model references and $0 provider defaults.", {
            renames: Object.fromEntries(
              [...renames].map(([instanceId, slugs]) => [instanceId, Object.fromEntries(slugs)]),
            ),
            keys: Object.keys(patch),
          });
        }).pipe(Effect.withSpan("ModelReferenceRepair.repair"));
      },
      Effect.catchCause((cause) =>
        Effect.logWarning("Failed to repair saved model references.", cause),
      ),
    );
    yield* Effect.gen(function* () {
      yield* repair(yield* providers.getProviders);
      yield* providers.streamChanges.pipe(Stream.runForEach(repair));
    }).pipe(Effect.forkScoped);
  }),
);
