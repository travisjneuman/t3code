import * as Clock from "effect/Clock"; // Fork add-on(utility-cascade)
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration"; // Fork add-on(utility-cascade)
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import { TextGenerationError } from "@t3tools/contracts/git";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { isProviderAvailable, isProviderTextGenerationCapable } from "@t3tools/contracts/server";
import { resolveProjectProviderInstanceEnabled } from "@t3tools/contracts/settings";
import * as DateTime from "effect/DateTime";
import { exhaustedUsageWindow } from "@t3tools/shared/usageLimits";
import { fallbackTextGenerationModelSelection } from "@t3tools/shared/serverSettings";
import * as ServerSettings from "../serverSettings.ts";
import type {
  BranchNameGenerationInput,
  ProviderTextGeneration,
} from "@t3tools/provider-core/server/textGeneration";

import * as ProviderInstallationGate from "../provider/ProviderInstallationGate.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import * as SourceControlProviderRegistry from "../sourceControl/SourceControlProviderRegistry.ts";
import * as ForkUtilityCascade from "./ForkUtilityCascade.ts"; // Fork add-on(utility-cascade)
import * as ThreadTitleLinks from "./ThreadTitleLinks.ts";
import * as TextGenerators from "./TextGenerators.ts";
import * as TextGenerationOperations from "@t3tools/provider-core/server/textGenerationOperations";

export type {
  BranchNameGenerationInput,
  BranchNameGenerationResult,
  CommitMessageGenerationInput,
  CommitMessageGenerationResult,
  PrContentGenerationInput,
  PrContentGenerationResult,
  ReviewGuideGenerationInput,
  ReviewGuideGenerationResult,
  ThreadTitleGenerationInput,
  ThreadTitleGenerationResult,
  TranscriptionPostProcessingInput,
  TranscriptionPostProcessingResult,
} from "@t3tools/provider-core/server/textGeneration";

export class TextGeneration extends Context.Service<TextGeneration, ProviderTextGeneration>()(
  "t3/textGeneration/TextGeneration",
) {}

type TextGenerationOp =
  | "generateCommitMessage"
  | "generatePrContent"
  | "generateBranchName"
  | "generateThreadTitle"
  | "generateReviewGuide"
  | "generateTranscriptionPostProcessing";

const resolveInstance = (
  registry: ProviderInstanceRegistry.ProviderInstanceRegistry["Service"],
  operation: TextGenerationOp,
  instanceId: ProviderInstanceId,
): Effect.Effect<ProviderInstance["textGeneration"], TextGenerationError> =>
  registry.getInstance(instanceId).pipe(
    Effect.flatMap((instance) =>
      instance
        ? Effect.succeed(instance.textGeneration)
        : Effect.fail(
            new TextGenerationError({
              operation,
              detail: `No provider instance registered for id '${instanceId}'.`,
            }),
          ),
    ),
  );

