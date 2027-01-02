/**
 * Minimal Chat Header Host Identity Pill with quick same-host thread switcher
 * and 1-click host handoff actions. Only renders when >= 2 environments are connected.
 * Zero new RPCs, zero polling, zero continuous animations.
 * Fork add-on(compact-cards).
 */
import { useAtomValue } from "@effect/atom-react";
import { connectionListStatus } from "@t3tools/client-runtime/connection";
import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import { formatRelativeTimeLabel } from "@t3tools/client-runtime/relative-time";
import {
  keptProviderTurns,
  latestProviderTurnTokenUsage,
} from "@t3tools/client-runtime/state/context-window";
import {
  threadRuntimeCanArchive,
  threadRuntimeIsActive,
  type EnvironmentThreadShell,
  type ThreadStructure,
} from "@t3tools/client-runtime/state/models";
import { threadCanStartHandoff } from "@t3tools/client-runtime/state/peerLinks";
import { sameData } from "@t3tools/client-runtime/state/same-data";
import { isThreadWorking } from "@t3tools/client-runtime/state/thread-inbox";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { useNavigate } from "@tanstack/react-router";
import * as Atom from "effect/reactivity/Atom";
import { msg, T, useGT, useMessages } from "gt-react";
import { ArrowRightLeftIcon, ChevronDownIcon, SendIcon } from "lucide-react";
import { useState } from "react";

import { armFreshSession } from "../components/chat/freshSessionArms";
import { Popover, PopoverPopup, PopoverTrigger } from "../components/ui/popover";
import { toastManager } from "../components/ui/toast";
import { ForkContextHudPill } from "../fork-chat/ForkContextHudPill";
import { buildForkRolloverHandoffPayload } from "../fork-chat/forkHandoffCommand";
import { sendThreadToBestHost } from "../fork-environments/sendToBestHost";
import type { MessageResolver } from "../i18n/messages";
import { cn } from "../lib/utils";
import { readThreadShell, useThreadStructureValue } from "../state/entities";
import {
  type EnvironmentPresentation,
  useConnectedEnvironmentIds,
  useEnvironment,
} from "../state/environments";
import { canMoveThreadsAtom, openThreadHandoffDialog } from "../state/threadHandoff";
import { environmentThreadShells } from "../state/threads";
import { buildThreadRouteParams } from "../threadRoutes";
import { hostAccentColor } from "./hostColors";

const SAME_HOST_THREAD_LIMIT = 6;

interface ChatHeaderHostPillProps {
  readonly environmentId: EnvironmentId;
  readonly threadRef: ScopedThreadRef | null;
}

function formatShortHostName(label: string, m: MessageResolver): string {
  const trimmed = label.trim();
  if (trimmed.length === 0) return m(msg("Host"));
  return trimmed.replace(/(?:\.[^.]+\.ts\.net|\.ts\.net|\.local|\.lan)$/i, "");
}

function formatRouteSummary(
  environment: EnvironmentPresentation,
  m: MessageResolver,
): string | null {
  switch (environment.entry.target._tag) {
    case "PrimaryConnectionTarget":
      return m(msg("Local"));
    case "RelayConnectionTarget":
      return m(msg("Relay"));
    case "SshConnectionTarget":
      return "SSH";
    case "BearerConnectionTarget":
      return m(msg("Direct"));
  }
}

function parseTimestampMs(iso: string | null | undefined): number {
  if (!iso) return 0;
  const parsed = Date.parse(iso);
  return Number.isFinite(parsed) ? parsed : 0;
}

function threadSortMs(thread: EnvironmentThreadShell): number {
  return Math.max(
    parseTimestampMs(thread.latestRun?.completedAt),
    parseTimestampMs(thread.latestRun?.startedAt),
    parseTimestampMs(thread.updatedAt),
  );
}

function formatRelativeCompact(timestampMs: number, nowMs: number, m: MessageResolver): string {
  if (timestampMs <= 0) return "";
  const label = formatRelativeTimeLabel(new Date(timestampMs).toISOString(), m, nowMs);
  if (label === m(msg("just now")) || label === "just now") return m(msg("now"));
  return label.endsWith(" ago") ? label.slice(0, -4) : label;
}

