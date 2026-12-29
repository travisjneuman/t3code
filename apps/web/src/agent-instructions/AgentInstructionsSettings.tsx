/* oxlint-disable t3code/no-untranslated-copy -- Fork add-on UI stays English-only. */
/**
 * Settings → Threads, Agents: delegation, verification, and instruction rows
 * with scope overrides and presets. Fork add-on: agent instructions.
 */
import {
  type AgentAutonomy,
  type AgentDelegationMode,
  type AgentPushPolicy,
  type AgentReportStyle,
  type AgentReviewRounds,
  type AgentVerification,
  type AgentWorkerWorkspace,
  agentPresetForThread,
  agentPresetOverriddenKeys,
  agentPresetValues,
  AGENT_PROJECT_SCOPED_SETTING_KEYS,
  DEFAULT_AGENT_DELEGATION_DEPTH,
  DEFAULT_AGENT_MAIN_RESERVE_PERCENT,
  DEFAULT_AGENT_PARALLEL_WORKERS,
  isBuiltinAgentPreset,
  MAX_AGENT_DELEGATION_DEPTH,
  MIN_AGENT_DELEGATION_DEPTH,
} from "@t3tools/contracts/forkExports";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { ServerProvider } from "@t3tools/contracts/server";
import { useEffect, useRef, useState } from "react";

import {
  SettingResetButton,
  SettingsRow,
  SettingsSection,
} from "../components/settings/settingsLayout";
import { ScopedSwitch } from "../components/settings/ScopedSwitch";
import { useSettingsScope } from "../components/settings/SettingsScopeContext";
import { useSearchableSetting } from "../components/settings/settingsSearch";
import { useScopedModelDisabledReason } from "../components/settings/useScopedModelAvailability";
import {
  useScopedSettings,
  useScopedSettingsMixed,
  useUpdateScopedSettings,
} from "../components/settings/useScopedSettings";
import { Input } from "../components/ui/input";
import { Switch } from "../components/ui/switch";
import { Textarea } from "../components/ui/textarea";
import { useStableCallback } from "../hooks/useStableCallback";
import {
  providerInstanceEntriesFor,
  resolveDefaultProviderModelSelection,
} from "../providerInstances";
import { useEnvironmentProviders } from "../state/environments";
import { EMPTY_SERVER_PROVIDERS } from "../state/server";
import { AgentInstructionsPreview } from "./AgentInstructionsPreview";
import { AgentPresetsControl } from "./AgentPresetsControl";
import { BalanceModelsControl } from "./BalanceModelsControl";
import { ChoiceSelect } from "./ChoiceSelect";
import { ParallelWorkersControl } from "./ParallelWorkersControl";
import { ProviderInstructionsControl } from "./ProviderInstructionsControl";
import { WorkerModelControl, type WorkerModelSettingKey } from "./WorkerModelControl";

const SETTING_LABELS: Record<(typeof AGENT_PROJECT_SCOPED_SETTING_KEYS)[number], string> = {
  agentDelegationMode: "Delegation",
  agentWorkerModelSelection: "Worker model",
  agentWorkerModelSelectionFixed: "Fixed worker targets",
  agentReviewWorkerModelSelection: "Review worker model",
  agentResearchWorkerModelSelection: "Research worker model",
  agentWorkerBalanceModels: "Balance workers",
  agentMainReservePercent: "Main agent reserve",
  workerQuotaFailoverEnabled: "Quota-aware auto-failover",
  agentMaxParallelWorkers: "Parallel workers",
  agentMaxDelegationDepth: "Delegation depth",
  agentReadOnlyReviewers: "Read-only reviewers",
  fleetWorkerRoutingEnabled: "Fleet worker routing", // Fork add-on(fleet-worker-routing)
  fleetWorkerPreferredHosts: "Preferred overflow hosts", // Fork add-on(fleet-worker-routing)
  fleetWorkerAvoidHosts: "Avoid overflow hosts", // Fork add-on(fleet-worker-routing)
  agentReviewRounds: "Review rounds",
  agentOrchestratorOwnsGit: "Orchestrator handles git",
  agentVerification: "Verification",
  agentPushPolicy: "Commit and push",
  agentWorkerWorkspace: "Worker workspace",
  agentWorkerTimeLimitMinutes: "Worker time limit",
  agentBlockNativeSubagents: "Block native subagents",
  agentAutonomy: "Autonomy",
  agentReportStyle: "Report style",
  agentInstructions: "Additional instructions",
  agentProviderInstructions: "Provider instructions",
};

const DELEGATION_OPTIONS: ReadonlyArray<readonly [AgentDelegationMode, string]> = [
  ["off", "Off (work alone)"],
  ["auto", "When useful"],
  ["always", "Always"],
];

const NO_LIMIT = "none";

