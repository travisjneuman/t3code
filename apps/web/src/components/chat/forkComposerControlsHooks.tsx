/**
 * Fork helpers for ComposerControlsBar.tsx (agent-instructions preset control & hermes trigger label).
 * Fork add-on: core (bridges agent-instructions and hermes).
 *
 * @module forkComposerControlsHooks
 */
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ReactNode } from "react";

import {
  AgentThreadPresetControl,
  AgentThreadPresetMenuItems,
} from "../../agent-instructions/AgentThreadPresetControl";
import type { ComposerControlSize } from "./ComposerControl";

export interface ForkComposerControlsProps {
  modelPickerTriggerLabel?: string;
  activeThreadId: ThreadId | null;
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
