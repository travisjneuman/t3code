/**
 * The fork's server settings, spread into upstream's `ServerSettings` and
 * `ServerSettingsPatch` with one line each. Fork add-on; see
 * docs/internals/fork-add-ons.md.
 */
// fork-addons:begin export only
import { AgentServerSettingsFields, AgentSettingsPatchFields } from "./forkAgentSettings.ts"; // Fork add-on(agent-instructions)
import { SaveToNotesSettingsFields, SaveToNotesSettingsPatchFields } from "./saveToNotes.ts"; // Fork add-on(save-to-notes)
import {
  RepairAgentsSettingsFields, // Fork add-on(upstream-sync)
  RepairAgentsSettingsPatchFields, // Fork add-on(upstream-sync)
} from "./repairAgents.ts";
import {
  SessionLifetimeSettingsFields, // Fork add-on(session-lifetime)
  SessionLifetimeSettingsPatchFields, // Fork add-on(session-lifetime)
} from "./sessionLifetime.ts";
import {
  ThreadRetentionSettingsFields, // Fork add-on(thread-retention)
  ThreadRetentionSettingsPatchFields, // Fork add-on(thread-retention)
} from "./threadRetention.ts";
import {
  ToolLoopGuardSettingsFields, // Fork add-on(tool-loop-guard)
  ToolLoopGuardSettingsPatchFields, // Fork add-on(tool-loop-guard)
} from "./toolLoopGuard.ts";

export const ForkServerSettingsFields = {
  ...SaveToNotesSettingsFields, // Fork add-on(save-to-notes)
  ...AgentServerSettingsFields, // Fork add-on(agent-instructions)
  ...ThreadRetentionSettingsFields, // Fork add-on(thread-retention)
  ...SessionLifetimeSettingsFields, // Fork add-on(session-lifetime)
  ...RepairAgentsSettingsFields, // Fork add-on(upstream-sync)
  ...ToolLoopGuardSettingsFields, // Fork add-on(tool-loop-guard)
};

export const ForkServerSettingsPatchFields = {
  ...SaveToNotesSettingsPatchFields, // Fork add-on(save-to-notes)
  ...AgentSettingsPatchFields, // Fork add-on(agent-instructions)
  ...ThreadRetentionSettingsPatchFields, // Fork add-on(thread-retention)
  ...SessionLifetimeSettingsPatchFields, // Fork add-on(session-lifetime)
  ...RepairAgentsSettingsPatchFields, // Fork add-on(upstream-sync)
  ...ToolLoopGuardSettingsPatchFields, // Fork add-on(tool-loop-guard)
};
// fork-addons:end
