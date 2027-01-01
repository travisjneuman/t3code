/**
 * Fork helpers for __root.tsx (root hosts, host-label sync, and route crash escape button).
 * Fork add-on: core (bridges renamed-hosts and route-crash-escape).
 */
import { useRouter } from "@tanstack/react-router";
import { T } from "gt-react";
import type { ReactNode } from "react";

import { Button } from "../components/ui/button";
import { HostLabelSync } from "../connection/forkHostLabels";
import { ForkRootHosts } from "../forkRootHosts";

const FORK_ROOT_BRANCH: {
  readonly rootHosts: ReactNode;
  readonly hostLabelSync: ReactNode;
} = {
  rootHosts: <ForkRootHosts />,
  hostLabelSync: <HostLabelSync />,
};

/** Returns stable fork root host elements for RootRouteBranch. */
export function resolveForkRootBranch() {
  return FORK_ROOT_BRANCH;
}

/** Lets a user leave a crashing route instead of staying trapped on it. */
export function ForkRouteCrashEscapeButton() {
  const router = useRouter();
  return (
    <Button
      size="sm"
      variant="outline"
      onClick={() =>
        router.history.canGoBack() ? router.history.back() : void router.navigate({ to: "/" })
      }
    >
      <T>Go back</T>
    </Button>
  );
}
