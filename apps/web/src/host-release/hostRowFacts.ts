import { formatRelativeTimeLabel } from "@t3tools/client-runtime/relative-time";
import type { ServerConfig } from "@t3tools/contracts/server";
import { cliReleaseChannelOf } from "@t3tools/shared/cliRelease";
import { mSource } from "gt-react";

import {
  describeHostReleaseState,
  describeRuntimeVersion,
  type HostReleaseCheck,
  resolveHostReleaseState,
} from "./hostRelease";
import {
  type HostReleaseSource,
  hostReleaseSourceLabel,
  hostReleaseSourceOf,
} from "./hostReleaseSource";

type HostEnvironment = Pick<
  ServerConfig["environment"],
  "serverVersion" | "releaseSource" | "startedAt" | "forkBuild"
>;

/** Version, channel and release source, so a row says what it runs and where it updates from. */
export function hostRowSubtitle(
  serverVersion: string,
  environment: Pick<HostEnvironment, "releaseSource" | "forkBuild"> | undefined,
): string {
  return [
    // A fork host build names its commit, so two builds of one nightly read differently.
    environment?.forkBuild === undefined
      ? serverVersion
      : describeRuntimeVersion(`${serverVersion}+${environment.forkBuild}`),
    cliReleaseChannelOf(serverVersion),
    hostReleaseSourceLabel(hostReleaseSourceOf(environment ?? {})),
  ].join(" · ");
}

const UPDATES_FROM: Record<HostReleaseSource, string> = {
  fork: "Updates from locally staged fork builds",
  upstream: "Updates from upstream releases",
  custom: "Updates from a custom release source",
  unknown: "Update source not reported (older server)",
};

function describeStart(startedAt: string | undefined): string {
  const relative = startedAt === undefined ? "" : formatRelativeTimeLabel(startedAt, mSource);
  if (startedAt === undefined || relative === "") return "Start time not reported";
  const absolute = new Date(startedAt).toLocaleString([], {
    dateStyle: "medium",
    timeStyle: "short",
  });
  return `Started ${relative} (${absolute})`;
}

/** Lines appended to a row's status tooltip; empty until the host has reported its config. */
export function hostRowTooltipFacts(
  environment: HostEnvironment | undefined,
  check: HostReleaseCheck,
): string {
  if (environment === undefined) return "";
  const release = resolveHostReleaseState(environment, check);
  return [
    "",
    describeStart(environment.startedAt),
    UPDATES_FROM[hostReleaseSourceOf(environment)],
    // The tooltip already names an available update with both versions.
    ...(release.status === "update" ? [] : [describeHostReleaseState(release)]),
  ].join("\n");
}
