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
import { msg, part, plural, T, useGT, useMessages, Var } from "gt-react";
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
  agentDelegationMode: msg("Delegation"),
  agentWorkerModelSelection: msg("Worker model"),
  agentWorkerModelSelectionFixed: msg("Fixed worker targets"),
  agentReviewWorkerModelSelection: msg("Review worker model"),
  agentResearchWorkerModelSelection: msg("Research worker model"),
  agentWorkerBalanceModels: msg("Balance workers"),
  agentMainReservePercent: msg("Main agent reserve"),
  workerQuotaFailoverEnabled: msg("Quota-aware auto-failover"),
  allowPaidApiFailover: msg("Paid API failover"),
  agentMaxParallelWorkers: msg("Parallel workers"),
  agentMaxDelegationDepth: msg("Delegation depth"),
  agentReadOnlyReviewers: msg("Read-only reviewers"),
  fleetWorkerRoutingEnabled: msg("Fleet worker routing"), // Fork add-on(fleet-worker-routing)
  fleetWorkerPreferredHosts: msg("Preferred overflow hosts"), // Fork add-on(fleet-worker-routing)
  fleetWorkerAvoidHosts: msg("Avoid overflow hosts"), // Fork add-on(fleet-worker-routing)
  agentReviewRounds: msg("Review rounds"),
  agentOrchestratorOwnsGit: msg("Orchestrator handles git"),
  agentVerification: msg("Verification"),
  agentPushPolicy: msg("Commit and push"),
  agentWorkerWorkspace: msg("Worker workspace"),
  agentWorkerTimeLimitMinutes: msg("Worker time limit"),
  agentBlockNativeSubagents: msg("Block native subagents"),
  agentAutonomy: msg("Autonomy"),
  agentReportStyle: msg("Report style"),
  agentInstructions: msg("Additional instructions"),
  agentProviderInstructions: msg("Provider instructions"),
};

const DELEGATION_OPTIONS: ReadonlyArray<readonly [AgentDelegationMode, string]> = [
  ["off", msg("Off (work alone)")],
  ["auto", msg("When useful")],
  ["always", msg("Always")],
];

const NO_LIMIT = "none";

const RESERVE_PERCENTS = [10, 15, 20, 25, 30, 40, 50] as const;
const SHORT_TIME_LIMIT_MINUTES = [5, 10, 15, 30, 45] as const;
const LONG_TIME_LIMIT_MINUTES = [60, 90, 120, 180, 240, 480] as const;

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
function parallelWorkersNote(
  count: number | null,
  sharedCheckout: boolean,
  gt: ReturnType<typeof useGT>,
): string {
  const parts = [
    gt`Most workers running at once under one thread's agent, counting workers that workers start. T3 refuses a delegation past the limit.`,
  ];
  if (count !== null) {
    const lowGb = formatGb(count * WORKER_MEMORY_GB.low);
    const highGb = formatGb(count * WORKER_MEMORY_GB.high);
    parts.push(
      count > 1
        ? gt`${{ count }} at once is roughly ${{ lowGb }}–${{ highGb }} GB of memory, since each worker is a full agent process, and can use your plan's limits up to ${{ count }}× as fast as one agent.`
        : gt`${{ count }} at once is roughly ${{ lowGb }}–${{ highGb }} GB of memory, since each worker is a full agent process.`,
    );
    if (sharedCheckout && count > SHARED_CHECKOUT_COMFORT) {
      parts.push(
        gt`Workers share one checkout, so more of them means more chance two edit the same file.`,
      );
    }
  }
  return parts.join(" ");
}

const WORKER_WORKSPACE_OPTIONS: ReadonlyArray<readonly [AgentWorkerWorkspace, string]> = [
  ["shared", msg("Shared checkout")],
  ["worktree", msg("Worktree per worker")],
];

const REVIEW_ROUND_OPTIONS: ReadonlyArray<readonly [AgentReviewRounds, string]> = [
  ["agent", msg("Agent decides")],
  ["once", msg("One round")],
  ["until-clean", msg("Until clean")],
];

