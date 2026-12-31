/**
 * Fork helpers and settings sections for SettingsPanels.tsx.
 * Fork add-on: core (bridges agent-instructions, save-to-notes, session-lifetime, upstream-sync).
 *
 * @module forkSettingsPanelsHooks
 */
import type { DesktopUpdateState } from "@t3tools/contracts/ipc";

import { AgentInstructionsSettingsSection } from "../../agent-instructions/AgentInstructionsSettings";
import { SaveToNotesSettingsRows } from "../../save-to-notes/SaveToNotesSettings";
import { SessionLifetimeSettings } from "../../session-lifetime/SessionLifetimeSettings";
import { RepairAgentsSettings } from "../../source-updates/RepairAgentsSettings";
import {
  SOURCE_UPDATE_ACTION_LABELS,
  withSourceUpdateDescription,
} from "../../source-updates/sourceUpdateWording";
import { ForkAddOnsRow } from "./ForkAddOnsRow";

export {
  AgentInstructionsSettingsSection as ForkAgentInstructionsSection,
  ForkAddOnsRow as ForkAboutAddOns,
  SaveToNotesSettingsRows as ForkSaveToNotesRows,
};

/** Applies source-update wording to AboutVersionSection action labels and description. */
export function resolveForkSourceUpdateWording(
  updateState: DesktopUpdateState | null,
  actionLabel: Record<string, string>,
  fallbackDescription: string,
): string {
  if (updateState?.sourceUpdate) Object.assign(actionLabel, SOURCE_UPDATE_ACTION_LABELS);
  return withSourceUpdateDescription(updateState, fallbackDescription);
}

export function ForkMaintenanceExtras() {
  return (
    <>
      <SessionLifetimeSettings />
      <RepairAgentsSettings />
    </>
  );
}
