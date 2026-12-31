/**
 * Nested subagent rows under each top-level sidebar thread row; running-only by
 * default, with a parent toggle that loads omitted idle subagents. Fork add-on.
 */
import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import {
  threadRuntimeCanArchive,
  threadRuntimeIsActive,
  type EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/models";
import {
  isAtomCommandInterrupted,
  settlePromise,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { ContextMenuItem } from "@t3tools/contracts/ipc";
import { Link } from "@tanstack/react-router";
import * as Schema from "effect/Schema";
import {
  ChevronRightIcon,
  CircleAlertIcon,
  CircleDashedIcon,
  ClockIcon,
  CpuIcon,
} from "lucide-react";
import { memo, useState, type MouseEvent, type ReactNode, type SyntheticEvent } from "react";
import { formatRelativeTimeLabel } from "@t3tools/client-runtime/relative-time";
import { getMessages, msg, part, plural, T, useGT, useMessages, Var } from "gt-react";

import { ProviderInstanceIcon } from "../components/chat/ProviderInstanceIcon";
import { ThreadHoverCard, ThreadHoverCardPopup } from "../components/ThreadHoverCard";
import { toastManager } from "../components/ui/toast";
import { Tooltip, TooltipPopup, TooltipProvider, TooltipTrigger } from "../components/ui/tooltip";
import { shortModelLabel } from "../external-sessions/atoms";
import { useCopyToClipboard } from "../hooks/useCopyToClipboard";
import { useLocalStorage } from "../hooks/useLocalStorage";
import { useNowMinute } from "../hooks/useNowMinute";
import { useClientSettings } from "../hooks/useSettings";
import { useThreadActions } from "../hooks/useThreadActions";
import { useStableCallback } from "../hooks/useStableCallback";
import type { MessageResolver } from "../i18n/messages";
import { cn } from "../lib/utils";
import { readLocalApi } from "../localApi";
import type { ProviderInstanceEntry } from "../providerInstances";
import {
  AGENT_LINE_ACTIVE_CLASS,
  AGENT_LINE_CLASS,
  AGENT_LINE_ICON_CLASS,
  AGENT_MORE_BUTTON_CLASS,
} from "../sidebar-compact/agentLines";
import { AgentMoreIcon } from "../sidebar-compact/AgentSectionParts";
import { buildThreadRouteParams } from "../threadRoutes";
import {
  omittedSubagentsUnder,
  useOmittedSubagentFamilies,
  useOmittedSubagentKeys,
} from "./omittedSubagents";

/** Parents whose subagents are shown; every other parent hides them. */
const EXPANDED_STORAGE_KEY = "t3code:sidebar:subagents-expanded";
const ExpandedKeysSchema = Schema.Array(Schema.String);
const NO_KEYS: ReadonlyArray<string> = [];
const NO_ROWS: ReadonlyArray<SidebarSubagent> = [];
/** Subagents listed before "Show more". */
const SHOWN_BEFORE_MORE = 3;
/** Deeper subagents than this indent no further. */
const MAX_INDENT_DEPTH = 3;

export interface SidebarSubagent {
  readonly key: string;
  readonly thread: EnvironmentThreadShell;
  /** The top-level thread's key for a direct child. */
  readonly parentKey: string;
}

type MenuAction = "open" | "copy-thread-id" | "archive" | "delete";
type MenuPosition = { readonly x: number; readonly y: number };

const isSubagent = (thread: EnvironmentThreadShell) =>
  thread.lineage.relationshipToParent === "subagent";

/**
 * Live subagents keyed by the top-level thread they descend from, each list
 * depth-first with the newest started first at every level. A subagent whose
 * chain never reaches a listed thread is left out.
 */
function groupSubagents(
  threads: ReadonlyArray<EnvironmentThreadShell>,
): ReadonlyMap<string, ReadonlyArray<SidebarSubagent>> {
  const childrenOf = new Map<string, EnvironmentThreadShell[]>();
  const byKey = new Map<string, EnvironmentThreadShell>();
  for (const thread of threads) {
    if (thread.archivedAt !== null || thread.deletedAt !== null) continue;
    byKey.set(scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)), thread);
    const parentId = thread.lineage.parentThreadId;
    if (!isSubagent(thread) || parentId === null) continue;
    const parentKey = scopedThreadKey(scopeThreadRef(thread.environmentId, parentId));
    const siblings = childrenOf.get(parentKey);
    if (siblings) siblings.push(thread);
    else childrenOf.set(parentKey, [thread]);
  }
  const groups = new Map<string, SidebarSubagent[]>();
  for (const [key, thread] of byKey) {
    if (isSubagent(thread) || !childrenOf.has(key)) continue;
    const rows: SidebarSubagent[] = [];
    const seen = new Set<string>([key]);
    const walk = (parentKey: string) => {
      const children = [...(childrenOf.get(parentKey) ?? [])].sort((left, right) =>
        right.createdAt.localeCompare(left.createdAt),
      );
      for (const child of children) {
        const childKey = scopedThreadKey(scopeThreadRef(child.environmentId, child.id));
        if (seen.has(childKey)) continue;
        seen.add(childKey);
        rows.push({ key: childKey, thread: child, parentKey });
        walk(childKey);
      }
    };
    walk(key);
    groups.set(key, rows);
  }
  return groups;
}