interface SameHostThreadSummary {
  readonly id: EnvironmentThreadShell["id"];
  readonly environmentId: EnvironmentId;
  readonly title: string;
  readonly working: boolean;
  readonly sortMs: number;
}

const sameHostThreadsAtomFamily = Atom.family((key: string) => {
  const separator = key.indexOf("\u0000");
  const environmentId = key.slice(0, separator) as EnvironmentId;
  const excludeThreadId = key.slice(separator + 1);
  return Atom.make((get): ReadonlyArray<SameHostThreadSummary> => {
    const shells = get(environmentThreadShells.quietThreadShellsAtom);
    return shells
      .filter(
        (thread) =>
          thread.environmentId === environmentId &&
          thread.archivedAt === null &&
          thread.deletedAt === null &&
          thread.handoff?.state !== "departed" &&
          thread.lineage.relationshipToParent !== "subagent" &&
          (excludeThreadId === "" || thread.id !== excludeThreadId),
      )
      .map((thread) => ({
        id: thread.id,
        environmentId: thread.environmentId,
        title: thread.title,
        working: isThreadWorking(thread) || threadRuntimeIsActive(thread.runtime),
        sortMs: threadSortMs(thread),
      }))
      .toSorted(
        (left, right) =>
          Number(right.working) - Number(left.working) ||
          right.sortMs - left.sortMs ||
          left.id.localeCompare(right.id),
      )
      .slice(0, SAME_HOST_THREAD_LIMIT);
  }).pipe(
    Atom.withEquality(sameData),
    Atom.setIdleTTL(0),
    Atom.withLabel(`fork-ux:same-host-threads:${key}`),
  );
});

interface ContextHudSnapshot {
  readonly threadTitle: string;
  readonly usedTokens: number;
  readonly inputTokens: number | null;
  readonly cachedInputTokens: number | null;
  readonly outputTokens: number | null;
  readonly maxTokens: number | null;
  readonly recentTurnTotals: ReadonlyArray<number>;
}

function selectContextHudSnapshot(structure: ThreadStructure | null): ContextHudSnapshot | null {
  if (structure === null) return null;
  const activeProviderThread = structure.providerThreads.find(
    (providerThread) => providerThread.id === structure.thread.activeProviderThreadId,
  );
  const turns = keptProviderTurns(structure);
  const liveUsage = latestProviderTurnTokenUsage(turns, structure, activeProviderThread);
  if (liveUsage === null) return null;

  const recentTurnTotals = turns
    .map((turn) => turn.tokenUsage?.usedTokens)
    .filter((value): value is number => typeof value === "number" && value > 0);

  return {
    threadTitle: structure.thread.title,
    usedTokens: liveUsage.usedTokens,
    inputTokens: liveUsage.inputTokens ?? null,
    cachedInputTokens: liveUsage.cachedInputTokens ?? null,
    outputTokens: liveUsage.outputTokens ?? null,
    maxTokens: liveUsage.maxTokens ?? null,
    recentTurnTotals,
  };
}

