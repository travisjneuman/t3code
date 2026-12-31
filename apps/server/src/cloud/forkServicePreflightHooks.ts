/**
 * Fork add-on(host-releases): fork runtime version default, launcher-protocol
 * upgrade guidance, and fork migration/direct-install preflight hooks extracted
 * from `servicePreflight.ts`.
 *
 * @module cloud/forkServicePreflightHooks
 */
import { forkLauncherProtocolBlocked } from "./bootServiceGuards.ts";
import { checkForkServicePreflight } from "./forkServicePreflight.ts";
import { SERVICE_RUNTIME_VERSION } from "./runtimeVersion.ts";
import { isSupportedLauncherProtocol } from "./serviceProtocol.ts";
import type { ServicePreflightResult, ServicePreflightTrial } from "./servicePreflight.ts";

export interface ForkServicePreflightInput {
  readonly databasePath: string;
  readonly launcherProtocol: number;
  readonly trial?: ServicePreflightTrial | undefined;
  readonly version?: string | undefined;
  readonly rejectPendingMigrations?: boolean | undefined;
}

export interface UpstreamMigrationCheck {
  readonly reason?: string | undefined;
  readonly latest?: number | undefined;
  readonly preview?: boolean | undefined;
}

export function withForkServicePreflight(
  runUpstream: (
    input: {
      readonly databasePath: string;
      readonly launcherProtocol: number;
      readonly trial?: ServicePreflightTrial | undefined;
      readonly version: string;
    },
    checkMigrations: (migrationCheck: UpstreamMigrationCheck) => ServicePreflightResult | undefined,
  ) => ServicePreflightResult,
): (input: ForkServicePreflightInput) => ServicePreflightResult {
  return (input) => {
    const version = input.version ?? SERVICE_RUNTIME_VERSION;
    if (!isSupportedLauncherProtocol(input.launcherProtocol)) {
      const forkBlocked = forkLauncherProtocolBlocked(input.launcherProtocol, version);
      if (forkBlocked) return forkBlocked;
    }
    return runUpstream({ ...input, version }, (migrationCheck) => {
      if (migrationCheck.reason) {
        return {
          status: "blocked",
          version,
          reason: migrationCheck.reason,
          untilRestart: true,
        };
      }
      return checkForkServicePreflight({
        databasePath: input.databasePath,
        version,
        upstreamLatest: migrationCheck.latest ?? 0,
        upstreamPreview: migrationCheck.preview ?? false,
        rejectPendingMigrations: input.rejectPendingMigrations,
      });
    });
  };
}
