/**
 * Fork helpers for AddProjectToMachineDialog.tsx (existing-checkout detection and add flow).
 * Fork add-on: existing-checkout.
 * @module forkAddProjectToMachineHooks
 */
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { resolvePastedPath } from "@t3tools/shared/path";
import { part, plural, T, useGT, Var } from "gt-react";
import { ArrowRightIcon } from "lucide-react";
import { useState, type ReactNode } from "react";

import type { MessageResolver } from "~/i18n/messages";
import {
  ExistingCheckoutFolderHint,
  useExistingCheckoutDialog,
} from "../existing-checkout/ExistingCheckoutDialogFields";
import type { useProject } from "../state/entities";
import type { useEnvironments } from "../state/environments";
import { Button } from "./ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "./ui/dialog";
import { Input } from "./ui/input";
import { Label } from "./ui/label";

/** Wraps existing-checkout state, target-switch reset, submit branching, and folder hint. */
export function useForkAddProjectToMachine(input: {
  readonly project: ReturnType<typeof useProject>;
  readonly target: { readonly environmentId: EnvironmentId; readonly label: string } | null;
  readonly targetEnvironment:
    | ReturnType<typeof useEnvironments>["environments"][number]
    | undefined;
  readonly clonePath: string;
  readonly setClonePath: (value: string) => void;
  readonly loadingIgnoredFiles: boolean;
}) {
  const state = useExistingCheckoutDialog(
    input.project,
    input.target,
    input.targetEnvironment,
    input.clonePath,
  );
  const targetEnvId = input.target?.environmentId ?? null;
  const [lastTargetEnvId, setLastTargetEnvId] = useState(targetEnvId);
  if (lastTargetEnvId !== targetEnvId) {
    setLastTargetEnvId(targetEnvId);
    state.resetForTargetChange();
  }

  return {
    active: state.active,
    folderPath: state.folderPath,
    unavailable:
      input.project === null ||
      input.target === null ||
      state.isUnavailable(input.loadingIgnoredFiles),
    transferLabel: state.transferLabel,
    filesLabel: state.filesLabel,
    submitLabel: state.submitLabel,
    setFolderPath: (nextPath: string) => state.setFolderPath(nextPath, input.setClonePath),
    runSubmit: async (args: {
      readonly requestedId: ProjectId;
      readonly clone: () => Promise<ProjectId>;
      readonly onSuccess: (projectId: ProjectId) => void;
      readonly onError: (message: string) => void;
      readonly messages: MessageResolver;
    }): Promise<void> => {
      try {
        const projectId = await (state.active
          ? state.submitExisting(args.requestedId)
          : args.clone());
        args.onSuccess(projectId);
      } catch (cause) {
        args.onError(thrownErrorMessage(cause, args.messages) ?? state.errorFallback);
      }
    },
    renderDescription: (fallback: ReactNode): ReactNode => state.description ?? fallback,
    whenCloning: (content: ReactNode): ReactNode => (state.active ? null : content),
    folderHint: <ExistingCheckoutFolderHint state={state} />,
  };
}

type ForkExistingState = Omit<
  ReturnType<typeof useForkAddProjectToMachine>,
  "folderPath" | "unavailable"
>;

function ForkTransferSummary({
  existing,
  selectedFileCount,
}: {
  readonly existing: Pick<ForkExistingState, "transferLabel" | "filesLabel">;
  readonly selectedFileCount: number;
}) {
  const gt = useGT();
  return (
    <div className="flex w-28 flex-col items-center gap-0.5 text-muted-foreground text-xs">
      <span>{existing.transferLabel}</span>
      <span className="flex w-full items-center">
        <span className="h-px flex-1 bg-border" />
        <ArrowRightIcon className="-ms-1 size-3.5" aria-hidden />
      </span>
      <span>
        {existing.filesLabel ??
          (selectedFileCount === 0
            ? gt`no files`
            : gt`${plural(
                { count: selectedFileCount },
                {
                  one: part`+ ${{ count: selectedFileCount }} file`,
                  other: part`+ ${{ count: selectedFileCount }} files`,
                },
              )}`)}
      </span>
    </div>
  );
}

/** Renders the AddProjectToMachine dialog shell, transfer summary, and existing-checkout mode UI. */
export function ForkAddProjectDialog({
  existing,
  projectName,
  targetLabel,
  folderInputId,
  destinationPath,
  selectedFileCount,
  submitting,
  unavailable,
  error,
  onClose,
  onSubmit,
  onClearError,
  sourceMachine,
  targetMachine,
  cloneProtocolSection,
  ignoredFilesSection,
}: {
  readonly existing: Pick<
    ForkExistingState,
    | "renderDescription"
    | "submitLabel"
    | "transferLabel"
    | "filesLabel"
    | "whenCloning"
    | "setFolderPath"
    | "folderHint"
  >;
  readonly projectName: string | undefined;
  readonly targetLabel: string | null;
  readonly folderInputId: string;
  readonly destinationPath: string;
  readonly selectedFileCount: number;
  readonly submitting: boolean;
  readonly unavailable: boolean;
  readonly error: string | null;
  readonly onClose: () => void;
  readonly onSubmit: () => void;
  readonly onClearError: () => void;
  readonly sourceMachine: ReactNode;
  readonly targetMachine: ReactNode;
  readonly cloneProtocolSection: ReactNode;
  readonly ignoredFilesSection: ReactNode;
}) {
  const gt = useGT();
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogPopup className="sm:max-w-xl">
        <form
          className="flex min-h-0 flex-col"
          onSubmit={(event) => {
            event.preventDefault();
            onSubmit();
          }}
        >
          <DialogHeader>
            <DialogTitle>
              <T>Add to another machine</T>
            </DialogTitle>
            <DialogDescription>
              {existing.renderDescription(
                <T>
                  Clone <Var>{projectName}</Var> and bring the local files git does not track.
                </T>,
              )}
            </DialogDescription>
          </DialogHeader>
          <DialogPanel>
            <div className="grid grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)] items-center gap-3">
              {sourceMachine}
              <ForkTransferSummary existing={existing} selectedFileCount={selectedFileCount} />
              {targetMachine}
            </div>
            {existing.whenCloning(cloneProtocolSection)}
            <div className="flex flex-col gap-1.5">
              <Label htmlFor={folderInputId}>
                {targetLabel
                  ? gt`Folder on ${{ machine: targetLabel }}`
                  : gt`Folder on the other machine`}
              </Label>
              <Input
                id={folderInputId}
                dir="ltr"
                value={destinationPath}
                readOnly={submitting}
                onChange={(event) => {
                  existing.setFolderPath(resolvePastedPath(destinationPath, event.target.value));
                  onClearError();
                }}
                spellCheck={false}
                autoComplete="off"
              />
              {existing.folderHint}
            </div>
            {existing.whenCloning(ignoredFilesSection)}
            {error ? (
              <p role="alert" className="text-destructive-foreground text-sm">
                {error}
              </p>
            ) : null}
          </DialogPanel>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={onClose}>
              <T>Cancel</T>
            </Button>
            <Button type="submit" disabled={unavailable || submitting}>
              {submitting
                ? gt`Starting…`
                : (existing.submitLabel ??
                  (targetLabel ? gt`Clone to ${{ machine: targetLabel }}` : gt`Clone to machine`))}
            </Button>
          </DialogFooter>
        </form>
      </DialogPopup>
    </Dialog>
  );
}

export const forkAddProject = {
  useDialog: useForkAddProjectToMachine,
  Dialog: ForkAddProjectDialog,
} as const;