const RESERVE_OPTIONS: ReadonlyArray<readonly [string, string]> = [
  ["0", "Off"],
  ...[10, 15, 20, 25, 30, 40, 50].map((percent) => [String(percent), `${percent}%`] as const),
];

const DELEGATION_DEPTH_OPTIONS: ReadonlyArray<readonly [string, string]> = Array.from(
  { length: MAX_AGENT_DELEGATION_DEPTH - MIN_AGENT_DELEGATION_DEPTH + 1 },
  (_, index) => {
    const depth = MIN_AGENT_DELEGATION_DEPTH + index;
    return [String(depth), depth === 1 ? "1 level" : `${depth} levels`] as const;
  },
);

// Rough per-worker memory: each worker is a full provider CLI process.
const WORKER_MEMORY_GB = { low: 0.3, high: 0.5 };
// Past this many workers in one checkout, edits to the same file get likely.
const SHARED_CHECKOUT_COMFORT = 12;

function formatGb(value: number): string {
  return value < 10 ? value.toFixed(1).replace(/\.0$/, "") : String(Math.round(value));
}

function workerModelLabel(
  providers: ReadonlyArray<ServerProvider>,
  selection: ModelSelection,
): string {
  const provider = providers.find((candidate) => candidate.instanceId === selection.instanceId);
  return provider?.models.find((model) => model.slug === selection.model)?.name ?? selection.model;
}

/** The Parallel workers row's note: what the count means and what it costs. */
function parallelWorkersNote(count: number | null, sharedCheckout: boolean): string {
  const parts = [
    "Most workers running at once under one thread's agent, counting workers that workers start. T3 refuses a delegation past the limit.",
  ];
  if (count !== null) {
    parts.push(
      `${count} at once is roughly ${formatGb(count * WORKER_MEMORY_GB.low)}–${formatGb(count * WORKER_MEMORY_GB.high)} GB of memory, since each worker is a full agent process${count > 1 ? `, and can use your plan's limits up to ${count}× as fast as one agent` : ""}.`,
    );
    if (sharedCheckout && count > SHARED_CHECKOUT_COMFORT) {
      parts.push(
        "Workers share one checkout, so more of them means more chance two edit the same file.",
      );
    }
  }
  return parts.join(" ");
}

const WORKER_WORKSPACE_OPTIONS: ReadonlyArray<readonly [AgentWorkerWorkspace, string]> = [
  ["shared", "Shared checkout"],
  ["worktree", "Worktree per worker"],
];

const WORKER_TIME_LIMIT_OPTIONS: ReadonlyArray<readonly [string, string]> = [
  [NO_LIMIT, "No limit"],
  ...[5, 10, 15, 30, 45].map((minutes) => [String(minutes), `${minutes} min`] as const),
  ...[60, 90, 120, 180, 240, 480].map((minutes) => [String(minutes), `${minutes / 60} h`] as const),
];

const REVIEW_ROUND_OPTIONS: ReadonlyArray<readonly [AgentReviewRounds, string]> = [
  ["agent", "Agent decides"],
  ["once", "One round"],
  ["until-clean", "Until clean"],
];

const VERIFICATION_OPTIONS: ReadonlyArray<readonly [AgentVerification, string]> = [
  ["project", "Project rules"],
  ["review", "Review only"],
  ["targeted", "Targeted checks"],
  ["full", "Full checks"],
];

const PUSH_POLICY_OPTIONS: ReadonlyArray<readonly [AgentPushPolicy, string]> = [
  ["project", "Project rules"],
  ["never", "Never"],
  ["after-change", "After each change"],
];

const AUTONOMY_OPTIONS: ReadonlyArray<readonly [AgentAutonomy, string]> = [
  ["project", "Project rules"],
  ["autonomous", "Work without asking"],
  ["ask-risky", "Ask before risky steps"],
  ["ask-changes", "Ask before any change"],
];

const REPORT_STYLE_OPTIONS: ReadonlyArray<readonly [AgentReportStyle, string]> = [
  ["project", "Project rules"],
  ["terse", "Terse"],
  ["standard", "Standard"],
  ["detailed", "Detailed"],
];

