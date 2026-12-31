/**
 * Fork helpers for versionSkew.ts (same-nightly fork build mismatch detection).
 * Fork add-on: host-releases.
 * @module forkVersionSkewHooks
 */
import {
  environmentRuntimeVersion,
  type ExecutionEnvironmentDescriptor,
} from "@t3tools/contracts/environment";
import { mSource, msg } from "gt-react";

import type { MessageResolver } from "./i18n/messages";
import { resolveVersionMismatch, type VersionMismatch } from "./versionSkew";

/**
 * A fork host release targets `<nightly>+<fork build>`. A host on that nightly from
 * another fork build is behind too, which semver alone cannot see.
 */
export function resolveRuntimeVersionMismatch(
  environment:
    | Pick<ExecutionEnvironmentDescriptor, "serverVersion" | "forkBuild">
    | null
    | undefined,
  target: string,
  resolve: MessageResolver = mSource,
): VersionMismatch | null {
  if (!environment) return null;
  const [targetVersion = target, targetBuild] = target.split("+", 2);
  const nightly = resolveVersionMismatch(environment.serverVersion, targetVersion, resolve);
  const otherBuild =
    targetBuild !== undefined &&
    environment.serverVersion === targetVersion &&
    environment.forkBuild !== targetBuild;
  if (nightly === null && !otherBuild) return null;
  return {
    clientVersion: target,
    serverVersion: environmentRuntimeVersion(environment),
    hint: resolve(
      msg("Version mismatch. Try syncing the client and server to the same T3 Code version."),
    ),
  };
}