function HostPopoverContent({
  environment,
  environmentId,
  hostLabel,
  accentColor,
  threadRef,
  onClose,
}: {
  readonly environment: EnvironmentPresentation | null;
  readonly environmentId: EnvironmentId;
  readonly hostLabel: string;
  readonly accentColor: string;
  readonly threadRef: ScopedThreadRef | null;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const navigate = useNavigate();
  const sameHostThreads = useAtomValue(
    sameHostThreadsAtomFamily(`${environmentId}\u0000${threadRef?.threadId ?? ""}`),
  );
  const canMove = useAtomValue(canMoveThreadsAtom(environmentId));
  const [sendingToBestHost, setSendingToBestHost] = useState(false);

  const isConnected =
    environment !== null &&
    environment.entry.enabled &&
    environment.connection.phase === "connected";
  const statusText =
    environment !== null
      ? connectionListStatus(environment.connection, environment.entry.enabled, m)
      : gt`Unknown`;
  const routeText = environment !== null ? formatRouteSummary(environment, m) : null;

  const [openedAtMs] = useState(() => Date.now());

  const activeShell = threadRef === null ? null : readThreadShell(threadRef);
  const canHandoff =
    threadRef !== null &&
    activeShell !== null &&
    activeShell.archivedAt === null &&
    threadCanStartHandoff(activeShell.handoff) &&
    canMove;
  const isRunning = activeShell !== null && !threadRuntimeCanArchive(activeShell.runtime);

  const handleSelectThread = (thread: Pick<SameHostThreadSummary, "environmentId" | "id">) => {
    onClose();
    void navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(scopeThreadRef(thread.environmentId, thread.id)),
    });
  };

  const handleSendToBestHost = () => {
    if (threadRef === null || sendingToBestHost || isRunning) return;
    setSendingToBestHost(true);
    onClose();
    void sendThreadToBestHost(threadRef).finally(() => {
      setSendingToBestHost(false);
    });
  };

  const handleOpenHandoffDialog = () => {
    if (threadRef === null || isRunning) return;
    onClose();
    openThreadHandoffDialog(threadRef);
  };

  return (
    <div className="space-y-2.5 text-xs">
      <div className="flex items-center justify-between gap-2 border-b border-border/60 pb-2">
        <div className="flex min-w-0 items-center gap-1.5">
          <span
            aria-hidden
            className="size-2 shrink-0 rounded-full"
            style={{ backgroundColor: accentColor }}
          />
          <span className="truncate font-medium text-foreground">{hostLabel}</span>
        </div>
        <span
          className={cn(
            "shrink-0 text-2xs",
            isConnected ? "text-muted-foreground" : "text-warning",
          )}
        >
          {routeText ? `${statusText} · ${routeText}` : statusText}
        </span>
      </div>

      <div className="space-y-1">
        <div className="px-1 text-3xs font-medium tracking-wide text-muted-foreground/80 uppercase">
          <T>On this host</T>
        </div>
        {sameHostThreads.length > 0 ? (
          <div className="space-y-0.5">
            {sameHostThreads.map((thread) => (
              <button
                key={thread.id}
                type="button"
                onClick={() => handleSelectThread(thread)}
                className="flex w-full cursor-pointer items-center gap-2 rounded-md px-1.5 py-1 text-left text-xs text-foreground transition-colors hover:bg-accent focus-visible:outline-hidden focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring"
              >
                <span
                  aria-hidden
                  className={cn(
                    "size-1.5 shrink-0 rounded-full",
                    thread.working ? "bg-info-foreground" : "bg-muted-foreground/40",
                  )}
                />
                <span className="min-w-0 flex-1 truncate">
                  {thread.title || gt`Untitled thread`}
                </span>
                <span className="shrink-0 text-2xs text-muted-foreground tabular-nums">
                  {thread.working ? (
                    <T>Active</T>
                  ) : (
                    formatRelativeCompact(thread.sortMs, openedAtMs, m)
                  )}
                </span>
              </button>
            ))}
          </div>
        ) : (
          <p className="px-1.5 py-1 text-2xs text-muted-foreground">
            <T>No other recent threads on this host.</T>
          </p>
        )}
      </div>

      {canHandoff ? (
        <div className="space-y-0.5 border-t border-border/60 pt-2">
          <button
            type="button"
            disabled={isRunning || sendingToBestHost}
            onClick={handleSendToBestHost}
            className="flex w-full cursor-pointer items-center gap-2 rounded-md px-1.5 py-1.5 text-left text-xs text-foreground transition-colors hover:bg-accent disabled:cursor-not-allowed disabled:opacity-50 focus-visible:outline-hidden focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring"
          >
            <SendIcon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
            <span className="min-w-0 flex-1 truncate">
              <T>Send to best host</T>
            </span>
            {isRunning ? (
              <span className="shrink-0 text-3xs text-muted-foreground">
                <T>Running</T>
              </span>
            ) : null}
          </button>
          <button
            type="button"
            disabled={isRunning || sendingToBestHost}
            onClick={handleOpenHandoffDialog}
            className="flex w-full cursor-pointer items-center gap-2 rounded-md px-1.5 py-1.5 text-left text-xs text-foreground transition-colors hover:bg-accent disabled:cursor-not-allowed disabled:opacity-50 focus-visible:outline-hidden focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring"
          >
            <ArrowRightLeftIcon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
            <span className="min-w-0 flex-1 truncate">
              <T>Move to another host…</T>
            </span>
          </button>
        </div>
      ) : null}
    </div>
  );
}