/** @public */
export const make = Effect.gen(function* () {
  const registry = yield* ProviderInstanceRegistry.ProviderInstanceRegistry;
  const sourceControl = yield* SourceControlProviderRegistry.SourceControlProviderRegistry;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const installationGate = yield* ProviderInstallationGate.ProviderInstallationGate;
  const textGenerators = yield* TextGenerators.TextGenerators;
  const utilityCache = ForkUtilityCascade.createUtilityDedupCache(); // Fork add-on(utility-cascade)
  const generate = Effect.fn("TextGeneration.generate")(function* <A>(
    operation: TextGenerationOp,
    selection: ModelSelection,
    projectId: ProjectId | null | undefined,
    invoke: (
      service: ProviderTextGeneration,
      modelSelection: ModelSelection,
    ) => Effect.Effect<A, TextGenerationError>,
    options?: {
      readonly admissionTimeout?: BranchNameGenerationInput["responseTimeout"];
      readonly cacheInput?: unknown; // Fork add-on(utility-cascade)
      readonly precomputedCacheKey?: string | undefined; // Fork add-on(utility-cascade)
    },
  ) {
    // Fork add-on(utility-cascade): 5-min LRU dedup hit returns in 0ms & 0 tokens across all utility backends.
    const cacheKey =
      options?.precomputedCacheKey !== undefined
        ? options.precomputedCacheKey
        : options?.cacheInput !== undefined && ForkUtilityCascade.isUtilityOperation(operation)
          ? ForkUtilityCascade.computeUtilityCacheKey(operation, options.cacheInput)
          : undefined;
    if (cacheKey !== undefined) {
      const cached = utilityCache.get<A>(cacheKey, yield* Clock.currentTimeMillis);
      if (cached !== undefined) return cached;
    }
    const rememberUtilityResult = (result: A): Effect.Effect<A> =>
      cacheKey === undefined
        ? Effect.succeed(result)
        : Clock.currentTimeMillis.pipe(
            Effect.map((nowMs) => {
              utilityCache.set(cacheKey, result, nowMs);
              return result;
            }),
          );
    const executeMiss = Effect.gen(function* () {
      const textGenerator = yield* textGenerators.runner(selection.instanceId);
      const rejectedId = selection.instanceId;
      const instances = yield* registry.listInstances;
      const snapshots = yield* Effect.forEach(
        instances,
        (instance) => instance.snapshot.getSnapshot,
      );
      const admissionTimeoutMs =
        options?.admissionTimeout !== undefined
          ? Duration.toMillis(Duration.fromInputUnsafe(options.admissionTimeout))
          : undefined;
      // Fork add-on(utility-cascade): try $0 Pi cascade before configured textGenerator or primary provider.
      const cascaded = yield* ForkUtilityCascade.tryUtilityCascade({
        operation,
        projectId: projectId ?? null,
        snapshots,
        cacheKey,
        dedupCache: utilityCache,
        maxTimeoutMs: admissionTimeoutMs,
        getSettings: () =>
          serverSettings.getSettings.pipe(Effect.catchCause(() => Effect.succeed(null))),
        resolvePiService: (instanceId) => resolveInstance(registry, operation, instanceId),
        executeGated: (instanceId, effect) => installationGate.execute(instanceId, effect),
        invoke,
      });
      if (cascaded !== null) {
        return cascaded;
      }
      if (textGenerator !== undefined && operation !== "generateReviewGuide") {
        return yield* invoke(
          TextGenerationOperations.fromRunner("TextGenerator", textGenerator),
          selection,
        ).pipe(Effect.flatMap(rememberUtilityResult)); // Fork add-on(utility-cascade)
      }
      const investigates = (instanceId: string) =>
        instances.some(
          (instance) =>
            instance.instanceId === instanceId && instance.investigatesCheckout === true,
        );
      const now = DateTime.toEpochMillis(yield* DateTime.now);
      const selected = snapshots.find((provider) => provider.instanceId === selection.instanceId);
      const selectedDisabled = selected?.enabled === false;
      // A review guide reaches a text generator or non-investigating agent only through a fallback.
      const cannotInvestigate =
        operation === "generateReviewGuide" &&
        (textGenerator !== undefined ||
          (selected !== undefined && !investigates(selected.instanceId)));
      // Only a failed probe counts: a pending one is also not installed yet.
      const unusable =
        cannotInvestigate ||
        selectedDisabled ||
        (selected?.enabled === true &&
          (!isProviderTextGenerationCapable(selected) ||
            selected.models.find((model) => model.slug === selection.model)
              ?.supportsTextGeneration === false ||
            (selected.status === "error" &&
              (!selected.installed || selected.auth.status === "unauthenticated"))));
      if (unusable || exhaustedUsageWindow(selected, now, selection.model)) {
        const settings = yield* serverSettings.getSettings.pipe(
          Effect.mapError(
            (cause) =>
              new TextGenerationError({
                operation,
                detail: "Could not read fallback model settings.",
                cause,
              }),
          ),
        );
        const rejected = selection;
        const fallbackWhere = (sameInstance: boolean) =>
          fallbackTextGenerationModelSelection(
            settings.providerInstances,
            (instanceId, _driver, model) => {
              const provider = snapshots.find((candidate) => candidate.instanceId === instanceId);
              return (
                (sameInstance ? model !== rejected.model : instanceId !== rejected.instanceId) &&
                provider?.enabled === true &&
                resolveProjectProviderInstanceEnabled(settings, projectId ?? null, instanceId) &&
                provider.installed &&
                provider.auth.status !== "unauthenticated" &&
                provider.status !== "error" &&
                isProviderAvailable(provider) &&
                isProviderTextGenerationCapable(provider) &&
                provider.models.find((candidate) => candidate.slug === model)
                  ?.supportsTextGeneration !== false &&
                (operation !== "generateReviewGuide" || investigates(instanceId)) &&
                !exhaustedUsageWindow(provider, now, model)
              );
            },
            { defaultModelSelection: settings.defaultModelSelection },
          );
        // Another instance first; the rejected instance's other models only when none qualifies.
        selection = fallbackWhere(false) ?? fallbackWhere(true) ?? selection;
      }
      if (cannotInvestigate && selection.instanceId === rejectedId) {
        return yield* new TextGenerationError({
          operation,
          detail:
            "Review guides need a coding agent that can read the checkout. None is ready. Pick Codex, Claude or Grok Build as the review guide model in Settings → Source control & issues.",
        });
      }
      if (selectedDisabled && selection.instanceId === selected.instanceId) {
        return yield* new TextGenerationError({
          operation,
          detail:
            "No text generation provider is available. Enable a provider that can generate text in Settings → Providers.",
        });
      }
      // Fork add-on(utility-cascade): scope admissionTimeout to primary gate admission so cascade fallthrough never disarms it.
      if (options?.admissionTimeout !== undefined) {
        const admitted = yield* Deferred.make<void>();
        const admissionTimeout = Deferred.await(admitted).pipe(
          TextGenerationOperations.timeoutResponse({
            operation,
            responseTimeout: options.admissionTimeout,
          }),
          Effect.andThen(Effect.never),
        );
        return yield* installationGate
          .execute(
            selection.instanceId,
            resolveInstance(registry, operation, selection.instanceId).pipe(
              Effect.flatMap((service) =>
                Deferred.succeed(admitted, undefined).pipe(
                  Effect.andThen(invoke(service, selection)),
                ),
              ),
            ),
          )
          .pipe(Effect.raceFirst(admissionTimeout), Effect.flatMap(rememberUtilityResult)); // Fork add-on(utility-cascade)
      }
      return yield* installationGate
        .execute(
          selection.instanceId,
          resolveInstance(registry, operation, selection.instanceId).pipe(
            Effect.flatMap((service) => invoke(service, selection)),
          ),
        )
        .pipe(Effect.flatMap(rememberUtilityResult)); // Fork add-on(utility-cascade)
    });
    return yield* ForkUtilityCascade.coalesceUtilityRequest(cacheKey, executeMiss); // Fork add-on(utility-cascade)
  });
  return TextGeneration.of({
    generateCommitMessage: Effect.fn("TextGeneration.generateCommitMessage")(function (input) {
      return generate(
        "generateCommitMessage",
        input.modelSelection,
        input.projectId,
        (service, modelSelection) => service.generateCommitMessage({ ...input, modelSelection }),
        { cacheInput: input }, // Fork add-on(utility-cascade)
      );
    }),
    generatePrContent: Effect.fn("TextGeneration.generatePrContent")(function (input) {
      return generate(
        "generatePrContent",
        input.modelSelection,
        input.projectId,
        (service, modelSelection) => service.generatePrContent({ ...input, modelSelection }),
        { cacheInput: input }, // Fork add-on(utility-cascade)
      );
    }),
    generateBranchName: Effect.fn("TextGeneration.generateBranchName")(function (input) {
      // The provider starts its own limit only once the installation gate lets the call in, so the
      // wait for a provider update needs one too.
      return generate(
        "generateBranchName",
        input.modelSelection,
        input.projectId,
        (service, modelSelection) => service.generateBranchName({ ...input, modelSelection }),
        { admissionTimeout: input.responseTimeout, cacheInput: input }, // Fork add-on(utility-cascade)
      );
    }),
    generateReviewGuide: Effect.fn("TextGeneration.generateReviewGuide")(function (input) {
      return generate(
        "generateReviewGuide",
        input.modelSelection,
        input.projectId,
        (service, modelSelection) => service.generateReviewGuide({ ...input, modelSelection }),
      );
    }),
    generateTranscriptionPostProcessing: Effect.fn(
      "TextGeneration.generateTranscriptionPostProcessing",
    )(function (input) {
      return generate(
        "generateTranscriptionPostProcessing",
        input.modelSelection,
        null,
        (service, modelSelection) =>
          service.generateTranscriptionPostProcessing({ ...input, modelSelection }),
        { cacheInput: input }, // Fork add-on(utility-cascade)
      );
    }),
    generateThreadTitle: Effect.fn("TextGeneration.generateThreadTitle")(function* (input) {
      // Fork add-on(utility-cascade): check dedup cache BEFORE network link resolution so cache hits cost 0ms and 0 network calls.
      const preLinkCacheKey = ForkUtilityCascade.computeUtilityCacheKey(
        "generateThreadTitle",
        input,
      );
      const cached = utilityCache.get<
        Effect.Success<ReturnType<ProviderTextGeneration["generateThreadTitle"]>>
      >(preLinkCacheKey, yield* Clock.currentTimeMillis);
      if (cached !== undefined) {
        return cached;
      }
      const linkedContext =
        input.linkedContext ??
        (yield* ThreadTitleLinks.resolveThreadTitleLinks(input).pipe(
          Effect.provideService(
            SourceControlProviderRegistry.SourceControlProviderRegistry,
            sourceControl,
          ),
        ));
      const resolvedInput = { ...input, linkedContext };
      return yield* generate(
        "generateThreadTitle",
        input.modelSelection,
        input.projectId,
        (textGeneration, modelSelection) =>
          textGeneration.generateThreadTitle({
            ...resolvedInput,
            modelSelection,
          }),
        { precomputedCacheKey: preLinkCacheKey }, // Fork add-on(utility-cascade)
      );
    }),
  });
});

export const layer = Layer.effect(TextGeneration, make).pipe(
  Layer.provideMerge(TextGenerators.layer),
);
