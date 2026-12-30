/**
 * The Repair agents setting: who a source update hands a merge conflict or a broken build to,
 * in order. Rows use the provider pickers, so models come from each provider's live list; the
 * setting stays one `<agent> <model> <effort>` line per agent, which the desktop app reads from
 * its own machine. Fork add-on: upstream sync.
 */
import {
  DEFAULT_REPAIR_AGENTS,
  formatRepairAgents,
  isRepairAgentEffort,
  parseRepairAgents,
  type RepairAgent,
  type RepairAgentKind,
  repairAgentLabel,
} from "@t3tools/contracts/forkExports";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import {
  createModelSelection,
  getModelSelectionStringOptionValue,
  getProviderOptionCurrentValue,
  getProviderOptionDescriptors,
} from "@t3tools/shared/model";
import { T, useGT } from "gt-react";
import { ChevronDownIcon, ChevronUpIcon, PlusIcon, XIcon } from "lucide-react";

import { WorkerModelPicker } from "../agent-instructions/WorkerModelControl";
import {
  SettingResetButton,
  SettingsRow,
  SettingsSection,
} from "../components/settings/settingsLayout";
import { useSettingsScope } from "../components/settings/SettingsScopeContext";
import { useScopedModelDisabledReason } from "../components/settings/useScopedModelAvailability";
import {
  useScopedSettings,
  useUpdateScopedSettings,
} from "../components/settings/useScopedSettings";
import { Button } from "../components/ui/button";
import { toastManager } from "../components/ui/toast";
import { getProviderModelCapabilities } from "../providerModels";
import { type ProviderInstanceEntry, providerInstanceEntriesFor } from "../providerInstances";
import { useEnvironmentProviders } from "../state/environments";
import { EMPTY_SERVER_PROVIDERS } from "../state/server";

const DRIVER_BY_AGENT: Readonly<Record<RepairAgentKind, string>> = {
  pi: "pi",
  claude: "claudeAgent",
};
const EFFORT_OPTION_BY_AGENT: Readonly<Record<RepairAgentKind, string>> = {
  pi: "thinking",
  claude: "effort",
};
const FALLBACK_EFFORT_BY_AGENT: Readonly<Record<RepairAgentKind, string>> = {
  pi: "medium",
  claude: "high",
};

const agentForDriver = (driver: ProviderDriverKind): RepairAgentKind | null =>
  driver === DRIVER_BY_AGENT.pi ? "pi" : driver === DRIVER_BY_AGENT.claude ? "claude" : null;

// Repairs run the plain `pi` and `claude` CLIs, so only each driver's default instance applies.
const repairEntryFor = (entries: ReadonlyArray<ProviderInstanceEntry>, agent: RepairAgentKind) =>
  entries.find((entry) => entry.isDefault && entry.driverKind === DRIVER_BY_AGENT[agent]);

const selectionForAgent = (
  agent: RepairAgent,
  entries: ReadonlyArray<ProviderInstanceEntry>,
): ModelSelection | null => {
  const entry = repairEntryFor(entries, agent.agent);
  return entry
    ? createModelSelection(entry.instanceId, agent.model, [
        { id: EFFORT_OPTION_BY_AGENT[agent.agent], value: agent.effort },
      ])
    : null;
};

/** The line a picked model becomes: its effort, else the model's default, else the agent's. */
const agentForSelection = (
  selection: ModelSelection,
  entries: ReadonlyArray<ProviderInstanceEntry>,
): RepairAgent | null => {
  const entry = entries.find((candidate) => candidate.instanceId === selection.instanceId);
  const agent = entry ? agentForDriver(entry.driverKind) : null;
  if (!entry || !agent) return null;
  const optionId = EFFORT_OPTION_BY_AGENT[agent];
  const descriptor = getProviderOptionDescriptors({
    caps: getProviderModelCapabilities(entry.models, selection.model, entry.driverKind),
  }).find((candidate) => candidate.id === optionId);
  const modelDefault = getProviderOptionCurrentValue(descriptor);
  const effort =
    [
      getModelSelectionStringOptionValue(selection, optionId),
      typeof modelDefault === "string" ? modelDefault : undefined,
    ].find((value) => value !== undefined && isRepairAgentEffort(agent, value)) ??
    FALLBACK_EFFORT_BY_AGENT[agent];
  return { agent, model: selection.model, effort };
};

const sameAgent = (left: RepairAgent, right: RepairAgent) =>
  left.agent === right.agent && left.model === right.model;