const VERIFICATION_OPTIONS: ReadonlyArray<readonly [AgentVerification, string]> = [
  ["project", msg("Project rules")],
  ["review", msg("Review only")],
  ["targeted", msg("Targeted checks")],
  ["full", msg("Full checks")],
];

const PUSH_POLICY_OPTIONS: ReadonlyArray<readonly [AgentPushPolicy, string]> = [
  ["project", msg("Project rules")],
  ["never", msg("Never")],
  ["after-change", msg("After each change")],
];

const AUTONOMY_OPTIONS: ReadonlyArray<readonly [AgentAutonomy, string]> = [
  ["project", msg("Project rules")],
  ["autonomous", msg("Work without asking")],
  ["ask-risky", msg("Ask before risky steps")],
  ["ask-changes", msg("Ask before any change")],
];

const REPORT_STYLE_OPTIONS: ReadonlyArray<readonly [AgentReportStyle, string]> = [
  ["project", msg("Project rules")],
  ["terse", msg("Terse")],
  ["standard", msg("Standard")],
  ["detailed", msg("Detailed")],
];

export function AgentInstructionsSettingsSection() {
  const gt = useGT();
  const m = useMessages();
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
  const resolveOptions = <T extends string>(
    options: ReadonlyArray<readonly [T, string]>,
  ): ReadonlyArray<readonly [T, string]> => options.map(([value, label]) => [value, m(label)]);

  const reserveOptions: ReadonlyArray<readonly [string, string]> = [
    ["0", gt`Off`],
    ...RESERVE_PERCENTS.map((percent) => [String(percent), `${percent}%`] as const),
  ];

  const delegationDepthOptions: ReadonlyArray<readonly [string, string]> = Array.from(
    { length: MAX_AGENT_DELEGATION_DEPTH - MIN_AGENT_DELEGATION_DEPTH + 1 },
    (_, index) => {
      const depth = MIN_AGENT_DELEGATION_DEPTH + index;
      return [
        String(depth),
        gt`${plural(
          { count: depth },
          {
            one: part`${{ count: depth }} level`,
            other: part`${{ count: depth }} levels`,
          },
        )}`,
      ] as const;
    },
  );

  const workerTimeLimitOptions: ReadonlyArray<readonly [string, string]> = [
    [NO_LIMIT, gt`No limit`],
    ...SHORT_TIME_LIMIT_MINUTES.map(
      (minutes) => [String(minutes), gt`${{ minutes }} min`] as const,
    ),
    ...LONG_TIME_LIMIT_MINUTES.map(
      (minutes) => [String(minutes), gt`${{ hours: minutes / 60 }} h`] as const,
    ),
  ];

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
          ? gt`${{ model: workerModelLabel(providers, presetValue) }} with other options`
          : workerModelLabel(providers, presetValue);
    return (
      <span className="mt-1 block text-warning-foreground">
        <T>
          Threads without a preset choice use the default preset, <Var>{defaultPreset.name}</Var>,
          which sets this to <Var>{value}</Var>.
        </T>
      </span>
    );
  };

  return (
    <SettingsSection id="agents" title={gt`Agents`}>
      <SettingsRow
        {...searchableSetting("agent-presets")}
        description={
          <>
            <T>
              Applies preset values to this scope. Claude applies next turn; Pi and Codex on new
              sessions.
            </T>
            {defaultOverrides.length > 0 ? (
              <span className="mt-1 block text-warning-foreground">
                <T>
                  Default preset <Var>{defaultPreset?.name}</Var> overrides:{" "}
                  <Var>{defaultOverrides.map((key) => m(SETTING_LABELS[key])).join(", ")}</Var>.
                </T>
                {defaultPreset && !isBuiltinAgentPreset(defaultPreset.id) ? (
                  <>
                    {" "}
                    <T>
                      Save writes these values to <Var>{defaultPreset.name}</Var>.
                    </T>
                  </>
                ) : null}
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
        description={gt`How the thread's agent hands work to other agents. Off has it work alone: T3 refuses delegate_task and turns off native subagents. These rules win over conflicting CLAUDE.md or AGENTS.md rules.`}
        resetAction={
          settings.agentDelegationMode !== "auto" ? (
            <SettingResetButton
              ariaLabel={gt`Reset delegation to default`}
              onClick={() => updateSettings({ agentDelegationMode: "auto" })}
            />
          ) : null
        }
        control={
          <ChoiceSelect
            value={mixedDelegation ? null : settings.agentDelegationMode}
            options={resolveOptions(DELEGATION_OPTIONS)}
            ariaLabel={gt`Delegation`}
            emptyLabel={gt`Mixed`}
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
                <T>
                  Provider and model for delegated workers. Off runs workers on the thread's model.
                  T3 uses it whenever the agent leaves out a target.
                </T>
                {presetModelNote("agentWorkerModelSelection", gt`Off (the thread's model)`)}
              </>
            }
            control={
              <WorkerModelControl
                settingKey="agentWorkerModelSelection"
                label={gt`Worker model`}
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
            description={gt`Enforces configured role or Worker models and rejects other targets. Roles without a target are refused. Does not change the main model or native subagents.`}
            resetAction={
              settings.agentWorkerModelSelectionFixed ? (
                <SettingResetButton
                  ariaLabel={gt`Reset fixed worker targets to default`}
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
                aria-label={gt`Fixed worker targets`}
              />
            }
          />

          <SettingsRow
            serverScoped
            settingKeys={["agentReviewWorkerModelSelection"]}
            {...searchableSetting("agent-review-worker-model")}
            description={
              <>
                <T>Model for review workers. Off uses the worker model.</T>
                {presetModelNote("agentReviewWorkerModelSelection", gt`Off (the worker model)`)}
              </>
            }
            control={
              <WorkerModelControl
                settingKey="agentReviewWorkerModelSelection"
                label={gt`Review worker model`}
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
                <T>Model for research workers. Off uses the worker model.</T>
                {presetModelNote("agentResearchWorkerModelSelection", gt`Off (the worker model)`)}
              </>
            }
            control={
              <WorkerModelControl
                settingKey="agentResearchWorkerModelSelection"
                label={gt`Research worker model`}
                seed={workerSeed}
                {...modelControl}
              />
            }
          />

          <SettingsRow
            serverScoped
            settingKeys={["agentWorkerBalanceModels"]}
            {...searchableSetting("agent-worker-balance")}
            description={gt`With two or more models, each worker goes to the one most ahead of its subscription's weekly pace, never one at a usage limit. Fixed worker targets turns this off.`}
            resetAction={
              settings.agentWorkerBalanceModels.length > 0 ? (
                <SettingResetButton
                  ariaLabel={gt`Reset balance workers to default`}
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
              description={gt`When the thread's agent's own subscription has this much of its week left or less, T3 sends no workers to it, even when the agent asks for that model, so the main thread keeps running.`}
              resetAction={
                settings.agentMainReservePercent !== DEFAULT_AGENT_MAIN_RESERVE_PERCENT ? (
                  <SettingResetButton
                    ariaLabel={gt`Reset main agent reserve to default`}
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
                  options={reserveOptions}
                  ariaLabel={gt`Main agent reserve`}
                  emptyLabel={gt`Mixed`}
                  onChange={(value) => updateSettings({ agentMainReservePercent: Number(value) })}
                />
              }
            />
          ) : null}

          <SettingsRow
            serverScoped
            settingKeys={["workerQuotaFailoverEnabled"]}
            id="agent-worker-quota-failover"
            title={gt`Quota-aware auto-failover`}
            description={gt`Automatically spill workers to the next healthy lab or fallback when the target hits 90% session or 95% weekly quota.`}
            resetAction={
              !settings.workerQuotaFailoverEnabled ? (
                <SettingResetButton
                  ariaLabel={gt`Reset quota-aware auto-failover to default`}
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
                aria-label={gt`Quota-aware auto-failover`}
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
              gt,
            )}
            resetAction={
              settings.agentMaxParallelWorkers !== DEFAULT_AGENT_PARALLEL_WORKERS ? (
                <SettingResetButton
                  ariaLabel={gt`Reset parallel workers to default`}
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
            description={gt`Max worker nesting levels. 1: only the main agent delegates; 2+: workers may delegate further. Parallel workers counts across all levels.`}
            resetAction={
              settings.agentMaxDelegationDepth !== DEFAULT_AGENT_DELEGATION_DEPTH ? (
                <SettingResetButton
                  ariaLabel={gt`Reset delegation depth to default`}
                  onClick={() =>
                    updateSettings({ agentMaxDelegationDepth: DEFAULT_AGENT_DELEGATION_DEPTH })
                  }
                />
              ) : null
            }
            control={
              <ChoiceSelect
                value={mixedDepth ? null : String(settings.agentMaxDelegationDepth)}
                options={delegationDepthOptions}
                ariaLabel={gt`Delegation depth`}
                emptyLabel={gt`Mixed`}
                onChange={(value) => updateSettings({ agentMaxDelegationDepth: Number(value) })}
              />
            }
          />

          <SettingsRow
            serverScoped
            settingKeys={["agentWorkerWorkspace"]}
            {...searchableSetting("agent-worker-workspace")}
            description={gt`Shared checkout runs workers in the agent's own checkout. Worktree per worker gives each its own git worktree and branch from the current commit; the agent merges them.`}
            resetAction={
              settings.agentWorkerWorkspace !== "shared" ? (
                <SettingResetButton
                  ariaLabel={gt`Reset worker workspace to default`}
                  onClick={() => updateSettings({ agentWorkerWorkspace: "shared" })}
                />
              ) : null
            }
            control={
              <ChoiceSelect
                value={mixedWorkspace ? null : settings.agentWorkerWorkspace}
                options={resolveOptions(WORKER_WORKSPACE_OPTIONS)}
                ariaLabel={gt`Worker workspace`}
                emptyLabel={gt`Mixed`}
                onChange={(value) => updateSettings({ agentWorkerWorkspace: value })}
              />
            }
          />

          <SettingsRow
            serverScoped
            settingKeys={["agentWorkerTimeLimitMinutes"]}
            {...searchableSetting("agent-worker-time-limit")}
            description={gt`T3 stops a worker still running after this long. A server restart forgets running limits.`}
            resetAction={
              settings.agentWorkerTimeLimitMinutes !== null ? (
                <SettingResetButton
                  ariaLabel={gt`Reset worker time limit to default`}
                  onClick={() => updateSettings({ agentWorkerTimeLimitMinutes: null })}
                />
              ) : null
            }
            control={
              <ChoiceSelect
                value={
                  mixedTimeLimit ? null : String(settings.agentWorkerTimeLimitMinutes ?? NO_LIMIT)
                }
                options={workerTimeLimitOptions}
                ariaLabel={gt`Worker time limit`}
                emptyLabel={gt`Mixed`}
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
            description={gt`Review passes over the finished work, each by a fresh review worker.`}
            resetAction={
              settings.agentReviewRounds !== "agent" ? (
                <SettingResetButton
                  ariaLabel={gt`Reset review rounds to default`}
                  onClick={() => updateSettings({ agentReviewRounds: "agent" })}
                />
              ) : null
            }
            control={
              <ChoiceSelect
                value={mixedReviewRounds ? null : settings.agentReviewRounds}
                options={resolveOptions(REVIEW_ROUND_OPTIONS)}
                ariaLabel={gt`Review rounds`}
                emptyLabel={gt`Mixed`}
                onChange={(value) => updateSettings({ agentReviewRounds: value })}
              />
            }
          />

          <SettingsRow
            serverScoped
            settingKeys={["agentReadOnlyReviewers"]}
            {...searchableSetting("agent-read-only-reviewers")}
            description={gt`Review and research workers are told not to edit files, commit, or push, in their instructions and at the top of their task. An instruction, not a sandbox.`}
            resetAction={
              settings.agentReadOnlyReviewers ? (
                <SettingResetButton
                  ariaLabel={gt`Reset read-only reviewers to default`}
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
                aria-label={gt`Read-only reviewers`}
              />
            }
          />

          {/* Fork add-on(fleet-worker-routing) */}
          <SettingsRow
            serverScoped
            settingKeys={["fleetWorkerRoutingEnabled"]}
            id="agent-fleet-worker-routing"
            title={gt`Fleet worker routing`}
            description={gt`When this host is busy, check linked environments for the same linked project and recommend an idle peer for read-only or advisory workers. Falls back silently to local when no peer is ready.`}
            resetAction={
              settings.fleetWorkerRoutingEnabled ? (
                <SettingResetButton
                  ariaLabel={gt`Reset fleet worker routing to default`}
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
                aria-label={gt`Fleet worker routing`}
              />
            }
          />

          <SettingsRow
            serverScoped
            settingKeys={["fleetWorkerPreferredHosts"]}
            id="agent-fleet-preferred-hosts"
            title={gt`Preferred overflow hosts`}
            description={gt`Comma-separated hostnames, labels, or environment IDs in priority order for automatic overflow (idle peers still win over busy ones).`}
            resetAction={
              mixedPreferredHosts || settings.fleetWorkerPreferredHosts.length > 0 ? (
                <SettingResetButton
                  ariaLabel={gt`Reset preferred overflow hosts to default`}
                  onClick={() => updateSettings({ fleetWorkerPreferredHosts: [] })}
                />
              ) : null
            }
            control={
              <HostListInput
                key={`${scopeKey}:preferred`}
                ariaLabel={gt`Preferred overflow hosts`}
                savedValue={settings.fleetWorkerPreferredHosts}
                mixed={mixedPreferredHosts}
                placeholder={gt`workstation-1, gpu-node, linux-dev`}
                onSave={(next) => updateSettings({ fleetWorkerPreferredHosts: next })}
              />
            }
          />

          <SettingsRow
            serverScoped
            settingKeys={["fleetWorkerAvoidHosts"]}
            id="agent-fleet-avoid-hosts"
            title={gt`Avoid overflow hosts`}
            description={gt`Comma-separated hostnames, labels, or environment IDs never chosen for automatic overflow; if this host matches, advisory work offloads.`}
            resetAction={
              mixedAvoidHosts || settings.fleetWorkerAvoidHosts.length > 0 ? (
                <SettingResetButton
                  ariaLabel={gt`Reset avoid overflow hosts to default`}
                  onClick={() => updateSettings({ fleetWorkerAvoidHosts: [] })}
                />
              ) : null
            }
            control={
              <HostListInput
                key={`${scopeKey}:avoid`}
                ariaLabel={gt`Avoid overflow hosts`}
                savedValue={settings.fleetWorkerAvoidHosts}
                mixed={mixedAvoidHosts}
                placeholder={gt`laptop, home-server`}
                onSave={(next) => updateSettings({ fleetWorkerAvoidHosts: next })}
              />
            }
          />

          <SettingsRow
            serverScoped
            settingKeys={["agentOrchestratorOwnsGit"]}
            {...searchableSetting("agent-git-owner")}
            description={gt`The delegating agent commits and publishes; workers never commit or push.`}
            resetAction={
              !settings.agentOrchestratorOwnsGit ? (
                <SettingResetButton
                  ariaLabel={gt`Reset git ownership to default`}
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
                aria-label={gt`Orchestrator handles git`}
              />
            }
          />
        </>
      ) : null}

      <SettingsRow
        serverScoped
        settingKeys={["agentVerification"]}
        {...searchableSetting("agent-verification")}
        description={gt`How agents check their work. Project rules adds nothing, so CLAUDE.md or AGENTS.md decides.`}
        resetAction={
          settings.agentVerification !== "project" ? (
            <SettingResetButton
              ariaLabel={gt`Reset verification to default`}
              onClick={() => updateSettings({ agentVerification: "project" })}
            />
          ) : null
        }
        control={
          <ChoiceSelect
            value={mixedVerification ? null : settings.agentVerification}
            options={resolveOptions(VERIFICATION_OPTIONS)}
            ariaLabel={gt`Verification`}
            emptyLabel={gt`Mixed`}
            onChange={(value) => updateSettings({ agentVerification: value })}
          />
        }
      />

      <SettingsRow
        serverScoped
        settingKeys={["agentPushPolicy"]}
        {...searchableSetting("agent-push-policy")}
        description={gt`When agents commit and push. Project rules adds nothing, so CLAUDE.md or AGENTS.md decides.`}
        resetAction={
          settings.agentPushPolicy !== "project" ? (
            <SettingResetButton
              ariaLabel={gt`Reset commit and push to default`}
              onClick={() => updateSettings({ agentPushPolicy: "project" })}
            />
          ) : null
        }
        control={
          <ChoiceSelect
            value={mixedPushPolicy ? null : settings.agentPushPolicy}
            options={resolveOptions(PUSH_POLICY_OPTIONS)}
            ariaLabel={gt`Commit and push`}
            emptyLabel={gt`Mixed`}
            onChange={(value) => updateSettings({ agentPushPolicy: value })}
          />
        }
      />

      <SettingsRow
        serverScoped
        settingKeys={["agentBlockNativeSubagents"]}
        {...searchableSetting("agent-block-native-subagents")}
        description={gt`Agents use only T3's delegate_task, never their harness's own subagents. T3 turns those tools off for Claude and Codex; other providers get the rule as an instruction.`}
        resetAction={
          settings.agentBlockNativeSubagents ? (
            <SettingResetButton
              ariaLabel={gt`Reset block native subagents to default`}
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
            aria-label={gt`Block native subagents`}
          />
        }
      />

      <SettingsRow
        serverScoped
        settingKeys={["agentAutonomy"]}
        {...searchableSetting("agent-autonomy")}
        description={gt`What agents check with you about first. An instruction; use the composer's access mode for hard approvals.`}
        resetAction={
          settings.agentAutonomy !== "project" ? (
            <SettingResetButton
              ariaLabel={gt`Reset autonomy to default`}
              onClick={() => updateSettings({ agentAutonomy: "project" })}
            />
          ) : null
        }
        control={
          <ChoiceSelect
            value={mixedAutonomy ? null : settings.agentAutonomy}
            options={resolveOptions(AUTONOMY_OPTIONS)}
            ariaLabel={gt`Autonomy`}
            emptyLabel={gt`Mixed`}
            onChange={(value) => updateSettings({ agentAutonomy: value })}
          />
        }
      />

      <SettingsRow
        serverScoped
        settingKeys={["agentReportStyle"]}
        {...searchableSetting("agent-report-style")}
        description={gt`How much agents write when they finish.`}
        resetAction={
          settings.agentReportStyle !== "project" ? (
            <SettingResetButton
              ariaLabel={gt`Reset report style to default`}
              onClick={() => updateSettings({ agentReportStyle: "project" })}
            />
          ) : null
        }
        control={
          <ChoiceSelect
            value={mixedReportStyle ? null : settings.agentReportStyle}
            options={resolveOptions(REPORT_STYLE_OPTIONS)}
            ariaLabel={gt`Report style`}
            emptyLabel={gt`Mixed`}
            onChange={(value) => updateSettings({ agentReportStyle: value })}
          />
        }
      />

      <SettingsRow
        serverScoped
        settingKeys={["agentInstructions"]}
        {...searchableSetting("agent-instructions")}
        description={gt`Anything else every agent should follow, added after the rules above. Claude picks up changes on its next message; running Pi sessions keep the instructions they started with.`}
        resetAction={
          mixedInstructions || settings.agentInstructions !== "" ? (
            <SettingResetButton
              ariaLabel={gt`Reset additional instructions to default`}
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
        description={gt`Text only one provider's agents receive, after the additional instructions. A dot marks providers that have some.`}
        resetAction={
          Object.values(settings.agentProviderInstructions).some((text) => text !== "") ? (
            <SettingResetButton
              ariaLabel={gt`Reset provider instructions to default`}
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
        description={gt`The instructions these settings give every agent, for the scope picked above.`}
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
  const gt = useGT();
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
      aria-label={gt`Additional instructions`}
      rows={4}
      value={draft ?? (mixed ? "" : savedValue)}
      placeholder={
        mixed
          ? gt`Mixed. Enter instructions to apply to all selected targets.`
          : gt`Run the project's formatter before reporting back.`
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
  for (const segment of raw.split(",")) {
    const trimmed = segment.trim();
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
  const gt = useGT();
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
      placeholder={mixed ? gt`Mixed` : placeholder}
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