type SubagentProviderEntry = Pick<
  ProviderInstanceEntry,
  "driverKind" | "displayName" | "accentColor" | "acpRegistryAgentId" | "acpRegistryIconUrl"
>;

const NO_PROVIDER_ENTRIES: ReadonlyMap<string, SubagentProviderEntry> = new Map();

/**
 * Sidebar hook returning `count(parentKey)` and `render(parentKey)` for nested
 * subagent blocks; collapsed rows keep running and active subagents visible.
 */
export function useSidebarSubagents(input: {
  threads: ReadonlyArray<EnvironmentThreadShell>;
  activeThreadKey: string | null;
  providerEntriesByEnvironment: ReadonlyMap<string, ReadonlyMap<string, SubagentProviderEntry>>;
  onOpen: (threadRef: ScopedThreadRef) => void;
}): {
  readonly count: (parentKey: string) => number;
  readonly render: (parentKey: string) => ReactNode[];
} {
  const gt = useGT();
  const { threads } = input;
  const groups = groupSubagents(threads);
  const [expandedKeys] = useLocalStorage(EXPANDED_STORAGE_KEY, NO_KEYS, ExpandedKeysSchema);
  const omitted = useOmittedSubagentKeys();
  const rowKeys = (parentKey: string) => (groups.get(parentKey) ?? NO_ROWS).map((row) => row.key);
  useOmittedSubagentFamilies(
    expandedKeys.filter((key) => [key, ...rowKeys(key)].some((parent) => omitted.has(parent))),
  );
  const { archiveThread, deleteThread } = useThreadActions();
  const confirmThreadArchive = useClientSettings((s) => s.confirmThreadArchive);
  const confirmThreadDelete = useClientSettings((s) => s.confirmThreadDelete);
  const { copyToClipboard } = useCopyToClipboard<{ threadId: ThreadId }>({
    onCopy: () => toastManager.add({ type: "success", title: gt`Thread ID copied` }),
  });

  const fail = (
    title: string,
    result: AtomCommandResult<unknown, unknown>,
    fallbackDescription: string,
  ) => {
    if (result._tag !== "Failure" || isAtomCommandInterrupted(result)) return;
    const error = squashAtomCommandFailure(result);
    toastManager.add({
      type: "error",
      title,
      description: error instanceof Error ? error.message : fallbackDescription,
    });
  };

  const onContextMenu = useStableCallback(
    (
      thread: EnvironmentThreadShell,
      position: MenuPosition,
      open: (threadRef: ScopedThreadRef) => void,
    ) => {
      void (async () => {
        const api = readLocalApi();
        if (!api) return;
        const m = await getMessages();
        const threadRef = scopeThreadRef(thread.environmentId, thread.id);
        const items: ContextMenuItem<MenuAction>[] = [
          { id: "open", label: m(msg("Open")) },
          { id: "copy-thread-id", label: m(msg("Copy thread ID")) },
          {
            id: "archive",
            label: m(msg("Archive")),
            separatorBefore: true,
            disabled: !threadRuntimeCanArchive(thread.runtime),
          },
          { id: "delete", label: m(msg("Delete")), destructive: true },
        ];
        const clicked = await settlePromise(() => api.contextMenu.show(items, position));
        if (clicked._tag === "Failure" || clicked.value === null) return;
        switch (clicked.value) {
          case "open":
            open(threadRef);
            return;
          case "copy-thread-id":
            copyToClipboard(thread.id, { threadId: thread.id });
            return;
          case "archive": {
            if (confirmThreadArchive) {
              const confirmed = await settlePromise(() =>
                api.dialogs.confirm(m(msg`Archive subagent "${{ title: thread.title }}"?`)),
              );
              if (confirmed._tag === "Failure" || !confirmed.value) return;
            }
            fail(
              m(msg("Failed to archive subagent")),
              await archiveThread(threadRef),
              m(msg("An error occurred.")),
            );
            return;
          }
          case "delete": {
            if (confirmThreadDelete) {
              const confirmed = await settlePromise(() =>
                api.dialogs.confirm(
                  [
                    m(msg`Delete subagent "${{ title: thread.title }}"?`),
                    m(msg("This permanently clears conversation history for this thread.")),
                  ].join("\n"),
                  { variant: "destructive" },
                ),
              );
              if (confirmed._tag === "Failure" || !confirmed.value) return;
            }
            fail(
              m(msg("Failed to delete subagent")),
              await deleteThread(threadRef),
              m(msg("An error occurred.")),
            );
            return;
          }
        }
      })();
    },
  );

  const count = (parentKey: string) => {
    const keys = rowKeys(parentKey);
    return keys.length + omittedSubagentsUnder(omitted, parentKey, keys).length;
  };

  const render = (parentKey: string): ReactNode[] => {
    const subagents = groups.get(parentKey);
    if (subagents === undefined) return [];
    const expanded = expandedKeys.includes(parentKey);
    const visible = expanded
      ? subagents
      : subagents.filter((entry) => alwaysShown(entry, input.activeThreadKey));
    if (visible.length === 0) return [];
    const environmentId = visible[0]!.thread.environmentId;
    return [
      <SidebarSubagentRows
        key={`${parentKey}:subagents`}
        tree={subagents}
        subagents={visible}
        capped={expanded}
        activeThreadKey={input.activeThreadKey}
        providerEntryByInstanceId={
          input.providerEntriesByEnvironment.get(environmentId) ?? NO_PROVIDER_ENTRIES
        }
        onOpen={input.onOpen}
        onContextMenu={onContextMenu}
      />,
    ];
  };

  return { count, render };
}