export function RepairAgentsSettings() {
  const gt = useGT();
  const { scope, environment, target, connectedEnvironments } = useSettingsScope();
  const settings = useScopedSettings();
  const value = settings.sourceUpdateRepairAgents;
  const updateSettings = useUpdateScopedSettings();
  const providersByEnvironment = useEnvironmentProviders();
  const providers = (
    (environment ? providersByEnvironment.get(environment.environmentId) : undefined) ??
    EMPTY_SERVER_PROVIDERS
  ).filter((provider) => agentForDriver(provider.driver) !== null);
  const entries = providerInstanceEntriesFor(providers, settings, target?.projectId ?? null).filter(
    (entry) => entry.isDefault,
  );
  const scopedDisabledReason = useScopedModelDisabledReason(
    "defaultModelSelection",
    settings,
    entries,
  );
  // The order belongs to the machine whose app builds from source, not to a project.
  if (scope.kind !== "all" && scope.kind !== "environment") return null;

  const saved = parseRepairAgents(value);
  const agents = saved.length > 0 ? saved : parseRepairAgents(DEFAULT_REPAIR_AGENTS);
  const save = (next: ReadonlyArray<RepairAgent>) =>
    updateSettings({ sourceUpdateRepairAgents: formatRepairAgents(next) });
  const move = (from: number, to: number) => {
    const next = [...agents];
    const [moved] = next.splice(from, 1);
    if (moved) next.splice(to, 0, moved);
    save(next);
  };
  const modelDisabledReason = (instanceId: ModelSelection["instanceId"], model: string) =>
    model === "default"
      ? gt`Repairs need a specific model, not the provider's default.`
      : scopedDisabledReason(instanceId, model);

  const nextAgent =
    parseRepairAgents(DEFAULT_REPAIR_AGENTS).find(
      (candidate) =>
        !agents.some((agent) => sameAgent(agent, candidate)) &&
        repairEntryFor(entries, candidate.agent) !== undefined,
    ) ??
    entries
      .flatMap((entry) => {
        const agent = agentForDriver(entry.driverKind);
        return agent
          ? entry.models.map((model) => ({
              agent,
              model: model.slug,
              effort: FALLBACK_EFFORT_BY_AGENT[agent],
            }))
          : [];
      })
      .find(
        (candidate) =>
          candidate.model !== "default" && !agents.some((agent) => sameAgent(agent, candidate)),
      );

  return (
    <SettingsSection title={gt`Source update repairs`}>
      <SettingsRow
        serverScoped
        settingKeys={["sourceUpdateRepairAgents"]}
        title={gt`Repair agents`}
        description={gt`Who fixes a merge conflict or a broken build during a source update, tried in order. Models come from Pi's and Claude Code's own lists. This Mac's app reads its own machine's list.`}
        resetAction={
          value !== DEFAULT_REPAIR_AGENTS ? (
            <SettingResetButton
              ariaLabel={gt`Reset repair agents to default`}
              onClick={() => updateSettings({ sourceUpdateRepairAgents: DEFAULT_REPAIR_AGENTS })}
            />
          ) : null
        }
      >
        <div className="mt-3 flex max-w-2xl flex-col gap-1.5 pb-3.5">
          {connectedEnvironments.length === 0 ? (
            <span className="text-sm text-muted-foreground">
              <T>Connect an environment to choose these models.</T>
            </span>
          ) : (
            <>
              {agents.map((agent, index) => {
                const selection = selectionForAgent(agent, entries);
                const number = index + 1;
                return (
                  <div
                    key={`${agent.agent}:${agent.model}`}
                    className="flex min-w-0 flex-wrap items-center gap-1.5"
                  >
                    {selection ? (
                      <WorkerModelPicker
                        stored={selection}
                        label={gt`Repair agent ${{ number }}`}
                        mixed={false}
                        onChange={(picked) => {
                          const next = agentForSelection(picked, entries);
                          const reason =
                            modelDisabledReason(picked.instanceId, picked.model) ??
                            (next &&
                            agents.some((entry, at) => at !== index && sameAgent(entry, next))
                              ? gt`That model is already in the list.`
                              : null);
                          if (reason) {
                            toastManager.add({
                              type: "error",
                              title: gt`Repair agent not saved`,
                              description: reason,
                            });
                            return;
                          }
                          if (next) save(agents.map((entry, at) => (at === index ? next : entry)));
                        }}
                        providers={providers}
                        entries={entries}
                        modelDisabledReason={modelDisabledReason}
                      />
                    ) : (
                      <span className="text-sm text-muted-foreground">
                        {gt`${{ agent: repairAgentLabel(agent) }}: that agent isn't set up in this environment.`}
                      </span>
                    )}
                    <Button
                      size="icon-xs"
                      variant="ghost"
                      aria-label={gt`Move repair agent ${{ number }} up`}
                      disabled={index === 0}
                      onClick={() => move(index, index - 1)}
                    >
                      <ChevronUpIcon />
                    </Button>
                    <Button
                      size="icon-xs"
                      variant="ghost"
                      aria-label={gt`Move repair agent ${{ number }} down`}
                      disabled={index === agents.length - 1}
                      onClick={() => move(index, index + 1)}
                    >
                      <ChevronDownIcon />
                    </Button>
                    <Button
                      size="icon-xs"
                      variant="ghost"
                      aria-label={gt`Remove repair agent ${{ number }}`}
                      disabled={agents.length === 1}
                      onClick={() => save(agents.filter((_, at) => at !== index))}
                    >
                      <XIcon />
                    </Button>
                  </div>
                );
              })}
              <div>
                <Button
                  size="xs"
                  variant="outline"
                  disabled={nextAgent === undefined}
                  onClick={() => {
                    if (nextAgent) save([...agents, nextAgent]);
                  }}
                >
                  <PlusIcon />
                  <T>Add agent</T>
                </Button>
              </div>
            </>
          )}
          <p className="mt-1 text-xs text-muted-foreground">
            {gt`In order: ${{ agents: agents.map(repairAgentLabel).join(" → ") }}`}
          </p>
        </div>
      </SettingsRow>
    </SettingsSection>
  );
}
