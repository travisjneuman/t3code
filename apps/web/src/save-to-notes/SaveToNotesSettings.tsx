/**
 * Settings rows for Save to notes (server-side paths rendered in Settings -> Threads).
 * Fork add-on: save to notes.
 */
import { msg, useGT, useMessages, type Msg } from "gt-react";

import type { ScopedSettingsPatch } from "@t3tools/client-runtime/state/scoped-server-settings";
import { SettingResetButton, SettingsRow } from "../components/settings/settingsLayout";
import { useSearchableSetting } from "../components/settings/settingsSearch";
import {
  useScopedSettings,
  useScopedSettingsMixed,
  useUpdateScopedSettings,
} from "../components/settings/useScopedSettings";
import { DraftInput } from "../components/ui/draft-input";

interface FolderRowProps {
  readonly settingKey: "notesDirectory" | "savedThreadsDirectory";
  readonly searchId: "save-to-notes-notes-folder" | "save-to-notes-saved-threads-folder";
  readonly label: string | Msg;
  readonly description: string | Msg;
  readonly resetAriaLabel: string | Msg;
  readonly patch: (value: string) => ScopedSettingsPatch;
}

const ROWS: ReadonlyArray<FolderRowProps> = [
  {
    settingKey: "notesDirectory",
    searchId: "save-to-notes-notes-folder",
    label: msg("Notes folder"),
    description: msg`Where Save to notes, Summary asks the agent to file a note. The agent follows the folder's own ${{ agentsFile: "AGENTS.md" }} or ${{ claudeFile: "CLAUDE.md" }} to pick the spot. ${{ envVar: "${NAME}" }} uses this machine's environment variable.`,
    resetAriaLabel: msg("Reset notes folder to default"),
    patch: (value) => ({ notesDirectory: value }),
  },
  {
    settingKey: "savedThreadsDirectory",
    searchId: "save-to-notes-saved-threads-folder",
    label: msg("Saved threads folder"),
    description: msg`Where Save to notes, Full copy writes a thread's prompts and final answers, one file per thread. ${{ envVar: "${NAME}" }} uses this machine's environment variable.`,
    resetAriaLabel: msg("Reset saved threads folder to default"),
    patch: (value) => ({ savedThreadsDirectory: value }),
  },
];

function FolderRow({
  settingKey,
  searchId,
  label,
  description,
  resetAriaLabel,
  patch,
}: FolderRowProps) {
  const gt = useGT();
  const m = useMessages();
  const searchableSetting = useSearchableSetting();
  const value = useScopedSettings((settings) => settings[settingKey]);
  const mixed = useScopedSettingsMixed([settingKey]);
  const updateSettings = useUpdateScopedSettings();
  return (
    <SettingsRow
      serverScoped
      settingKeys={[settingKey]}
      {...searchableSetting(searchId)}
      description={m(description)}
      resetAction={
        value !== "" ? (
          <SettingResetButton
            ariaLabel={m(resetAriaLabel)}
            onClick={() => updateSettings(patch(""))}
          />
        ) : null
      }
      control={
        <DraftInput
          size="sm"
          className="w-full sm:w-72"
          value={mixed ? "" : value}
          onCommit={(next) => updateSettings(patch(next))}
          placeholder={mixed ? gt`Mixed` : gt`Not set`}
          spellCheck={false}
          aria-label={m(label)}
        />
      }
    />
  );
}

export function SaveToNotesSettingsRows() {
  return ROWS.map((row) => <FolderRow key={row.settingKey} {...row} />);
}
