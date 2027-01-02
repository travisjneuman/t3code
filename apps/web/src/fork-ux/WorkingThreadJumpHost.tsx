/**
 * Global Mod+Shift+J instant thread jump across all connected environments (running threads first,
 * then recently finished unread/unvisited threads) plus decoupled Command Palette actions.
 * Fork add-on(core).
 */
import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import {
  hasUnseenCompletion,
  resolveThreadListRowStatus,
  type ThreadListStatus,
} from "@t3tools/client-runtime/state/thread-status";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { useNavigate } from "@tanstack/react-router";
import { getMessages, mSource, msg, useMessages } from "gt-react";
import { ActivityIcon, ZapIcon } from "lucide-react";
import { useEffect } from "react";

import { ITEM_ICON_CLASS, type CommandPaletteActionItem } from "../components/CommandPalette.logic";
import { resolveThreadLastVisitedAt } from "../components/Sidebar.logic";
import { toastManager } from "../components/ui/toast";
import { useStableCallback } from "../hooks/useStableCallback";
import { useThreadRouteTarget } from "../hooks/useThreadRouteTarget";
import type { MessageResolver } from "../i18n/messages";
import { useOwnerWindow } from "../lib/ownerWindow";
import { isMacPlatform } from "../lib/utils";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { readVisibleThreadShells } from "../state/entities";
import { environmentSummaries } from "../state/presentation";
import { buildThreadRouteParams } from "../threadRoutes";
import { useUiStateStore } from "../uiStateStore";

export const OPEN_COMMAND_CENTER_EVENT = "t3:fork:open-command-center";

const RECENT_UNVISITED_FINISH_WINDOW_MS = 24 * 60 * 60 * 1000;

const ACTIVE_JUMP_STATUSES: ReadonlySet<ThreadListStatus> = new Set<ThreadListStatus>([
  "preparing",
  "working",
  "waiting",
  "approval",
  "input",
  "action",
  "request",
]);

export type ThreadJumpNavigate = (options: {
  to: "/$environmentId/$threadId";
  params: { environmentId: EnvironmentId; threadId: ThreadId };
}) => unknown;

export interface JumpToThreadOptions {
  readonly navigate: ThreadJumpNavigate;
  readonly currentThreadKey?: string | null;
  readonly resolve?: MessageResolver;
}

const NO_ACTIVE_THREADS_MESSAGE = msg("No active or unread finished threads");
const ALREADY_VIEWING_ONLY_ACTIVE_MESSAGE = msg("Already viewing the only active thread");

export function openCommandCenter(): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new CustomEvent(OPEN_COMMAND_CENTER_EVENT));
}

function parseTimestampMs(value: string | null | undefined): number {
  if (!value) return 0;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

function threadActivitySortMs(thread: EnvironmentThreadShell): number {
  return Math.max(
    parseTimestampMs(thread.latestRun?.completedAt),
    parseTimestampMs(thread.latestRun?.startedAt),
    parseTimestampMs(thread.updatedAt),
  );
}

function compareByRecentThenKey(
  left: { readonly key: string; readonly sortMs: number },
  right: { readonly key: string; readonly sortMs: number },
): number {
  return right.sortMs - left.sortMs || left.key.localeCompare(right.key);
}

function collectJumpCandidates(): ReadonlyArray<{
  readonly key: string;
  readonly thread: EnvironmentThreadShell;
}> {
  const connectedIds = new Set(
    appAtomRegistry.get(environmentSummaries.connectedEnvironmentIdsAtom),
  );
  const localVisited = useUiStateStore.getState().threadLastVisitedAtById;
  const nowMs = Date.now();
  const running: Array<{
    readonly key: string;
    readonly thread: EnvironmentThreadShell;
    readonly sortMs: number;
  }> = [];
  const finishedUnread: Array<{
    readonly key: string;
    readonly thread: EnvironmentThreadShell;
    readonly sortMs: number;
  }> = [];

  for (const thread of readVisibleThreadShells()) {
    if (thread.deletedAt !== null || thread.archivedAt !== null) continue;
    if (connectedIds.size > 0 && !connectedIds.has(thread.environmentId)) continue;

    const key = scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));
    const lastVisitedAt = resolveThreadLastVisitedAt(thread.lastVisitedAt, localVisited[key]);
    const status = resolveThreadListRowStatus({
      ...thread,
      lastVisitedAt,
    });

    if (ACTIVE_JUMP_STATUSES.has(status)) {
      running.push({ key, thread, sortMs: threadActivitySortMs(thread) });
      continue;
    }

    const unseenCompletion = hasUnseenCompletion({
      latestRun: thread.latestRun,
      lastVisitedAt,
      source: thread.source,
    });
    const completedAtMs = parseTimestampMs(thread.latestRun?.completedAt);
    const recentlyFinishedUnvisited =
      !unseenCompletion &&
      lastVisitedAt === undefined &&
      thread.settledOverride !== "settled" &&
      thread.latestRun?.status === "completed" &&
      completedAtMs > 0 &&
      nowMs - completedAtMs <= RECENT_UNVISITED_FINISH_WINDOW_MS;

    if (unseenCompletion || recentlyFinishedUnvisited) {
      finishedUnread.push({
        key,
        thread,
        sortMs: completedAtMs || threadActivitySortMs(thread),
      });
    }
  }

  running.sort(compareByRecentThenKey);
  finishedUnread.sort(compareByRecentThenKey);
  return [...running, ...finishedUnread];
}

