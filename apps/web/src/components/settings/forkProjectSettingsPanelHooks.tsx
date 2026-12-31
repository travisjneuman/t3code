/**
 * Fork helpers for ProjectSettingsPanel.tsx (project links, default project row, scratch danger guard).
 * Fork add-on: core (bridges project-links, default-project, and no-project-start).
 * @module forkProjectSettingsPanelHooks
 */
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ReactNode } from "react";

import { DefaultProjectRow } from "../../default-project/defaultProject";
import type {
  SidebarProjectGroupMember,
  SidebarProjectSnapshot,
} from "../../sidebarProjectGrouping";
import { CheckoutUnlinkButton, ProjectMachineLinks } from "./ProjectMachineLinks";
import { SettingsSection } from "./settingsLayout";

/** Resolves fork-owned checkout controls, default-project row, checkouts section, and danger guard. */
export function resolveForkProjectDetail(input: {
  readonly group: SidebarProjectSnapshot;
  readonly canEditGroup: boolean;
  readonly hasOtherMembers: boolean;
  readonly editableIds: ReadonlySet<EnvironmentId>;
}) {
  const { group, canEditGroup, hasOtherMembers, editableIds } = input;
  return {
    renderUnlinkButton: (member: SidebarProjectGroupMember): ReactNode => (
      <CheckoutUnlinkButton
        group={group}
        member={member}
        canEdit={editableIds.has(member.environmentId)}
      />
    ),
    defaultProjectRow: group.isScratch ? null : <DefaultProjectRow projectKey={group.projectKey} />,
    renderCheckoutsSection: (title: string, checkoutRows: ReactNode): ReactNode =>
      hasOtherMembers ? (
        <SettingsSection title={title}>{checkoutRows}</SettingsSection>
      ) : (
        <ProjectMachineLinks group={group} canEdit={canEditGroup} checkoutRows={checkoutRows} />
      ),
    renderDangerSection: (dangerSection: ReactNode): ReactNode =>
      group.isScratch ? null : dangerSection,
  };
}
