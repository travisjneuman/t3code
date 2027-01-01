/**
 * Fork helpers for BranchToolbarEnvironmentSelector.tsx (Hermes fixed run location).
 * Fork add-on: hermes.
 * @module forkBranchToolbarEnvironmentSelectorHooks
 */
import { memo, type ReactNode } from "react";

import { textDirection } from "~/textDirection";
import type { FixedRunLocation } from "../hermes/hermesSessions";
import type { EnvironmentOption } from "./BranchToolbar.logic";
import type { BranchToolbarEnvironmentSelectorProps } from "./BranchToolbarEnvironmentSelector";
import { ComposerContextLabel } from "./ComposerContextLabel";
import { EnvironmentMachineIcon } from "./EnvironmentMachineIcon";
import { SharedTooltipTrigger } from "./ui/shared-tooltip";

export interface ForkBranchToolbarEnvironmentSelectorProps {
  fixedLocation?: FixedRunLocation | undefined;
}

export interface ForkBranchToolbarProps {
  fixedRunLocation?: FixedRunLocation | undefined;
}

/** Resolves Hermes fixed-location gating and selector props for BranchToolbar. */
export function resolveForkBranchToolbarEnvironment(input: {
  readonly fixedRunLocation?: FixedRunLocation | undefined;
  readonly machineLocked: boolean;
  readonly hasMultipleEnvironments: boolean;
  readonly hasEnvironmentChange: boolean;
}): {
  readonly showEnvironmentPicker: boolean;
  readonly canPickEnvironment: boolean;
  readonly selectorProps: ForkBranchToolbarEnvironmentSelectorProps;
} {
  const hasFixed = input.fixedRunLocation !== undefined;
  return {
    showEnvironmentPicker:
      !input.machineLocked &&
      input.hasMultipleEnvironments &&
      input.hasEnvironmentChange &&
      !hasFixed,
    canPickEnvironment: input.hasMultipleEnvironments || hasFixed,
    selectorProps: hasFixed ? { fixedLocation: input.fixedRunLocation } : {},
  };
}

function ForkFixedLocationLabel({
  fixedLocation,
  activeEnvironment,
}: {
  readonly fixedLocation: FixedRunLocation;
  readonly activeEnvironment: Pick<EnvironmentOption, "label"> | null;
}) {
  const lockedRow = (
    <span
      className="inline-flex h-7 min-w-0 max-w-full items-center gap-1.5 border border-transparent px-1.75 font-normal text-muted-foreground/70 text-sm sm:h-6 sm:text-xs"
      data-composer-context-control
    >
      <EnvironmentMachineIcon kind={fixedLocation.machine} className="size-3 shrink-0" />
      <ComposerContextLabel>
        <span dir={activeEnvironment ? textDirection(activeEnvironment.label) : undefined}>
          {fixedLocation.label}
        </span>
      </ComposerContextLabel>
    </span>
  );
  return <SharedTooltipTrigger render={lockedRow} label={fixedLocation.tooltip} />;
}

/** Wraps BranchToolbarEnvironmentSelector to display a locked label for fixed Hermes locations. */
export function withForkFixedLocation(
  Base: (props: BranchToolbarEnvironmentSelectorProps) => ReactNode,
) {
  return memo(function BranchToolbarEnvironmentSelector(
    props: BranchToolbarEnvironmentSelectorProps & ForkBranchToolbarEnvironmentSelectorProps,
  ) {
    const { fixedLocation, ...baseProps } = props;
    if (fixedLocation) {
      const activeEnvironment =
        baseProps.availableEnvironments.find(
          (env) => env.environmentId === baseProps.environmentId,
        ) ?? null;
      return (
        <ForkFixedLocationLabel
          fixedLocation={fixedLocation}
          activeEnvironment={activeEnvironment}
        />
      );
    }
    return <Base {...baseProps} />;
  });
}
