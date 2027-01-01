/**
 * Fork add-on(serve-efficiency): zero-LLM Wake-Up Digest modal (`Mod+Shift+W`)
 * with 1-click "File Brief to Notes" and pop-out-safe `useOwnerWindow` listeners.
 */
import {
  formatCompactTokenCount,
  formatWakeupDigestMarkdown,
  selectWakeupDigest,
  type SwarmThreadNodeInput,
  type WakeupAttentionReason,
  type WakeupDigest,
  type WakeupDigestEntry,
} from "@t3tools/client-runtime/fork-fleet-selectors";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { msg, T, useGT, useMessages, Var } from "gt-react";
import {
  AlertTriangleIcon,
  BellRingIcon,
  CheckCircle2Icon,
  ClockIcon,
  FileTextIcon,
  ListChecksIcon,
} from "lucide-react";
import { useEffect, useState } from "react";

import { Badge } from "../components/ui/badge";
import { Button } from "../components/ui/button";
import {
  Dialog,
  DialogClose,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../components/ui/dialog";
import { Kbd, KbdGroup } from "../components/ui/kbd";
import type { MessageResolver } from "../i18n/messages";
import { isHTMLElementOfAnyWindow, useOwnerWindow } from "~/lib/ownerWindow";
import { textDirection } from "~/textDirection";

export interface ForkWakeupDigestFilePayload {
  readonly markdown: string;
  readonly digest: WakeupDigest;
}

export interface ForkWakeupDigestModalProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly threads?: ReadonlyArray<SwarmThreadNodeInput> | undefined;
  /** Optional precomputed digest from `selectWakeupDigest`. */
  readonly digest?: WakeupDigest | null | undefined;
  readonly sinceMs: number;
  readonly nowMs?: number | undefined;
  readonly stallThresholdMs?: number | undefined;
  /** Enables the owner-window `Mod+Shift+W` shortcut toggle (default `true`). */
  readonly enableShortcut?: boolean | undefined;
  readonly onSelectThread?:
    | ((ref: { readonly environmentId: EnvironmentId; readonly threadId: ThreadId }) => void)
    | undefined;
  /** Invoked by 1-click "File Brief to Notes" with deterministic zero-LLM Markdown. */
  readonly onFileBriefToNotes?:
    | ((payload: ForkWakeupDigestFilePayload) => void | Promise<void>)
    | undefined;
  readonly fileToNotesDisabled?: boolean | undefined;
  readonly fileToNotesDisabledReason?: string | null | undefined;
}

function isEditableTarget(target: EventTarget | null): boolean {
  if (!isHTMLElementOfAnyWindow(target)) return false;
  if (target.isContentEditable) return true;
  const tag = target.tagName;
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT";
}

function isApplePlatform(): boolean {
  if (typeof navigator === "undefined") return false;
  return /Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent);
}

function attentionLabel(reason: WakeupAttentionReason | null, m: MessageResolver): string {
  switch (reason) {
    case "approval":
      return m(msg("Approval"));
    case "input":
      return m(msg("Input"));
    case "plan":
      return m(msg("Plan"));
    case "subagent":
      return m(msg("Subagent"));
    case "guest":
      return m(msg("Guest"));
    case "error":
      return m(msg("Failed"));
    case null:
      return m(msg("Review"));
  }
}

