/**
 * Fork settings search catalog entries aggregated for settingsSearch.ts.
 * Fork add-on: core (bridges save-to-notes, agent-instructions, and thread-retention).
 * @module forkSettingsSearchHooks
 */
import { AGENT_INSTRUCTIONS_SETTINGS_SEARCH_ITEMS } from "../../agent-instructions/agentInstructionsSettingsSearch";
import { SAVE_TO_NOTES_SETTINGS_SEARCH_ITEMS } from "../../save-to-notes/saveToNotesSettingsSearch";
import { THREAD_RETENTION_SETTINGS_SEARCH_ITEMS } from "../../thread-retention/threadRetentionSettingsSearch";
import type { SettingsSearchItem } from "./settingsSearch";

export const FORK_SETTINGS_SEARCH_ITEMS = [
  ...SAVE_TO_NOTES_SETTINGS_SEARCH_ITEMS,
  ...AGENT_INSTRUCTIONS_SETTINGS_SEARCH_ITEMS,
  ...THREAD_RETENTION_SETTINGS_SEARCH_ITEMS,
] as const satisfies ReadonlyArray<SettingsSearchItem>;