export function AgentInstructionsSettingsSection() {
  const searchableSetting = useSearchableSetting();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const { environment, targets, target } = useSettingsScope();
  const mixedDelegation = useScopedSettingsMixed(["agentDelegationMode"]);
  const mixedParallel = useScopedSettingsMixed(["agentMaxParallelWorkers"]);
  const mixedWorkspace = useScopedSettingsMixed(["agentWorkerWorkspace"]);
  const mixedTimeLimit = useScopedSettingsMixed(["agentWorkerTimeLimitMinutes"]);
  const mixedBlockNative = useScopedSettingsMixed(["agentBlockNativeSubagents"]);
  const mixedAutonomy = useScopedSettingsMixed(["agentAutonomy"]);
  const mixedReportStyle = useScopedSettingsMixed(["agentReportStyle"]);
  const mixedReviewRounds = useScopedSettingsMixed(["agentReviewRounds"]);
  const mixedReadOnly = useScopedSettingsMixed(["agentReadOnlyReviewers"]);
  const mixedFleetWorkerRouting = useScopedSettingsMixed(["fleetWorkerRoutingEnabled"]); // Fork add-on(fleet-worker-routing)
  const mixedPreferredHosts = useScopedSettingsMixed(["fleetWorkerPreferredHosts"]); // Fork add-on(fleet-worker-routing)
  const mixedAvoidHosts = useScopedSettingsMixed(["fleetWorkerAvoidHosts"]); // Fork add-on(fleet-worker-routing)
  const mixedDepth = useScopedSettingsMixed(["agentMaxDelegationDepth"]);
  const mixedGit = useScopedSettingsMixed(["agentOrchestratorOwnsGit"]);
  const mixedFixedWorkerTargets = useScopedSettingsMixed(["agentWorkerModelSelectionFixed"]);
  const mixedVerification = useScopedSettingsMixed(["agentVerification"]);
  const mixedPushPolicy = useScopedSettingsMixed(["agentPushPolicy"]);
  const mixedInstructions = useScopedSettingsMixed(["agentInstructions"]);
  const mixedReserve = useScopedSettingsMixed(["agentMainReservePercent"]);
  const scopeKey = targets.map((entry) => `${entry.environmentId}:${entry.projectId}`).join(",");

  const providersByEnvironment = useEnvironmentProviders();
  const providers =
    (environment ? providersByEnvironment.get(environment.environmentId) : undefined) ??
    EMPTY_SERVER_PROVIDERS;
  const entries = providerInstanceEntriesFor(providers, settings, target?.projectId ?? null);
  const modelDisabledReason = useScopedModelDisabledReason(
    "defaultModelSelection",
    settings,
    entries,
  );
  const delegating = mixedDelegation || settings.agentDelegationMode !== "off";
  const workerSeed = resolveDefaultProviderModelSelection(
    providers,
    settings.agentWorkerModelSelection ?? settings.defaultModelSelection,
  );
  const modelControl = { providers, entries, modelDisabledReason };
  const defaultPreset = agentPresetForThread(settings, []);
  const defaultOverrides =
    defaultPreset === undefined ? [] : agentPresetOverriddenKeys(defaultPreset, settings);
  // Delegation lays the default preset over these rows, so a row can name a model no worker gets.
  const presetModelNote = (key: WorkerModelSettingKey, offLabel: string) => {
    if (defaultPreset === undefined || !defaultOverrides.includes(key)) return null;
    const presetValue = agentPresetValues(defaultPreset)[key] ?? null;
    const current = settings[key];
    const value =
      presetValue === null
        ? offLabel
        : current !== null &&
            current.instanceId === presetValue.instanceId &&
            current.model === presetValue.model
          ? `${workerModelLabel(providers, presetValue)} with other options`
          : workerModelLabel(providers, presetValue);
    return (
      <span className="mt-1 block text-warning-foreground">
        Threads without a preset choice use the default preset, {defaultPreset.name}, which sets
        this to {value}.
      </span>
    );
  };

  return (
    <SettingsSection id="agents" title="Agents">
      <SettingsRow
        {...searchableSetting("agent-presets")}
        description={
          <>
            Applies preset values to this scope. Claude applies next turn; Pi and Codex on new
            sessions.
            {defaultOverrides.length > 0 ? (
              <span className="mt-1 block text-warning-foreground">
                Default preset {defaultPreset?.name} overrides:{" "}
                {defaultOverrides.map((key) => SETTING_LABELS[key]).join(", ")}.
                {defaultPreset && !isBuiltinAgentPreset(defaultPreset.id)
                  ? ` Save writes these values to ${defaultPreset.name}.`
                  : null}
              </span>
            ) : null}
          </>
        }
        control={<AgentPresetsControl />}
      />

      <SettingsRow
        serverScoped
        settingKeys={["agentDelegationMode"]}
        {...searchableSetting("agent-delegation")}
        description="How the thread's agent hands work to other agents. Off has it work alone: T3 refuses delegate_task and turns off native subagents. These rules win over conflicting CLAUDE.md or AGENTS.md rules."
        resetAction={
          settings.agentDelegationMode !== "auto" ? (
            <SettingResetButton
              ariaLabel="Reset delegation to default"
              onClick={() => updateSettings({ agentDelegationMode: "auto" })}
            />
          ) : null
        }
        control={
          <ChoiceSelect
            value={mixedDelegation ? null : settings.agentDelegationMode}
            options={DELEGATION_OPTIONS}
            ariaLabel="Delegation"
            onChange={(value) => updateSettings({ agentDelegationMode: value })}
          />
        }
      />

      {delegating ? (
        <>
          <SettingsRow
            serverScoped
            settingKeys={["agentWorkerModelSelection"]}
            {...searchableSetting("agent-worker-model")}
            description={
              <>
                Provider and model for delegated workers. Off runs workers on the thread's model. T3
                uses it whenever the agent leaves out a target.
                {presetModelNote("agentWorkerModelSelection", "Off (the thread's model)")}
              </>
            }
            control={
              <WorkerModelControl
                settingKey="agentWorkerModelSelection"
                label="Worker model"
                seed={resolveDefaultProviderModelSelection(
                  providers,
                  settings.defaultModelSelection,
                )}
                {...modelControl}
              />
            }
          />

          <SettingsRow
            serverScoped
            settingKeys={["agentWorkerModelSelectionFixed"]}
            {...searchableSetting("agent-fixed-worker-targets")}
            description="Enforces configured role or Worker models and rejects other targets. Roles without a target are refused. Does not change the main model or native subagents."
            resetAction={
              settings.agentWorkerModelSelectionFixed ? (
                <SettingResetButton
                  ariaLabel="Reset fixed worker targets to default"
                  onClick={() => updateSettings({ agentWorkerModelSelectionFixed: false })}
                />
              ) : null
            }
            control={
              <Switch
                mixed={mixedFixedWorkerTargets}
                checked={mixedFixedWorkerTargets ? false : settings.agentWorkerModelSelectionFixed}
                onCheckedChange={(checked) =>
                  updateSettings({ agentWorkerModelSelectionFixed: Boolean(checked) })
                }
                aria-label="Fixed worker targets"
              />
            }
          />

          <SettingsRow
            serverScoped
            settingKeys={["agentReviewWorkerModelSelection"]}
            {...searchableSetting("agent-review-worker-model")}
            description={
              <>
                Model for review workers. Off uses the worker model.
                {presetModelNote("agentReviewWorkerModelSelection", "Off (the worker model)")}
              </>
            }
            control={
              <WorkerModelControl
                settingKey="agentReviewWorkerModelSelection"
                label="Review worker model"
                seed={workerSeed}
                {...modelControl}
              />
            }
          />

          <SettingsRow
            serverScoped
            settingKeys={["agentResearchWorkerModelSelection"]}
            {...searchableSetting("agent-research-worker-model")}
            description={
              <>
                Model for research workers. Off uses the worker model.
                {presetModelNote("agentResearchWorkerModelSelection", "Off (the worker model)")}
              </>
            }
            control={
              <WorkerModelControl
                settingKey="agentResearchWorkerModelSelection"
                label="Research worker model"
                seed={workerSeed}
                {...modelControl}
              />
            }
          />

          <SettingsRow
            serverScoped
            settingKeys={["agentWorkerBalanceModels"]}
            {...searchableSetting("agent-worker-balance")}
            description="With two or more models, each worker goes to the one most ahead of its subscription's weekly pace, never one at a usage limit. Fixed worker targets turns this off."
            resetAction={
              settings.agentWorkerBalanceModels.length > 0 ? (
                <SettingResetButton
                  ariaLabel="Reset balance workers to default"
                  onClick={() => updateSettings({ agentWorkerBalanceModels: [] })}
                />
              ) : null
            }
            control={
              <BalanceModelsControl
                suggestions={[
                  settings.agentWorkerModelSelection,
                  settings.agentReviewWorkerModelSelection,
                  settings.agentResearchWorkerModelSelection,
                  settings.defaultModelSelection,
                  workerSeed,
                ]}
                {...modelControl}
              />
            }
          />

          {settings.agentWorkerBalanceModels.length > 1 ? (
            <SettingsRow
              serverScoped
              settingKeys={["agentMainReservePercent"]}
              {...searchableSetting("agent-main-reserve")}
              description="When the thread's agent's own subscription has this much of its week left or less, T3 sends no workers to it, even when the agent asks for that model, so the main thread keeps running."
              resetAction={
                settings.agentMainReservePercent !== DEFAULT_AGENT_MAIN_RESERVE_PERCENT ? (
                  <SettingResetButton
                    ariaLabel="Reset main agent reserve to default"
                    onClick={() =>
                      updateSettings({
                        agentMainReservePercent: DEFAULT_AGENT_MAIN_RESERVE_PERCENT,
                      })
                    }
                  />
                ) : null
              }
              control={
                <ChoiceSelect
                  value={mixedReserve ? null : String(settings.agentMainReservePercent)}
                  options={RESERVE_OPTIONS}
                  ariaLabel="Main agent reserve"
                  onChange={(value) => updateSettings({ agentMainReservePercent: Number(value) })}
                />
              }
            />
          ) : null}

          <SettingsRow
            serverScoped
            settingKeys={["workerQuotaFailoverEnabled"]}
            id="agent-worker-quota-failover"
            title="Quota-aware auto-failover"
            description="Automatically spill workers to the next healthy lab or fallback when the target hits 90% session or 95% weekly quota."
            resetAction={
              !settings.workerQuotaFailoverEnabled ? (
                <SettingResetButton
                  ariaLabel="Reset quota-aware auto-failover to default"
                  onClick={() => updateSettings({ workerQuotaFailoverEnabled: true })}
                />
              ) : null
            }
            control={
              <ScopedSwitch
                settingKeys={["workerQuotaFailoverEnabled"]}
                checked={settings.workerQuotaFailoverEnabled}
                onCheckedChange={(checked) =>
                  updateSettings({ workerQuotaFailoverEnabled: Boolean(checked) })
                }
                aria-label="Quota-aware auto-failover"
              />
            }
          />

          <SettingsRow
            serverScoped
            settingKeys={["agentMaxParallelWorkers"]}
            {...searchableSetting("agent-parallel-workers")}
            description={parallelWorkersNote(
              mixedParallel ? null : settings.agentMaxParallelWorkers,
              settings.agentWorkerWorkspace === "shared",
            )}
            resetAction={
              settings.agentMaxParallelWorkers !== DEFAULT_AGENT_PARALLEL_WORKERS ? (
                <SettingResetButton
                  ariaLabel="Reset parallel workers to default"
                  onClick={() =>
                    updateSettings({ agentMaxParallelWorkers: DEFAULT_AGENT_PARALLEL_WORKERS })
                  }
                />
              ) : null
            }
            control={
              <ParallelWorkersControl
                value={mixedParallel ? null : settings.agentMaxParallelWorkers}
                onChange={(value) => updateSettings({ agentMaxParallelWorkers: value })}
              />
            }
          />

          <SettingsRow
            serverScoped
            settingKeys={["agentMaxDelegationDepth"]}
            {...searchableSetting("agent-delegation-depth")}
            description="Max worker nesting levels. 1: only the main agent delegates; 2+: workers may delegate further. Parallel workers counts across all levels."
            resetAction={
              settings.agentMaxDelegationDepth !== DEFAULT_AGENT_DELEGATION_DEPTH ? (
                <SettingResetButton
                  ariaLabel="Reset delegation depth to default"
                  onClick={() =>
                    updateSettings({ agentMaxDelegationDepth: DEFAULT_AGENT_DELEGATION_DEPTH })
                  }
                />
              ) : null
            }
            control={
              <ChoiceSelect
                value={mixedDepth ? null : String(settings.agentMaxDelegationDepth)}
                options={DELEGATION_DEPTH_OPTIONS}
                ariaLabel="Delegation depth"
                onChange={(value) => updateSettings({ agentMaxDelegationDepth: Number(value) })}
              />
            }
          />

          <SettingsRow
            serverScoped
            settingKeys={["agentWorkerWorkspace"]}
            {...searchableSetting("agent-worker-workspace")}
            description="Shared checkout runs workers in the agent's own checkout. Worktree per worker gives each its own git worktree and branch from the current commit; the agent merges them."
            resetAction={
              settings.agentWorkerWorkspace !== "shared" ? (
                <SettingResetButton
                  ariaLabel="Reset worker workspace to default"
                  onClick={() => updateSettings({ agentWorkerWorkspace: "shared" })}
                />
              ) : null
            }
            control={
              <ChoiceSelect
                value={mixedWorkspace ? null : settings.agentWorkerWorkspace}
                options={WORKER_WORKSPACE_OPTIONS}
                ariaLabel="Worker workspace"
                onChange={(value) => updateSettings({ agentWorkerWorkspace: value })}
              />
            }
          />

          <SettingsRow
            serverScoped
            settingKeys={["agentWorkerTimeLimitMinutes"]}
            {...searchableSetting("agent-worker-time-limit")}
            description="T3 stops a worker still running after this long. A server restart forgets running limits."
            resetAction={
              settings.agentWorkerTimeLimitMinutes !== null ? (
                <SettingResetButton
                  ariaLabel="Reset worker time limit to default"
                  onClick={() => updateSettings({ agentWorkerTimeLimitMinutes: null })}
                />
              ) : null
            }
            control={
              <ChoiceSelect
                value={
                  mixedTimeLimit ? null : String(settings.agentWorkerTimeLimitMinutes ?? NO_LIMIT)
                }
                options={WORKER_TIME_LIMIT_OPTIONS}
                ariaLabel="Worker time limit"
                onChange={(value) =>
                  updateSettings({
                    agentWorkerTimeLimitMinutes: value === NO_LIMIT ? null : Number(value),
                  })
                }
              />
            }
          />

          <SettingsRow
            serverScoped
            settingKeys={["agentReviewRounds"]}
            {...searchableSetting("agent-review-rounds")}
            description="Review passes over the finished work, each by a fresh review worker."
            resetAction={
              settings.agentReviewRounds !== "agent" ? (
                <SettingResetButton
                  ariaLabel="Reset review rounds to default"
                  onClick={() => updateSettings({ agentReviewRounds: "agent" })}
                />
              ) : null
            }
            control={
              <ChoiceSelect
                value={mixedReviewRounds ? null : settings.agentReviewRounds}
                options={REVIEW_ROUND_OPTIONS}
                ariaLabel="Review rounds"
                onChange={(value) => updateSettings({ agentReviewRounds: value })}
              />
            }
          />

          <SettingsRow
            serverScoped
            settingKeys={["agentReadOnlyReviewers"]}
            {...searchableSetting("agent-read-only-reviewers")}
            description="Review and research workers are told not to edit files, commit, or push, in their instructions and at the top of their task. An instruction, not a sandbox."
            resetAction={
              settings.agentReadOnlyReviewers ? (
                <SettingResetButton
                  ariaLabel="Reset read-only reviewers to default"
                  onClick={() => updateSettings({ agentReadOnlyReviewers: false })}
                />
              ) : null
            }
            control={
              <Switch
                mixed={mixedReadOnly}
                checked={mixedReadOnly ? false : settings.agentReadOnlyReviewers}
                onCheckedChange={(checked) =>
                  updateSettings({ agentReadOnlyReviewers: Boolean(checked) })
                }
                aria-label="Read-only reviewers"
              />
            }
          />

          {/* Fork add-on(fleet-worker-routing) */}
          <SettingsRow
            serverScoped
            settingKeys={["fleetWorkerRoutingEnabled"]}
            id="agent-fleet-worker-routing"
            title="Fleet worker routing"
            description="When this host is busy, check linked environments for the same linked project and recommend an idle peer for read-only or advisory workers. Falls back silently to local when no peer is ready."
            resetAction={
              settings.fleetWorkerRoutingEnabled ? (
                <SettingResetButton
                  ariaLabel="Reset fleet worker routing to default"
                  onClick={() => updateSettings({ fleetWorkerRoutingEnabled: false })}
                />
              ) : null
            }
            control={
              <Switch
                mixed={mixedFleetWorkerRouting}
                checked={mixedFleetWorkerRouting ? false : settings.fleetWorkerRoutingEnabled}
                onCheckedChange={(checked) =>
                  updateSettings({ fleetWorkerRoutingEnabled: Boolean(checked) })
                }
                aria-label="Fleet worker routing"
              />
            }
          />

          <SettingsRow
            serverScoped
            settingKeys={["fleetWorkerPreferredHosts"]}
            id="agent-fleet-preferred-hosts"
            title="Preferred overflow hosts"
            description="Comma-separated hostnames, labels, or environment IDs in priority order for automatic overflow (idle peers still win over busy ones)."
            resetAction={
              mixedPreferredHosts || settings.fleetWorkerPreferredHosts.length > 0 ? (
                <SettingResetButton
                  ariaLabel="Reset preferred overflow hosts to default"
                  onClick={() => updateSettings({ fleetWorkerPreferredHosts: [] })}
                />
              ) : null
            }
            control={
              <HostListInput
                key={`${scopeKey}:preferred`}
                ariaLabel="Preferred overflow hosts"
                savedValue={settings.fleetWorkerPreferredHosts}
                mixed={mixedPreferredHosts}
                placeholder="tjn-desk, tjn-yoga, tjn-omarchy"
                onSave={(next) => updateSettings({ fleetWorkerPreferredHosts: next })}
              />
            }
          />

          <SettingsRow
            serverScoped
            settingKeys={["fleetWorkerAvoidHosts"]}
            id="agent-fleet-avoid-hosts"
            title="Avoid overflow hosts"
            description="Comma-separated hostnames, labels, or environment IDs never chosen for automatic overflow; if this host matches, advisory work offloads."
            resetAction={
              mixedAvoidHosts || settings.fleetWorkerAvoidHosts.length > 0 ? (
                <SettingResetButton
                  ariaLabel="Reset avoid overflow hosts to default"
                  onClick={() => updateSettings({ fleetWorkerAvoidHosts: [] })}
                />
              ) : null
            }
            control={
              <HostListInput
                key={`${scopeKey}:avoid`}
                ariaLabel="Avoid overflow hosts"
                savedValue={settings.fleetWorkerAvoidHosts}
                mixed={mixedAvoidHosts}
                placeholder="tjn-serve, tjn.mpm"
                onSave={(next) => updateSettings({ fleetWorkerAvoidHosts: next })}
              />
            }
          />

          <SettingsRow
            serverScoped
            settingKeys={["agentOrchestratorOwnsGit"]}
            {...searchableSetting("agent-git-owner")}
            description="The delegating agent commits and publishes; workers never commit or push."
            resetAction={
              !settings.agentOrchestratorOwnsGit ? (
                <SettingResetButton
                  ariaLabel="Reset git ownership to default"
                  onClick={() => updateSettings({ agentOrchestratorOwnsGit: true })}
                />
              ) : null
            }
            control={
              <Switch
                mixed={mixedGit}
                checked={mixedGit ? false : settings.agentOrchestratorOwnsGit}
                onCheckedChange={(checked) =>
                  updateSettings({ agentOrchestratorOwnsGit: Boolean(checked) })
                }
                aria-label="Orchestrator handles git"
              />
            }
          />
        </>
      ) : null}

      <SettingsRow
        serverScoped
        settingKeys={["agentVerification"]}
        {...searchableSetting("agent-verification")}
        description="How agents check their work. Project rules adds nothing, so CLAUDE.md or AGENTS.md decides."
        resetAction={
          settings.agentVerification !== "project" ? (
            <SettingResetButton
              ariaLabel="Reset verification to default"
              onClick={() => updateSettings({ agentVerification: "project" })}
            />
          ) : null
        }
        control={
          <ChoiceSelect
            value={mixedVerification ? null : settings.agentVerification}
            options={VERIFICATION_OPTIONS}
            ariaLabel="Verification"
            onChange={(value) => updateSettings({ agentVerification: value })}
          />
        }
      />

      <SettingsRow
        serverScoped
        settingKeys={["agentPushPolicy"]}
        {...searchableSetting("agent-push-policy")}
        description="When agents commit and push. Project rules adds nothing, so CLAUDE.md or AGENTS.md decides."
        resetAction={
          settings.agentPushPolicy !== "project" ? (
            <SettingResetButton
              ariaLabel="Reset commit and push to default"
              onClick={() => updateSettings({ agentPushPolicy: "project" })}
            />
          ) : null
        }
        control={
          <ChoiceSelect
            value={mixedPushPolicy ? null : settings.agentPushPolicy}
            options={PUSH_POLICY_OPTIONS}
            ariaLabel="Commit and push"
            onChange={(value) => updateSettings({ agentPushPolicy: value })}
          />
        }
      />

      <SettingsRow
        serverScoped
        settingKeys={["agentBlockNativeSubagents"]}
        {...searchableSetting("agent-block-native-subagents")}
        description="Agents use only T3's delegate_task, never their harness's own subagents. T3 turns those tools off for Claude and Codex; other providers get the rule as an instruction."
        resetAction={
          settings.agentBlockNativeSubagents ? (
            <SettingResetButton
              ariaLabel="Reset block native subagents to default"
              onClick={() => updateSettings({ agentBlockNativeSubagents: false })}
            />
          ) : null
        }
        control={
          <Switch
            mixed={mixedBlockNative}
            checked={mixedBlockNative ? false : settings.agentBlockNativeSubagents}
            onCheckedChange={(checked) =>
              updateSettings({ agentBlockNativeSubagents: Boolean(checked) })
            }
            aria-label="Block native subagents"
          />
        }
      />

      <SettingsRow
        serverScoped
        settingKeys={["agentAutonomy"]}
        {...searchableSetting("agent-autonomy")}
        description="What agents check with you about first. An instruction; use the composer's access mode for hard approvals."
        resetAction={
          settings.agentAutonomy !== "project" ? (
            <SettingResetButton
              ariaLabel="Reset autonomy to default"
              onClick={() => updateSettings({ agentAutonomy: "project" })}
            />
          ) : null
        }
        control={
          <ChoiceSelect
            value={mixedAutonomy ? null : settings.agentAutonomy}
            options={AUTONOMY_OPTIONS}
            ariaLabel="Autonomy"
            onChange={(value) => updateSettings({ agentAutonomy: value })}
          />
        }
      />

      <SettingsRow
        serverScoped
        settingKeys={["agentReportStyle"]}
        {...searchableSetting("agent-report-style")}
        description="How much agents write when they finish."
        resetAction={
          settings.agentReportStyle !== "project" ? (
            <SettingResetButton
              ariaLabel="Reset report style to default"
              onClick={() => updateSettings({ agentReportStyle: "project" })}
            />
          ) : null
        }
        control={
          <ChoiceSelect
            value={mixedReportStyle ? null : settings.agentReportStyle}
            options={REPORT_STYLE_OPTIONS}
            ariaLabel="Report style"
            onChange={(value) => updateSettings({ agentReportStyle: value })}
          />
        }
      />

      <SettingsRow
        serverScoped
        settingKeys={["agentInstructions"]}
        {...searchableSetting("agent-instructions")}
        description="Anything else every agent should follow, added after the rules above. Claude picks up changes on its next message; running Pi sessions keep the instructions they started with."
        resetAction={
          mixedInstructions || settings.agentInstructions !== "" ? (
            <SettingResetButton
              ariaLabel="Reset additional instructions to default"
              onClick={() => updateSettings({ agentInstructions: "" })}
            />
          ) : null
        }
      >
        <div className="mt-3 max-w-2xl pb-3.5">
          <AgentInstructionsTextarea
            key={scopeKey}
            savedValue={settings.agentInstructions}
            mixed={mixedInstructions}
            onSave={(next) => updateSettings({ agentInstructions: next })}
          />
        </div>
      </SettingsRow>

      <SettingsRow
        serverScoped
        settingKeys={["agentProviderInstructions"]}
        {...searchableSetting("agent-provider-instructions")}
        description="Text only one provider's agents receive, after the additional instructions. A dot marks providers that have some."
        resetAction={
          Object.values(settings.agentProviderInstructions).some((text) => text !== "") ? (
            <SettingResetButton
              ariaLabel="Reset provider instructions to default"
              onClick={() =>
                updateSettings({
                  agentProviderInstructions: Object.fromEntries(
                    Object.keys(settings.agentProviderInstructions).map((kind) => [kind, ""]),
                  ),
                })
              }
            />
          ) : null
        }
      >
        <ProviderInstructionsControl providers={providers} scopeKey={scopeKey} />
      </SettingsRow>

      <SettingsRow
        {...searchableSetting("agent-preview")}
        description="The instructions these settings give every agent, for the scope picked above."
        control={<AgentInstructionsPreview />}
      />
    </SettingsSection>
  );
}