/** The row's show/hide switch for its subagents; nothing when it has none. */
export function SubagentToggle(props: { threadKey: string; count: number }) {
  return props.count > 0 ? <SubagentToggleButton {...props} /> : null;
}

function SubagentToggleButton(props: { threadKey: string; count: number }) {
  const gt = useGT();
  const [expandedKeys, setExpandedKeys] = useLocalStorage(
    EXPANDED_STORAGE_KEY,
    NO_KEYS,
    ExpandedKeysSchema,
  );
  const expanded = expandedKeys.includes(props.threadKey);
  const label = expanded
    ? gt`${plural(
        { count: props.count },
        {
          one: part`Hide ${{ count: props.count }} subagent`,
          other: part`Hide ${{ count: props.count }} subagents`,
        },
      )}`
    : gt`${plural(
        { count: props.count },
        {
          one: part`Show ${{ count: props.count }} subagent`,
          other: part`Show ${{ count: props.count }} subagents`,
        },
      )}`;
  // The row underneath opens, renames and drags on these; the toggle is not part of that.
  const stop = (event: SyntheticEvent) => event.stopPropagation();
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <button
            type="button"
            aria-label={label}
            aria-expanded={expanded}
            onClick={(event) => {
              event.preventDefault();
              event.stopPropagation();
              setExpandedKeys((keys) =>
                keys.includes(props.threadKey)
                  ? keys.filter((key) => key !== props.threadKey)
                  : [...keys, props.threadKey],
              );
            }}
            onPointerDown={stop}
            onDoubleClick={stop}
            onKeyDown={stop}
            className={cn(
              "-ms-1 inline-flex h-3.5 shrink-0 cursor-pointer items-center gap-0.5 rounded-sm px-1 text-2xs leading-none tabular-nums outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
              expanded ? "text-foreground/80" : "text-muted-foreground",
            )}
          />
        }
      >
        <ChevronRightIcon aria-hidden className={cn("size-3", expanded && "rotate-90")} />
        {props.count}
      </TooltipTrigger>
      <TooltipPopup side="top">{label}</TooltipPopup>
    </Tooltip>
  );
}

/** Matches the thread rows' short relative time: "5m", "now". */
function compactTimeLabel(iso: string, now: number, m: MessageResolver): string {
  const label = formatRelativeTimeLabel(iso, m, now);
  if (label === m(msg("just now")) || label === "just now") return m(msg("now"));
  return label.endsWith(" ago") ? label.slice(0, -4) : label;
}

function statusLabel(thread: EnvironmentThreadShell, m: MessageResolver): string {
  if (threadRuntimeIsActive(thread.runtime)) return m(msg("Working"));
  switch (thread.latestRun?.status) {
    case "failed":
      return m(msg("Failed"));
    case "interrupted":
    case "cancelled":
    case "rolled_back":
      return m(msg("Stopped"));
    case "completed":
      return m(msg("Done"));
    default:
      return m(msg("Idle"));
  }
}

