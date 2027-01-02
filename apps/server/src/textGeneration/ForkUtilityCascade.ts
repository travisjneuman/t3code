/**
 * Fork add-on(utility-cascade): 3.5s fail-fast circuit-breaker cascade for lightweight utility
 * turns via Pi (`cerebras/inkling-2-small` -> `groq/openai/gpt-oss-120b` -> `google-ai-ultra/gemini-helium`).
 */
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import { TextGenerationError } from "@t3tools/contracts/git";
import { ModelSelection } from "@t3tools/contracts/modelSelection";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import {
  isProviderAvailable,
  isProviderTextGenerationCapable,
  type ServerProvider,
} from "@t3tools/contracts/server";
import type { ProviderTextGeneration } from "@t3tools/provider-core/server/textGeneration";

interface CascadeRung {
  readonly model: string;
  readonly timeoutMs: number | null;
}

const PI_INSTANCE_ID = ProviderInstanceId.make("pi");
const CIRCUIT_BREAKER_COOLDOWN_MS = 5 * 60 * 1000;

const UTILITY_CASCADE_RUNGS: ReadonlyArray<CascadeRung> = [
  { model: "cerebras/inkling-2-small", timeoutMs: 3_500 },
  { model: "groq/openai/gpt-oss-120b", timeoutMs: 3_500 },
  { model: "google-ai-ultra/gemini-helium", timeoutMs: null },
];

const ELIGIBLE_OPERATIONS = new Set([
  "generateThreadTitle",
  "generateBranchName",
  "generateCommitMessage",
  "generatePrContent",
  "generateTranscriptionPostProcessing",
]);

const cooldownUntilByModel = new Map<string, number>();

export function isUtilityCascadeEnabled(): boolean {
  return process.env.T3_UTILITY_CASCADE !== "0";
}

export const tryUtilityCascade = Effect.fn("ForkUtilityCascade.tryUtilityCascade")(function* <
  A,
>(input: {
  readonly operation: string;
  readonly snapshots: ReadonlyArray<ServerProvider>;
  readonly resolvePiService: () => Effect.Effect<ProviderTextGeneration, TextGenerationError>;
  readonly executeGated: <R>(
    instanceId: ProviderInstanceId,
    effect: Effect.Effect<R, TextGenerationError>,
  ) => Effect.Effect<R, TextGenerationError>;
  readonly invoke: (
    service: ProviderTextGeneration,
    modelSelection: ModelSelection,
  ) => Effect.Effect<A, TextGenerationError>;
}) {
  if (!isUtilityCascadeEnabled() || !ELIGIBLE_OPERATIONS.has(input.operation)) {
    return null;
  }

  const piSnapshot = input.snapshots.find((provider) => provider.instanceId === PI_INSTANCE_ID);
  if (
    piSnapshot === undefined ||
    !piSnapshot.enabled ||
    !piSnapshot.installed ||
    piSnapshot.auth.status === "unauthenticated" ||
    piSnapshot.status === "error" ||
    !isProviderAvailable(piSnapshot) ||
    !isProviderTextGenerationCapable(piSnapshot)
  ) {
    return null;
  }

  const discoveredSlugs = new Set(
    piSnapshot.models
      .filter((model) => model.supportsTextGeneration !== false)
      .map((model) => model.slug),
  );

  for (const rung of UTILITY_CASCADE_RUNGS) {
    if (!discoveredSlugs.has(rung.model)) continue;

    const nowMs = yield* Clock.currentTimeMillis;
    const cooldownUntil = cooldownUntilByModel.get(rung.model);
    if (cooldownUntil !== undefined && cooldownUntil > nowMs) {
      continue;
    }

    const selection = ModelSelection.make({
      instanceId: PI_INSTANCE_ID,
      model: rung.model,
    });

    const baseAttempt = input.executeGated(
      PI_INSTANCE_ID,
      input.resolvePiService().pipe(Effect.flatMap((service) => input.invoke(service, selection))),
    );

    const timedAttempt =
      rung.timeoutMs !== null
        ? baseAttempt.pipe(
            Effect.timeoutOrElse({
              duration: Duration.millis(rung.timeoutMs),
              orElse: () =>
                Effect.fail(
                  new TextGenerationError({
                    operation: input.operation,
                    detail: `Utility cascade rung ${rung.model} exceeded ${rung.timeoutMs}ms timeout.`,
                  }),
                ),
            }),
          )
        : baseAttempt;

    const outcome = yield* Effect.result(timedAttempt);
    if (outcome._tag === "Success") {
      cooldownUntilByModel.delete(rung.model);
      return outcome.success;
    }

    const failNow = yield* Clock.currentTimeMillis;
    cooldownUntilByModel.set(rung.model, failNow + CIRCUIT_BREAKER_COOLDOWN_MS);
    yield* Effect.logWarning(
      `[utility-cascade] ${input.operation} rung '${rung.model}' failed (${outcome.failure.detail}); cooling down for 5m and failing over.`,
    );
  }

  return null;
});
