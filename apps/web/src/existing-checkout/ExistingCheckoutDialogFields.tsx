/**
 * Existing-checkout state, submit helper, and folder hint for `AddProjectToMachineDialog`.
 * Fork add-on: existing-checkout.
 */
import { projectSubdirectory } from "@t3tools/client-runtime/operations/projects";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { useGT } from "gt-react";

import { addExistingCheckout } from "../lib/addProjectToMachine";
import type { useProject } from "../state/entities";
import type { useEnvironments } from "../state/environments";
import { CheckoutFolderHint } from "./CheckoutFolderHint";
import { checkedWorkspaceRoot, useExistingCheckout } from "./useExistingCheckout";

const GIT_CLONE_LABEL = "git clone";

interface ExistingCheckoutTarget {
  readonly environmentId: EnvironmentId;
  readonly label: string;
}

export function useExistingCheckoutDialog(
  project: ReturnType<typeof useProject>,
  target: ExistingCheckoutTarget | null,
  targetEnvironment: ReturnType<typeof useEnvironments>["environments"][number] | undefined,
  destinationPath: string,
) {
  const gt = useGT();
  const subdirectory = project
    ? projectSubdirectory(project.repositoryIdentity?.rootPath, project.workspaceRoot)
    : "";
  const checkout = useExistingCheckout(
    project,
    target,
    targetEnvironment,
    destinationPath,
    subdirectory,
  );
  const projectName = project?.repositoryIdentity?.displayName ?? project?.title;

  return {
    active: checkout.addExisting,
    searching: checkout.searchingCheckout,
    folderPath: checkout.folderPath,
    description: checkout.addExisting
      ? target
        ? gt`${{ machine: target.label }} already has ${{ project: projectName }}. Add its folder as the project there.`
        : gt`That machine already has ${{ project: projectName }}. Add its folder as the project there.`
      : null,
    transferLabel: checkout.addExisting ? gt`already there` : GIT_CLONE_LABEL,
    filesLabel: checkout.addExisting ? gt({ context: "no files are copied" })`no copy` : null,
    submitLabel: checkout.addExisting
      ? target
        ? gt`Add to ${{ machine: target.label }}`
        : gt`Add to machine`
      : null,
    errorFallback: checkout.addExisting
      ? gt`Could not add the project.`
      : gt`Could not start the clone.`,
    isUnavailable: (waitingForIgnoredFiles: boolean) =>
      checkout.searchingCheckout || (!checkout.addExisting && waitingForIgnoredFiles),
    resetForTargetChange: () => {
      checkout.setCloneInstead(false);
      checkout.setUseOwnFolder(false);
      checkout.setExistingPathOverride(null);
    },
    setFolderPath: (nextPath: string, setCloneOverride: (value: string) => void) => {
      if (checkout.addExisting) checkout.setExistingPathOverride(nextPath);
      else setCloneOverride(nextPath);
    },
    submitExisting: async (projectId: ProjectId): Promise<ProjectId> => {
      if (!project || !target) throw new Error("Missing project or target.");
      const trimmedFolder = checkout.folderPath.trim();
      const workspaceRoot =
        checkout.canCheckFolder && checkout.repositoryKey !== null
          ? await checkedWorkspaceRoot({
              environmentId: target.environmentId,
              repositoryKey: checkout.repositoryKey,
              folder: trimmedFolder,
              subdirectory,
              repositoryName: project.repositoryIdentity?.displayName ?? project.title,
              machine: target.label,
            })
          : trimmedFolder;
      await addExistingCheckout({
        environmentId: target.environmentId,
        projectId,
        title: project.title,
        workspaceRoot,
      });
      return projectId;
    },
    hintProps: {
      searchingCheckout: checkout.searchingCheckout,
      foundRoot: checkout.foundRoot,
      addExisting: checkout.addExisting,
      canCheckFolder: checkout.canCheckFolder,
      useOwnFolder: checkout.useOwnFolder,
      label: target?.label,
      setCloneInstead: checkout.setCloneInstead,
      setUseOwnFolder: checkout.setUseOwnFolder,
      setExistingPathOverride: checkout.setExistingPathOverride,
    },
  };
}

export function ExistingCheckoutFolderHint({
  state,
}: {
  readonly state: ReturnType<typeof useExistingCheckoutDialog>;
}) {
  return <CheckoutFolderHint {...state.hintProps} />;
}