function DigestSection({
  title,
  count,
  badgeVariant,
  entries,
  emptyText,
  onSelectThread,
  onClose,
  m,
}: {
  readonly title: string;
  readonly count: number;
  readonly badgeVariant: "warning" | "error" | "success";
  readonly entries: ReadonlyArray<WakeupDigestEntry>;
  readonly emptyText: string;
  readonly onSelectThread?: ForkWakeupDigestModalProps["onSelectThread"];
  readonly onClose: () => void;
  readonly m: MessageResolver;
}) {
  return (
    <section className="space-y-2">
      <div className="flex items-center justify-between gap-2">
        <h3 className="font-semibold text-xs tracking-wide text-foreground uppercase">{title}</h3>
        <Badge size="sm" variant={count > 0 ? badgeVariant : "secondary"}>
          <span className="tabular-nums">{count}</span>
        </Badge>
      </div>

      {entries.length === 0 ? (
        <p className="rounded-lg border border-border/50 bg-muted/30 px-3 py-2 text-xs text-muted-foreground">
          {emptyText}
        </p>
      ) : (
        <ul className="divide-y divide-border/50 rounded-lg border border-border/60 bg-card/70">
          {entries.map((entry) => (
            <li
              key={entry.id}
              className="flex items-center justify-between gap-2 px-3 py-2 text-xs"
            >
              <div className="min-w-0 flex-1">
                {onSelectThread ? (
                  <button
                    type="button"
                    className="block w-full truncate text-start font-medium text-foreground hover:underline focus-visible:outline-2 focus-visible:outline-ring"
                    onClick={() => {
                      onSelectThread({
                        environmentId: entry.environmentId,
                        threadId: entry.id,
                      });
                      onClose();
                    }}
                  >
                    <span dir={textDirection(entry.title)}>{entry.title}</span>
                  </button>
                ) : (
                  <span
                    dir={textDirection(entry.title)}
                    className="block truncate font-medium text-foreground"
                  >
                    {entry.title}
                  </span>
                )}
              </div>

              <div className="flex shrink-0 items-center gap-1.5">
                {entry.hostLabel ? (
                  <span className="max-w-20 truncate text-2xs text-muted-foreground">
                    <bdi>{entry.hostLabel}</bdi>
                  </span>
                ) : null}
                {entry.tokenTotal > 0 ? (
                  <span dir="ltr" className="font-mono text-2xs text-muted-foreground tabular-nums">
                    {formatCompactTokenCount(entry.tokenTotal)}
                  </span>
                ) : null}
                {entry.attentionReason !== null ? (
                  <Badge
                    size="sm"
                    variant={entry.attentionReason === "error" ? "destructive" : "warning"}
                  >
                    {attentionLabel(entry.attentionReason, m)}
                  </Badge>
                ) : null}
              </div>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

/** Zero-LLM "While You Were Away" wake-up digest modal (`Mod+Shift+W`). */
export function ForkWakeupDigestModal({
  open,
  onOpenChange,
  threads,
  digest: precomputedDigest,
  sinceMs,
  nowMs,
  stallThresholdMs,
  enableShortcut = true,
  onSelectThread,
  onFileBriefToNotes,
  fileToNotesDisabled = false,
  fileToNotesDisabledReason = null,
}: ForkWakeupDigestModalProps) {
  const gt = useGT();
  const m = useMessages();
  const ownerWindow = useOwnerWindow();
  const [filingState, setFilingState] = useState<"idle" | "filing" | "filed" | "error">("idle");
  const [filingError, setFilingError] = useState<string | null>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- registers owner-window Mod+Shift+W keyboard shortcut so users can open or dismiss the wake-up brief from main and pop-out windows
  useEffect(() => {
    if (!enableShortcut) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented) return;
      if (!(event.metaKey || event.ctrlKey) || !event.shiftKey || event.altKey) return;
      if (event.key.toLowerCase() !== "w") return;
      if (isEditableTarget(event.target)) return;
      event.preventDefault();
      onOpenChange(!open);
    };
    ownerWindow.addEventListener("keydown", handleKeyDown);
    return () => {
      ownerWindow.removeEventListener("keydown", handleKeyDown);
    };
  }, [enableShortcut, onOpenChange, open, ownerWindow]);

  const digest =
    precomputedDigest ??
    selectWakeupDigest(threads ?? [], sinceMs, {
      nowMs,
      stallThresholdMs,
    });

  const isMac = isApplePlatform();
  const canFile =
    onFileBriefToNotes !== undefined &&
    !fileToNotesDisabled &&
    filingState !== "filing" &&
    !digest.isEmpty;

  const handleOpenChange = (nextOpen: boolean) => {
    if (!nextOpen) {
      setFilingState("idle");
      setFilingError(null);
    }
    onOpenChange(nextOpen);
  };

  const handleFileBrief = async () => {
    if (!canFile || onFileBriefToNotes === undefined) return;
    setFilingState("filing");
    setFilingError(null);
    const markdown = formatWakeupDigestMarkdown(digest, {
      title: m(msg("While You Were Away")),
      generatedForWindow: m(msg("Window since")),
      summaryHeading: m(msg("Summary")),
      needsYouHeading: m(msg("Needs You")),
      stalledHeading: m(msg("Stalled")),
      completedHeading: m(msg("Completed")),
      emptyLine: m(msg("None")),
    });
    const outcome = await Promise.resolve(onFileBriefToNotes({ markdown, digest }))
      .then(() => ({ ok: true as const, message: null }))
      .catch((error: unknown) => ({
        ok: false as const,
        message: error instanceof Error ? error.message : m(msg("Could not file brief to notes.")),
      }));
    if (outcome.ok) {
      setFilingState("filed");
    } else {
      setFilingState("error");
      setFilingError(outcome.message);
    }
  };

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogPopup className="max-w-xl" data-slot="fork-wakeup-digest-modal">
        <DialogHeader>
          <div className="flex items-center justify-between gap-3">
            <DialogTitle>
              <span className="inline-flex items-center gap-2">
                <ListChecksIcon aria-hidden="true" className="size-4 text-muted-foreground" />
                <T>While You Were Away</T>
              </span>
            </DialogTitle>
            <KbdGroup aria-label={gt`Shortcut: Mod+Shift+W`}>
              <Kbd variant="outline">{isMac ? "⌘" : "Ctrl"}</Kbd>
              <Kbd variant="outline">⇧</Kbd>
              <Kbd variant="outline">W</Kbd>
            </KbdGroup>
          </div>
          <DialogDescription>
            <T>
              Instant zero-LLM summary across your fleet: <Var>{digest.needsYou.length}</Var>{" "}
              needing you, <Var>{digest.stalled.length}</Var> stalled,{" "}
              <Var>{digest.completed.length}</Var> completed.
            </T>
          </DialogDescription>
        </DialogHeader>

        <DialogPanel>
          <div className="grid grid-cols-3 gap-2">
            <div className="rounded-lg border border-border/60 bg-muted/30 px-3 py-2">
              <div className="flex items-center gap-1 text-2xs text-muted-foreground">
                <BellRingIcon aria-hidden="true" className="size-3" />
                <T>Needs You</T>
              </div>
              <div className="mt-0.5 font-semibold text-base text-foreground tabular-nums">
                {digest.needsYou.length}
              </div>
            </div>

            <div className="rounded-lg border border-border/60 bg-muted/30 px-3 py-2">
              <div className="flex items-center gap-1 text-2xs text-muted-foreground">
                <AlertTriangleIcon aria-hidden="true" className="size-3" />
                <T>Stalled</T>
              </div>
              <div className="mt-0.5 font-semibold text-base text-foreground tabular-nums">
                {digest.stalled.length}
              </div>
            </div>

            <div className="rounded-lg border border-border/60 bg-muted/30 px-3 py-2">
              <div className="flex items-center gap-1 text-2xs text-muted-foreground">
                <CheckCircle2Icon aria-hidden="true" className="size-3" />
                <T>Completed</T>
              </div>
              <div className="mt-0.5 font-semibold text-base text-foreground tabular-nums">
                {digest.completed.length}
              </div>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-3 text-xs text-muted-foreground">
            <span className="inline-flex items-center gap-1 tabular-nums">
              <ClockIcon aria-hidden="true" className="size-3.5" />
              <T>
                <Var>{digest.stillRunningCount}</Var> still running
              </T>
            </span>
            {digest.totalTokens > 0 ? (
              <span dir="ltr" className="font-mono tabular-nums">
                <T>
                  <Var>{formatCompactTokenCount(digest.totalTokens)}</Var> tokens observed
                </T>
              </span>
            ) : null}
          </div>

          <div className="space-y-4">
            <DigestSection
              title={m(msg("Needs You"))}
              count={digest.needsYou.length}
              badgeVariant="warning"
              entries={digest.needsYou}
              emptyText={m(msg("Nothing waiting on your approval, input, or plan review."))}
              onSelectThread={onSelectThread}
              onClose={() => handleOpenChange(false)}
              m={m}
            />

            <DigestSection
              title={m(msg("Stalled"))}
              count={digest.stalled.length}
              badgeVariant="error"
              entries={digest.stalled}
              emptyText={m(msg("No stalled workers detected."))}
              onSelectThread={onSelectThread}
              onClose={() => handleOpenChange(false)}
              m={m}
            />

            <DigestSection
              title={m(msg("Completed"))}
              count={digest.completed.length}
              badgeVariant="success"
              entries={digest.completed}
              emptyText={m(msg("No completed threads in this window."))}
              onSelectThread={onSelectThread}
              onClose={() => handleOpenChange(false)}
              m={m}
            />
          </div>
        </DialogPanel>

        <DialogFooter className="items-center justify-between">
          <div className="min-w-0 flex-1 text-xs">
            {filingState === "filed" ? (
              <span className="font-medium text-success-foreground">
                <T>Brief filed to notes.</T>
              </span>
            ) : filingState === "error" && filingError ? (
              <span className="text-destructive">{filingError}</span>
            ) : fileToNotesDisabledReason ? (
              <span className="text-muted-foreground">{fileToNotesDisabledReason}</span>
            ) : null}
          </div>

          <div className="flex items-center gap-2">
            {onFileBriefToNotes !== undefined ? (
              <Button
                size="sm"
                variant="default"
                disabled={!canFile}
                onClick={() => {
                  void handleFileBrief();
                }}
              >
                <FileTextIcon aria-hidden="true" />
                {filingState === "filing" ? <T>Filing brief…</T> : <T>File Brief to Notes</T>}
              </Button>
            ) : null}
            <DialogClose render={<Button size="sm" variant="outline" />}>
              <T>Close</T>
            </DialogClose>
          </div>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