/**
 * Controlled draft textarea keyed by scope so background setting pushes never
 * remount mid-typing and scope switches reset the edited state cleanly.
 */
function AgentInstructionsTextarea({
  savedValue,
  mixed,
  onSave,
}: {
  readonly savedValue: string;
  readonly mixed: boolean;
  readonly onSave: (next: string) => void;
}) {
  const [draft, setDraft] = useState<string | null>(null);
  const draftRef = useRef<string | null>(null);
  const commit = useStableCallback(() => {
    const currentDraft = draftRef.current;
    if (currentDraft === null) return;
    draftRef.current = null;
    setDraft(null);
    const next = currentDraft.trim();
    if (mixed ? next !== "" : next !== savedValue) {
      onSave(next);
    }
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- flushes unsaved draft text to settings on browser pagehide
  useEffect(() => {
    window.addEventListener("pagehide", commit);
    return () => window.removeEventListener("pagehide", commit);
  }, [commit]);

  return (
    <Textarea
      aria-label="Additional instructions"
      rows={4}
      value={draft ?? (mixed ? "" : savedValue)}
      placeholder={
        mixed
          ? "Mixed. Enter instructions to apply to all selected targets."
          : "Run the project's formatter before reporting back."
      }
      onChange={(event) => {
        draftRef.current = event.target.value;
        setDraft(event.target.value);
      }}
      onBlur={commit}
    />
  );
}

function parseHostList(raw: string): ReadonlyArray<string> {
  const seen = new Set<string>();
  const hosts: string[] = [];
  for (const part of raw.split(",")) {
    const trimmed = part.trim();
    if (trimmed.length === 0) continue;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    hosts.push(trimmed);
  }
  return hosts;
}

/**
 * Controlled comma-separated host list input keyed by scope so background setting
 * pushes never reset typing and scope switches clear drafts cleanly.
 */
function HostListInput({
  ariaLabel,
  savedValue,
  mixed,
  placeholder,
  onSave,
}: {
  readonly ariaLabel: string;
  readonly savedValue: ReadonlyArray<string>;
  readonly mixed: boolean;
  readonly placeholder: string;
  readonly onSave: (next: ReadonlyArray<string>) => void;
}) {
  const [draft, setDraft] = useState<string | null>(null);
  const draftRef = useRef<string | null>(null);
  const commit = useStableCallback(() => {
    const currentDraft = draftRef.current;
    if (currentDraft === null) return;
    draftRef.current = null;
    setDraft(null);
    const next = parseHostList(currentDraft);
    const changed = mixed
      ? next.length > 0
      : next.length !== savedValue.length ||
        next.some((value, index) => value !== savedValue[index]);
    if (changed) {
      onSave(next);
    }
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- flushes unsaved host list draft to settings on browser pagehide
  useEffect(() => {
    window.addEventListener("pagehide", commit);
    return () => window.removeEventListener("pagehide", commit);
  }, [commit]);

  return (
    <Input
      aria-label={ariaLabel}
      size="sm"
      className="w-full @min-[32rem]/settings-row:w-64"
      value={draft ?? (mixed ? "" : savedValue.join(", "))}
      placeholder={mixed ? "Mixed" : placeholder}
      onChange={(event) => {
        draftRef.current = event.target.value;
        setDraft(event.target.value);
      }}
      onKeyDown={(event) => {
        if (event.key === "Enter") {
          commit();
        }
      }}
      onBlur={commit}
    />
  );
}