const alwaysShown = (entry: SidebarSubagent, activeThreadKey: string | null) =>
  entry.key === activeThreadKey || threadRuntimeIsActive(entry.thread.runtime);

/**
 * How far each listed subagent indents: one step per listed ancestor, so a
 * subagent listed without its parent sits flush instead of under a stranger.
 */
function indentDepths(
  tree: ReadonlyArray<SidebarSubagent>,
  listed: ReadonlyArray<SidebarSubagent>,
): ReadonlyMap<string, number> {
  const parentOf = new Map(tree.map((entry) => [entry.key, entry.parentKey]));
  const depths = new Map<string, number>();
  for (const entry of listed) {
    let ancestor: string | undefined = entry.parentKey;
    while (ancestor !== undefined && !depths.has(ancestor)) ancestor = parentOf.get(ancestor);
    depths.set(entry.key, ancestor === undefined ? 0 : depths.get(ancestor)! + 1);
  }
  return depths;
}

/**
 * A top-level thread's visible subagents, one line each. `capped` lists the
 * first few, plus running ones and the one being viewed, until "Show more".
 */
function SidebarSubagentRows(props: {
  /** Every subagent under the parent, listed or not. */
  tree: ReadonlyArray<SidebarSubagent>;
  subagents: ReadonlyArray<SidebarSubagent>;
  capped: boolean;
  activeThreadKey: string | null;
  providerEntryByInstanceId: ReadonlyMap<string, SubagentProviderEntry>;
  onOpen: (threadRef: ScopedThreadRef) => void;
  onContextMenu: (
    thread: EnvironmentThreadShell,
    position: MenuPosition,
    open: (threadRef: ScopedThreadRef) => void,
  ) => void;
}) {
  const [showAll, setShowAll] = useState(false);
  const cappedList = props.capped
    ? props.subagents.filter(
        (entry, index) => index < SHOWN_BEFORE_MORE || alwaysShown(entry, props.activeThreadKey),
      )
    : props.subagents;
  const shown = showAll ? props.subagents : cappedList;
  const hiddenCount = props.subagents.length - shown.length;
  const depths = indentDepths(props.tree, shown);
  return (
    <li role="presentation" className="list-none ps-3">
      <TooltipProvider delay={150} closeDelay={0} timeout={400}>
        <ul role="presentation" className="flex flex-col">
          {shown.map((entry) => (
            <SubagentLine
              key={entry.key}
              thread={entry.thread}
              depth={depths.get(entry.key) ?? 0}
              isActive={entry.key === props.activeThreadKey}
              providerEntry={
                props.providerEntryByInstanceId.get(
                  entry.thread.runtime?.providerInstanceId ??
                    entry.thread.modelSelection.instanceId,
                ) ?? null
              }
              onOpen={props.onOpen}
              onContextMenu={props.onContextMenu}
            />
          ))}
          {hiddenCount > 0 ? (
            <li className="list-none">
              <button
                type="button"
                onClick={() => setShowAll(true)}
                className={AGENT_MORE_BUTTON_CLASS}
              >
                <AgentMoreIcon />
                <T>
                  Show <Var>{hiddenCount}</Var> more
                </T>
              </button>
            </li>
          ) : showAll && cappedList.length < props.subagents.length ? (
            <li className="list-none">
              <button
                type="button"
                onClick={() => setShowAll(false)}
                className={AGENT_MORE_BUTTON_CLASS}
              >
                <AgentMoreIcon less />
                <T>Show less</T>
              </button>
            </li>
          ) : null}
        </ul>
      </TooltipProvider>
    </li>
  );
}

function SubagentAgeLabel(props: { updatedAt: string }) {
  const m = useMessages();
  const nowMinute = useNowMinute();
  return (
    <span className="shrink-0 tabular-nums text-secondary-label">
      {compactTimeLabel(props.updatedAt, Date.parse(`${nowMinute}:00Z`), m)}
    </span>
  );
}

function SubagentHoverStatus(props: { status: string; updatedAt: string }) {
  const m = useMessages();
  const nowMinute = useNowMinute();
  const now = Date.parse(`${nowMinute}:00Z`);
  return (
    <div className="min-w-0 truncate text-foreground/75">
      <T>
        <Var>{props.status}</Var> · last active{" "}
        <Var>{formatRelativeTimeLabel(props.updatedAt, m, now)}</Var>
      </T>
    </div>
  );
}

