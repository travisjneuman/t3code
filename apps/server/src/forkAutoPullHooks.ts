/**
 * Fork add-on(serve-efficiency): skips idle `autoPullProjects` SQLite project-shell
 * reads when neither global settings nor any project override enables `defaultAutoPull`.
 */
import type { ServerSettings } from "@t3tools/contracts/settings";

export function hasAnyAutoPullEnabled(
  settings: Pick<ServerSettings, "defaultAutoPull" | "projectSettingsOverrides">,
): boolean {
  if (settings.defaultAutoPull) return true;
  for (const entry of Object.values(settings.projectSettingsOverrides)) {
    if (entry.defaultAutoPull === true) return true;
  }
  return false;
}
