/**
 * Fork add-on(tailscale-https): wraps `resolveTailscaleAdvertisedEndpoints` to accept
 * `readHttpsCertificatesEnabled` and explain when tailnet HTTPS certificates are turned off.
 */
import type { AdvertisedEndpoint } from "@t3tools/contracts/remoteAccess";
import * as Effect from "effect/Effect";

export interface TailscaleHttpsHintInput {
  readonly readHttpsCertificatesEnabled?: Effect.Effect<boolean | null>;
}

// Without tailnet HTTPS, Setup's `tailscale serve` waits for approval and times out.
const HTTPS_CERTIFICATES_DISABLED_DESCRIPTION =
  "Turn on HTTPS Certificates on the DNS page of the Tailscale admin console, then choose Setup.";

export function withHttpsCertificateHint<TInput extends object, E, R>(
  resolve: (input: TInput) => Effect.Effect<readonly AdvertisedEndpoint[], E, R>,
): (input: TInput & TailscaleHttpsHintInput) => Effect.Effect<readonly AdvertisedEndpoint[], E, R> {
  return Effect.fnUntraced(function* (input: TInput & TailscaleHttpsHintInput) {
    const endpoints = yield* resolve(input);
    if (input.readHttpsCertificatesEnabled === undefined) return endpoints;
    const httpsCertificatesEnabled = yield* input.readHttpsCertificatesEnabled;
    if (httpsCertificatesEnabled !== false) return endpoints;
    return endpoints.map((endpoint) =>
      endpoint.id.startsWith("tailscale-magicdns:") && endpoint.status !== "available"
        ? { ...endpoint, description: HTTPS_CERTIFICATES_DISABLED_DESCRIPTION }
        : endpoint,
    );
  });
}
