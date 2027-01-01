/**
 * Fork add-on(tailscale-https): wraps `resolveTailscaleAdvertisedEndpoints` to
 * explain when tailnet HTTPS certificates are turned off on the cached status.
 */
import type { AdvertisedEndpoint } from "@t3tools/contracts/remoteAccess";
import * as Effect from "effect/Effect";

export interface TailscaleHttpsHintInput {
  readonly readHttpsCertificatesEnabled?: Effect.Effect<boolean | null>;
}

// Without tailnet HTTPS, Setup's `tailscale serve` waits for approval and times out.
const HTTPS_CERTIFICATES_DISABLED_DESCRIPTION =
  "Turn on HTTPS Certificates on the DNS page of the Tailscale admin console, then choose Setup.";

export function withHttpsCertificateHint<
  E,
  R,
  TInput extends {
    readonly statusJson?: string | null;
    readonly readStatus?: Effect.Effect<
      { readonly httpsServeEnabled?: boolean | null } | null,
      never,
      R
    >;
  },
>(
  resolve: (input: TInput) => Effect.Effect<readonly AdvertisedEndpoint[], E, R>,
): (input: TInput & TailscaleHttpsHintInput) => Effect.Effect<readonly AdvertisedEndpoint[], E, R> {
  return Effect.fnUntraced(function* (input: TInput & TailscaleHttpsHintInput) {
    const endpoints = yield* resolve(input);
    if (
      !endpoints.some(
        (endpoint) =>
          endpoint.id.startsWith("tailscale-magicdns:") && endpoint.status !== "available",
      )
    ) {
      return endpoints;
    }
    const httpsCertificatesEnabled =
      input.readHttpsCertificatesEnabled !== undefined
        ? yield* input.readHttpsCertificatesEnabled
        : input.statusJson === undefined && input.readStatus !== undefined
          ? ((yield* input.readStatus)?.httpsServeEnabled ?? null)
          : null;
    if (httpsCertificatesEnabled !== false) return endpoints;
    return endpoints.map((endpoint) =>
      endpoint.id.startsWith("tailscale-magicdns:") && endpoint.status !== "available"
        ? { ...endpoint, description: HTTPS_CERTIFICATES_DISABLED_DESCRIPTION }
        : endpoint,
    );
  });
}