function ChatHeaderHostPillInner({ environmentId, threadRef }: ChatHeaderHostPillProps) {
  const gt = useGT();
  const m = useMessages();
  const [open, setOpen] = useState(false);
  const environment = useEnvironment(environmentId);

  const hostLabel = environment?.label ?? environmentId;
  const shortHostName = formatShortHostName(hostLabel, m);
  const accentColor = hostAccentColor(hostLabel);
  const isConnected =
    environment === null ||
    (environment.entry.enabled && environment.connection.phase === "connected");
  const isError =
    environment !== null &&
    (environment.connection.phase === "error" || environment.connection.phase === "unsupported");

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        render={
          <button
            type="button"
            aria-label={gt`Host ${{ host: hostLabel }}`}
            data-slot="fork-chat-header-host-pill"
            onContextMenu={(event) => event.stopPropagation()}
            className="inline-flex h-5 max-w-32 shrink-0 cursor-pointer items-center gap-1.5 rounded-full border border-border/70 bg-muted/40 px-2 text-2xs font-medium text-muted-foreground transition-colors [-webkit-app-region:no-drag] hover:border-border hover:bg-muted/80 hover:text-foreground focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
          />
        }
      >
        <span
          aria-hidden
          className={cn(
            "size-1.5 shrink-0 rounded-full",
            !isConnected && (isError ? "bg-error/80" : "bg-warning/80"),
          )}
          style={isConnected ? { backgroundColor: accentColor } : undefined}
        />
        <span className="min-w-0 truncate">{shortHostName}</span>
        <ChevronDownIcon aria-hidden className="size-2.5 shrink-0 opacity-65" />
      </PopoverTrigger>
      <PopoverPopup align="end" side="bottom" sideOffset={6} width="sm" padding="compact">
        {open ? (
          <HostPopoverContent
            environment={environment}
            environmentId={environmentId}
            hostLabel={hostLabel}
            accentColor={accentColor}
            threadRef={threadRef}
            onClose={() => setOpen(false)}
          />
        ) : null}
      </PopoverPopup>
    </Popover>
  );
}

function ChatHeaderContextHudPillInner({ threadRef }: { readonly threadRef: ScopedThreadRef }) {
  const gt = useGT();
  const snapshot = useThreadStructureValue(threadRef, selectContextHudSnapshot);
  if (snapshot === null) return null;

  const handleRollover = async () => {
    const payload = buildForkRolloverHandoffPayload({
      sourceThreadId: threadRef.threadId,
      nextGoal: snapshot.threadTitle || gt`Continue active task in fresh context window`,
      targetEnvironmentId: threadRef.environmentId,
    });
    armFreshSession(scopedThreadKey(threadRef));
    if (typeof navigator !== "undefined" && navigator.clipboard) {
      await navigator.clipboard.writeText(JSON.stringify(payload, null, 2)).catch(() => undefined);
    }
    toastManager.add({
      type: "info",
      title: gt`Fresh context rollover armed for your next message`,
      timeout: 3000,
    });
  };

  return (
    <ForkContextHudPill
      usage={{
        usedTokens: snapshot.usedTokens,
        inputTokens: snapshot.inputTokens,
        cachedInputTokens: snapshot.cachedInputTokens,
        outputTokens: snapshot.outputTokens,
        maxTokens: snapshot.maxTokens,
        recentTurnTotals: snapshot.recentTurnTotals,
      }}
      onRollover={handleRollover}
    />
  );
}

/** Sleek chat header host identity pill + live Context HUD pill. */
export function ChatHeaderHostPill(props: ChatHeaderHostPillProps) {
  const connectedEnvironmentIds = useConnectedEnvironmentIds();
  const hudPill =
    props.threadRef !== null ? <ChatHeaderContextHudPillInner threadRef={props.threadRef} /> : null;
  if (connectedEnvironmentIds.length < 2) return hudPill;
  return (
    <>
      {hudPill}
      <ChatHeaderHostPillInner {...props} />
    </>
  );
}
