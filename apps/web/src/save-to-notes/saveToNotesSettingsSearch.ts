/* oxlint-disable t3code/no-untranslated-copy -- Fork add-on UI stays English-only. */
/**
 * Settings search entries for Save to notes folder rows, kept separate from UI
 * components so the search catalog stays lightweight. Fork add-on.
 */
import type { SettingsSearchItem } from "../components/settings/settingsSearch";

export const SAVE_TO_NOTES_SETTINGS_SEARCH_ITEMS = [
  {
    id: "save-to-notes-notes-folder",
    title: "Notes folder",
    to: "/settings/threads",
    scope: "environment-defaults",
    searchTerms: ["save to notes summary vault obsidian markdown folder path"],
  },
  {
    id: "save-to-notes-saved-threads-folder",
    title: "Saved threads folder",
    to: "/settings/threads",
    scope: "environment-defaults",
    searchTerms: ["save to notes full copy transcript prompts answers folder path"],
  },
] as const satisfies ReadonlyArray<SettingsSearchItem>;
