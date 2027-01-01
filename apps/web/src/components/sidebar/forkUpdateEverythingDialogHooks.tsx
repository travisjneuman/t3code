/**
 * Fork helpers for UpdateEverythingDialog.tsx (host-releases "after-this-app" label & sublabel).
 * Fork add-on: host-releases.
 */
import { msg, T } from "gt-react";
import type { ReactNode } from "react";

import type { UpdateEverythingRow } from "./updateEverything.logic";

export const FORK_UPDATE_APP_LABELS = {
  "after-this-app": msg("After this app"),
} as const;

/** Renders the secondary note for hosts rebuilt and updated after this app restarts. */
export function ForkUpdateAppSublabel({
  app,
}: {
  readonly app: UpdateEverythingRow["app"];
}): ReactNode {
  if (app !== "after-this-app") return null;
  return (
    <span className="block text-muted-foreground text-xs">
      <T>builds, then updates</T>
    </span>
  );
}