/**
 * One subagent on a single line: harness icon, title, then its age or a
 * running spinner. Finished ones recede; the hover card holds model and status.
 */
const SubagentLine = memo(function SubagentLine(props: {
  thread: EnvironmentThreadShell;
  /** Listed ancestors above this line. */
  depth: number;
  isActive: boolean;
  providerEntry: SubagentProviderEntry | null;
  onOpen: (threadRef: ScopedThreadRef) => void;
  onContextMenu: (
    thread: EnvironmentThreadShell,
    position: MenuPosition,
    open: (threadRef: ScopedThreadRef) => void,
  ) => void;
}) {
  const m = useMessages();
  const { thread, depth } = props;
  const threadRef = scopeThreadRef(thread.environmentId, thread.id);
  const running = threadRuntimeIsActive(thread.runtime);
  const isFailed = !running && thread.latestRun?.status === "failed";
  const status = statusLabel(thread, m);
  const model = shortModelLabel(thread.modelSelection.model);
  const providerName = props.providerEntry?.displayName ?? thread.runtime?.providerName ?? null;
  const details = [providerName, model].filter((part): part is string => part !== null);
  const onClick = (event: MouseEvent<HTMLAnchorElement>) => {
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.button !== 0) return;
    event.preventDefault();
    props.onOpen(threadRef);
  };
  return (
    <li className="list-none">
      <Tooltip>
        <TooltipTrigger
          render={
            <Link
              to="/$environmentId/$threadId"
              params={buildThreadRouteParams(threadRef)}
              aria-label={[thread.title, ...details, status].join(", ")}
              aria-current={props.isActive ? "page" : undefined}
              onClick={onClick}
              onContextMenu={(event) => {
                event.preventDefault();
                props.onContextMenu(thread, { x: event.clientX, y: event.clientY }, props.onOpen);
              }}
              style={{
                paddingInlineStart: `calc(var(--sidebar-row-content-inset) + ${
                  Math.min(depth, MAX_INDENT_DEPTH) * 0.75
                }rem)`,
              }}
              className={cn(
                AGENT_LINE_CLASS,
                "pe-(--sidebar-row-content-inset)",
                props.isActive
                  ? AGENT_LINE_ACTIVE_CLASS
                  : running
                    ? "text-sidebar-foreground hover:bg-sidebar-row-hover"
                    : "text-sidebar-muted-foreground/75 hover:bg-sidebar-row-hover hover:text-sidebar-foreground",
              )}
            />
          }
        >
          {props.providerEntry !== null ? (
            <ProviderInstanceIcon
              driverKind={props.providerEntry.driverKind}
              displayName={props.providerEntry.displayName}
              accentColor={props.providerEntry.accentColor}
              acpRegistryAgentId={props.providerEntry.acpRegistryAgentId}
              acpRegistryIconUrl={props.providerEntry.acpRegistryIconUrl}
              className={AGENT_LINE_ICON_CLASS}
              // Pi's solid block glyph fills its box and reads larger than the
              // outline glyphs in Other Agents and Hermes, so it draws smaller.
              iconClassName="size-2.5"
            />
          ) : (
            <CpuIcon aria-hidden className={cn(AGENT_LINE_ICON_CLASS, "opacity-60")} />
          )}
          <span className="min-w-0 flex-1 truncate">{thread.title}</span>
          {running ? (
            <CircleDashedIcon
              aria-hidden
              className={cn(AGENT_LINE_ICON_CLASS, "text-info-foreground")}
            />
          ) : (
            <>
              {isFailed ? (
                <CircleAlertIcon aria-hidden className={cn(AGENT_LINE_ICON_CLASS, "text-error")} />
              ) : null}
              <SubagentAgeLabel updatedAt={thread.updatedAt} />
            </>
          )}
        </TooltipTrigger>
        <ThreadHoverCardPopup side="right" align="start" sideOffset={4}>
          <ThreadHoverCard title={thread.title}>
            {details.length > 0 ? (
              <div className="min-w-0 truncate text-foreground/75">{details.join(" · ")}</div>
            ) : null}
            <div className="flex min-w-0 items-center gap-2">
              {running ? (
                <CircleDashedIcon className="size-3 shrink-0 text-info-foreground" />
              ) : (
                <ClockIcon className="size-3 shrink-0 stroke-muted-foreground" />
              )}
              {running ? (
                <div className="min-w-0 truncate text-foreground/75">{status}</div>
              ) : (
                <SubagentHoverStatus status={status} updatedAt={thread.updatedAt} />
              )}
            </div>
          </ThreadHoverCard>
        </ThreadHoverCardPopup>
      </Tooltip>
    </li>
  );
});
