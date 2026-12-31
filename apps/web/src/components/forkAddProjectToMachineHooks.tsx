/**
 * Fork helpers for AddProjectToMachineDialog.tsx (existing-checkout detection and add flow).
 * Fork add-on: existing-checkout.
 * @module forkAddProjectToMachineHooks
 */
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ReactNode } from "react";

import {
  ExistingCheckoutFolderHint,
  useExistingCheckoutDialog,
} from "../existing-checkout/ExistingCheckoutDialogFields";
import type { useProject } from "../state/entities";
import type { useEnvironments } from "../state/environments";

/** Wraps existing-checkout state, submit branching, and folder hint rendering for the dialog. */
export function useForkAddProjectToMachine(input: {
  readonly project: ReturnType<typeof useProject>;
  readonly target: { readonly environmentId: EnvironmentId; readonly label: string } | null;
  readonly targetEnvironment:
    | ReturnType<typeof useEnvironments>["environments"][number]
    | undefined;
  readonly clonePath: string;
  readonly setClonePath: (value: string) => void;
}) {
  const state = useExistingCheckoutDialog(
    input.project,
    input.target,
    input.targetEnvironment,
    input.clonePath,
  );

  return {
    active: state.active,
    folderPath: state.folderPath,
    transferLabel: state.transferLabel,
    filesLabel: state.filesLabel,
    submitLabel: state.submitLabel,
    errorFallback: state.errorFallback,
    isUnavailable: state.isUnavailable,
    resetForTargetChange: state.resetForTargetChange,
    setFolderPath: (nextPath: string) => state.setFolderPath(nextPath, input.setClonePath),
    submit: (projectId: ProjectId, clone: () => Promise<ProjectId>): Promise<ProjectId> =>
      state.active ? state.submitExisting(projectId) : clone(),
    renderDescription: (fallback: ReactNode): ReactNode => state.description ?? fallback,
    whenCloning: (content: ReactNode): ReactNode => (state.active ? null : content),
    folderHint: <ExistingCheckoutFolderHint state={state} />,
  };
}
