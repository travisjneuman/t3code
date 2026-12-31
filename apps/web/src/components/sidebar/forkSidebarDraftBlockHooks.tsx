/**
 * Fork helpers for SidebarDraftBlock.tsx (compact card DOM attributes for draft rows).
 * Fork add-on: compact-cards.
 * @module forkSidebarDraftBlockHooks
 */
import { T, useGT } from "gt-react";
import { SquarePenIcon, XIcon } from "lucide-react";
import type {
  CSSProperties,
  KeyboardEvent as ReactKeyboardEvent,
  MouseEvent as ReactMouseEvent,
} from "react";

import { cn } from "~/lib/utils";
import { markdownProseDirection, textDirection } from "~/textDirection";
import type { DraftId } from "../../composerDraftStore";
import { THREAD_CARD_LAYOUT } from "../../sidebar-compact/threadCardLayout";
import type { makeWorkspaceFileDropHandlers } from "../chat/workspaceFileDrop";
import { ProjectFavicon, type ProjectFaviconProject } from "../ProjectFavicon";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import {
  draftPenClassName,
  draftSurfaceClassName,
  JUMP_HINT_SLOT_CLASS_NAME,
  JumpHintBadge,
} from "./SidebarThreadRow";

/** Renders the sidebar draft row card with compact-card data attributes. */
export function ForkSidebarDraftRowCard(props: {
  readonly draftId: DraftId;
  readonly accessibility: { readonly label: string; readonly current: "page" | undefined };
  readonly isActive: boolean;
  readonly isFileDragOver: boolean;
  readonly fileDropHandlers: ReturnType<typeof makeWorkspaceFileDropHandlers>;
  readonly cardHeight: string;
  readonly project: ProjectFaviconProject | null;
  readonly projectIconFallbacks: ReadonlyArray<ProjectFaviconProject>;
  readonly projectDisplayName: string | null;
  readonly jumpLabel: string | null;
  readonly preview: string;
  readonly onActivate: () => void;
  readonly onContextMenu: (event: ReactMouseEvent) => void;
  readonly onKeyDown: (event: ReactKeyboardEvent) => void;
  readonly onDiscard: (event: ReactMouseEvent) => void;
}) {
  const gt = useGT();
  return (
    <li data-fork-thread-card={THREAD_CARD_LAYOUT} className="list-none py-0.5">
      <div
        role="button"
        tabIndex={0}
        data-sidebar-row={`draft:${props.draftId}`}
        aria-label={props.accessibility.label}
        aria-current={props.accessibility.current}
        data-testid="sidebar-draft-row"
        data-fork-card-part="surface"
        className={cn(
          "group/sidebar-row relative w-full cursor-pointer overflow-hidden rounded-md text-left text-sidebar-foreground outline-none select-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
          props.isActive
            ? "bg-sidebar-row-active forced-colors:outline-2 forced-colors:outline-solid forced-colors:-outline-offset-2"
            : draftSurfaceClassName,
          props.isFileDragOver && "ring-1 ring-inset ring-primary/70",
        )}
        {...props.fileDropHandlers}
        onClick={props.onActivate}
        onContextMenu={props.onContextMenu}
        onKeyDown={props.onKeyDown}
      >
        <div
          data-fork-card-part="box"
          className="relative z-10 h-(--sidebar-card-height) px-(--sidebar-row-content-inset) py-(--sidebar-content-inset)"
          style={{ "--sidebar-card-height": props.cardHeight } as CSSProperties}
        >
          <div data-fork-card-part="head" className="flex h-5 min-w-0 items-center gap-1.5">
            <SquarePenIcon aria-hidden className={draftPenClassName} />
            {props.project ? (
              <ProjectFavicon
                project={props.project}
                fallbackProjects={props.projectIconFallbacks}
                className="size-4 shrink-0"
              />
            ) : null}
            <span
              data-fork-card-part="project"
              className="min-w-0 flex-1 truncate text-xs font-medium text-secondary-label"
              dir={props.projectDisplayName ? textDirection(props.projectDisplayName) : undefined}
            >
              {props.projectDisplayName}
            </span>
            <span
              data-fork-card-part="status"
              className={cn(
                "ml-auto flex h-5 min-w-5 shrink-0 items-center justify-end",
                props.jumpLabel && JUMP_HINT_SLOT_CLASS_NAME,
              )}
            >
              <SharedTooltipTrigger
                render={
                  <button
                    type="button"
                    aria-label={gt`Discard draft`}
                    onClick={props.onDiscard}
                    className="pointer-events-none inline-flex cursor-pointer items-center rounded-md bg-transparent px-1 text-muted-foreground opacity-0 transition-opacity hover:text-foreground focus-visible:pointer-events-auto focus-visible:opacity-100 group-hover/sidebar-row:pointer-events-auto group-hover/sidebar-row:opacity-100"
                  >
                    <XIcon className="size-3" />
                  </button>
                }
                label={
                  <>
                    <T>Discard draft</T>
                  </>
                }
              />
              {props.jumpLabel ? <JumpHintBadge label={props.jumpLabel} /> : null}
            </span>
          </div>
          <div
            data-fork-card-part="title"
            className="mt-0.5 truncate text-start text-sm font-medium text-foreground/90"
            dir={markdownProseDirection(props.preview)}
          >
            {props.preview}
          </div>
        </div>
      </div>
    </li>
  );
}
