/**
 * Fork helpers for TelemetryExportSettings.tsx (preserve failed OTLP endpoint check errors).
 * Fork add-on: telemetry-check-failure.
 *
 * @module forkTelemetryExportHooks
 */
import {
  type AtomCommandResult,
  isAtomCommandInterrupted,
} from "@t3tools/client-runtime/state/runtime";
import type { OtlpEndpointCheckResult } from "@t3tools/contracts/server";
import { msg } from "gt-react";

import type { MessageResolver } from "../../i18n/messages";
import { formatEnvironmentQueryError } from "../../state/query";

/** Kept when a check request itself fails so the UI shows the failure instead of "Not checked". */
export type ForkCheckRequestFailed = { readonly _tag: "CheckFailed"; readonly message: string };

export type ForkEndpointCheck = {
  readonly url: string;
  readonly result: OtlpEndpointCheckResult | ForkCheckRequestFailed | null;
};

/** Resolves the fork-owned status variants (informational checking dot and failed check request). */
export function resolveForkEndpointStatus(
  result: ForkCheckRequestFailed | null,
  resolve: MessageResolver,
): { readonly label: string; readonly dot: string; readonly tooltip?: string } {
  if (result === null) {
    return { label: resolve(msg("Checking…")), dot: "bg-info" };
  }
  return {
    label: resolve(msg("Check failed")),
    dot: "bg-destructive",
    tooltip: result.message,
  };
}

/** Records a non-interrupted failed OTLP check request instead of discarding it. */
export function applyForkEndpointCheckFailure<K extends string>(
  next: Partial<Record<K, ForkEndpointCheck>>,
  key: K,
  url: string,
  response: AtomCommandResult<OtlpEndpointCheckResult, unknown>,
  messages: MessageResolver,
): void {
  if (response._tag === "Success") return;
  if (!isAtomCommandInterrupted(response)) {
    const message = formatEnvironmentQueryError(response.cause, messages);
    next[key] = { url, result: { _tag: "CheckFailed", message } };
  } else {
    delete next[key];
  }
}

export function forkEndpointTooltip(status: { readonly tooltip?: string }): string | null {
  return status.tooltip ?? null;
}