function showJumpInfoToast(message: string, timeout: number, resolve?: MessageResolver): void {
  if (resolve) {
    toastManager.add({ type: "info", title: resolve(message), timeout });
    return;
  }
  void getMessages().then((m) => {
    toastManager.add({ type: "info", title: m(message), timeout });
  });
}

export function jumpToNextActiveOrFinishedThread(options: JumpToThreadOptions): boolean {
  const candidates = collectJumpCandidates();
  if (candidates.length === 0) {
    showJumpInfoToast(NO_ACTIVE_THREADS_MESSAGE, 2500, options.resolve);
    return false;
  }

  const currentKey = options.currentThreadKey ?? null;
  const currentIndex =
    currentKey === null ? -1 : candidates.findIndex((candidate) => candidate.key === currentKey);

  if (candidates.length === 1 && currentIndex === 0) {
    showJumpInfoToast(ALREADY_VIEWING_ONLY_ACTIVE_MESSAGE, 2000, options.resolve);
    return false;
  }

  const target =
    currentIndex >= 0 ? candidates[(currentIndex + 1) % candidates.length]! : candidates[0]!;

  void options.navigate({
    to: "/$environmentId/$threadId",
    params: buildThreadRouteParams(scopeThreadRef(target.thread.environmentId, target.thread.id)),
  });
  return true;
}

export function buildForkUxPaletteActions(
  options: JumpToThreadOptions,
  resolve: MessageResolver = mSource,
): ReadonlyArray<CommandPaletteActionItem> {
  return [
    {
      kind: "action",
      value: "action:fork:jump-active-thread",
      searchTerms: [
        "jump",
        "active",
        "working",
        "running",
        "finished",
        "unread",
        "next thread",
        "cycle",
      ],
      title: resolve(msg("Jump to active or finished thread")),
      description:
        typeof navigator !== "undefined" && isMacPlatform(navigator.platform)
          ? "⌘⇧J"
          : "Ctrl+Shift+J",
      icon: <ZapIcon className={ITEM_ICON_CLASS} />,
      run: async () => {
        jumpToNextActiveOrFinishedThread({ ...options, resolve: await getMessages() });
      },
    },
    {
      kind: "action",
      value: "action:fork:open-command-center",
      searchTerms: [
        "active now",
        "command center",
        "dashboard",
        "fleet",
        "running",
        "threads",
        "hosts",
      ],
      title: resolve(msg("Open Active Now Command Center")),
      icon: <ActivityIcon className={ITEM_ICON_CLASS} />,
      run: async () => {
        openCommandCenter();
      },
    },
  ];
}

export function WorkingThreadJumpHost() {
  const ownerWindow = useOwnerWindow();
  const m = useMessages();
  const navigate = useNavigate();
  const routeTarget = useThreadRouteTarget();
  const currentThreadKey =
    routeTarget?.kind === "server" ? scopedThreadKey(routeTarget.threadRef) : null;

  const handleJump = useStableCallback(() => {
    jumpToNextActiveOrFinishedThread({ navigate, currentThreadKey, resolve: m });
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Registers global Mod+Shift+J keyboard chord on ownerWindow to cycle active and unread finished threads.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.repeat || event.isComposing) return;
      const modPressed = isMacPlatform(navigator.platform)
        ? event.metaKey && !event.ctrlKey
        : event.ctrlKey && !event.metaKey;
      if (!modPressed || !event.shiftKey || event.altKey) return;
      if (event.key.toLowerCase() !== "j") return;
      event.preventDefault();
      event.stopPropagation();
      handleJump();
    };
    ownerWindow.addEventListener("keydown", onKeyDown, true);
    return () => {
      ownerWindow.removeEventListener("keydown", onKeyDown, true);
    };
  }, [handleJump, ownerWindow]);

  return null;
}
