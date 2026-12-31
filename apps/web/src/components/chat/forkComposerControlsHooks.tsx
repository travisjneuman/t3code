/**
 * Fork helpers for ComposerControlsBar.tsx (agent-instructions preset control & hermes trigger label).
 * Fork add-on: core (bridges agent-instructions and hermes).
 *
 * @module forkComposerControlsHooks
 */
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerSettings } from "@t3tools/contracts/settings";
import type { ReactNode } from "react";

import {
  AgentThreadPresetControl,
  AgentThreadPresetMenuItems,
} from "../../agent-instructions/AgentThreadPresetControl";
import { hermesComposerTriggerLabel } from "../../hermes/hermesModelGroups";
import { HERMES_DRIVER, hermesAgentName } from "../../hermes/hermesSessions";
import type { ComposerControlSize } from "./ComposerControl";

export interface ForkComposerControlsProps {
  modelPickerTriggerLabel?: string;
  activeThreadId: ThreadId | null;
}

/** Computes fork-owned ComposerControlsBar props (agent-instructions thread id & Hermes trigger label). */
export function forkComposerControlBarProps(input: {
  readonly activeThreadId: ThreadId | null;
  readonly selectedProviderEntry: { readonly driverKind: ProviderDriverKind } | undefined;
  readonly multipleModelSelections: unknown;
  readonly settings: Pick<ServerSettings, "providerInstances">;
  readonly selectedInstanceId: ProviderInstanceId;
  readonly selectedModelForPicker: string;
  readonly modelOptionsByInstance: ReadonlyMap<
    ProviderInstanceId,
    ReadonlyArray<{ readonly slug: string; readonly name: string }>
  >;
}): ForkComposerControlsProps {
  const selectedIsHermes =
    input.selectedProviderEntry?.driverKind === HERMES_DRIVER &&
    input.multipleModelSelections === null;
  return {
    ...(selectedIsHermes
      ? {
          modelPickerTriggerLabel: hermesComposerTriggerLabel(
            hermesAgentName(input.settings, input.selectedInstanceId),
            input.selectedModelForPicker,
            input.modelOptionsByInstance.get(input.selectedInstanceId) ?? [],
          ),
        }
      : {}),
    activeThreadId: input.activeThreadId,
  };
}

export interface RestingBlockDef {
  readonly id: string;
  readonly content: ReactNode;
}

/** Resolves fork-owned resting blocks, model-picker overrides, and overflow menu items. */
export function resolveForkComposerControls(input: {
  readonly environmentId: EnvironmentId;
  readonly activeThreadId: ThreadId | null;
  readonly modelPickerTriggerLabel: string | undefined;
  readonly controlSize: ComposerControlSize;
  readonly composerControlsHidden: boolean;
  readonly hasHiddenRestingBlocks: boolean;
  readonly baseRestingBlocks: ReadonlyArray<RestingBlockDef>;
}): {
  readonly restingBlockDefs: ReadonlyArray<RestingBlockDef>;
  readonly modelPickerProps: { readonly triggerLabel?: string };
  readonly overflowMenuContent: ReactNode;
} {
  const {
    environmentId,
    activeThreadId,
    modelPickerTriggerLabel,
    controlSize,
    composerControlsHidden,
    hasHiddenRestingBlocks,
    baseRestingBlocks,
  } = input;

  const agentPresetControl = activeThreadId ? (
    <AgentThreadPresetControl
      environmentId={environmentId}
      threadId={activeThreadId}
      size={controlSize}
      hidden={composerControlsHidden || hasHiddenRestingBlocks}
    />
  ) : null;

  const restingBlockDefs: ReadonlyArray<RestingBlockDef> = agentPresetControl
    ? baseRestingBlocks.length > 0
      ? baseRestingBlocks.map((def, index) =>
          index === 0
            ? {
                ...def,
                content: (
                  <>
                    {def.content}
                    {agentPresetControl}{" "}
                  </>
                ),
              }
            : def,
        )
      : [{ id: "agent-preset", content: agentPresetControl }]
    : baseRestingBlocks;

  return {
    restingBlockDefs,
    modelPickerProps:
      modelPickerTriggerLabel !== undefined ? { triggerLabel: modelPickerTriggerLabel } : {},
    overflowMenuContent:
      activeThreadId && hasHiddenRestingBlocks ? (
        <AgentThreadPresetMenuItems environmentId={environmentId} threadId={activeThreadId} />
      ) : undefined,
  };
}
