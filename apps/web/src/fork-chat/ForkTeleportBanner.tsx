/**
 * Fork add-on(serve-efficiency): 1-click Harness Teleport selector and
 * `dispatched_unconfirmed` reconciliation banner with zero continuous animations.
 */
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import { T, useGT, Var } from "gt-react";
import {
  ArrowRightLeftIcon,
  CheckCircle2Icon,
  CopyIcon,
  FileCode2Icon,
  InfoIcon,
  RefreshCwIcon,
  Undo2Icon,
} from "lucide-react";
import { useState } from "react";

import { ComposerBanner } from "../components/chat/ComposerBanner";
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
import { cn } from "~/lib/utils";

export const TELEPORT_HARNESS_IDS = ["codex", "claude", "agy", "pi", "hermes", "opencode"] as const;

export type TeleportHarnessId = (typeof TELEPORT_HARNESS_IDS)[number];

export interface TeleportHarnessOption {
  readonly id: TeleportHarnessId;
  readonly label: string;
}

export const TELEPORT_HARNESS_OPTIONS: ReadonlyArray<TeleportHarnessOption> = [
  { id: "codex", label: "Codex" },
  { id: "claude", label: "Claude" },
  { id: "agy", label: "AGY" },
  { id: "pi", label: "Pi" },
  // oxlint-disable-next-line t3code/no-untranslated-copy -- harness product name
  { id: "hermes", label: "Hermes" },
  { id: "opencode", label: "OpenCode" },
];

export type TeleportReconciliationState =
  | "idle"
  | "pending"
  | "dispatched_unconfirmed"
  | "dispatched"
  | "resumed"
  | "failed"
  | "cancelled";

export interface ForkTeleportSessionState {
  readonly id: string;
  readonly threadId: ThreadId;
  readonly targetHarness: TeleportHarnessId | string;
  readonly status: TeleportReconciliationState;
  readonly packetJson: string;
  readonly createdAt: string;
  readonly detail?: string | null | undefined;
}

export interface ForkTeleportBannerProps {
  /** Active harness currently hosting the thread (highlighted and excluded from duplicate teleport). */
  readonly currentHarness?: TeleportHarnessId | string | null | undefined;
  /** Optional allowlist of enabled harnesses; defaults to all 6 harnesses. */
  readonly availableHarnesses?: ReadonlyArray<TeleportHarnessId> | undefined;
  /** Latest teleport record for this thread, if any. */
  readonly teleport?: ForkTeleportSessionState | null | undefined;
  /** Render inside a detached card instead of attached to the composer edge. */
  readonly detached?: boolean | undefined;
  readonly disabled?: boolean | undefined;
  /** 1-click Harness Teleport trigger. */
  readonly onTeleport?: ((targetHarness: TeleportHarnessId) => void | Promise<void>) | undefined;
  /** Reconciliation actions for `dispatched_unconfirmed` packets. */
  readonly onCheckConfirm?: ((teleportId: string) => void | Promise<void>) | undefined;
  readonly onRetry?: ((teleportId: string) => void | Promise<void>) | undefined;
  readonly onRecall?: ((teleportId: string) => void | Promise<void>) | undefined;
  readonly onViewPacket?: ((teleport: ForkTeleportSessionState) => void) | undefined;
  readonly className?: string | undefined;
}

function formatHarnessLabel(harnessId: string): string {
  const normalized = harnessId.trim().toLowerCase();
  const matched = TELEPORT_HARNESS_OPTIONS.find((option) => option.id === normalized);
  return matched?.label ?? harnessId;
}

function formatPacketJson(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length === 0) return "{}";
  try {
    return JSON.stringify(JSON.parse(trimmed), null, 2);
  } catch {
    return raw;
  }
}

/** 1-click Harness Teleport selector (`Codex` / `Claude` / `AGY` / `Pi` / `Hermes` / `OpenCode`). */
export function ForkHarnessTeleportSelector({
  currentHarness,
  availableHarnesses,
  disabled = false,
  pendingHarness = null,
  onTeleport,
  className,
}: {
  readonly currentHarness?: TeleportHarnessId | string | null | undefined;
  readonly availableHarnesses?: ReadonlyArray<TeleportHarnessId> | undefined;
  readonly disabled?: boolean | undefined;
  readonly pendingHarness?: TeleportHarnessId | null | undefined;
  readonly onTeleport?: ((targetHarness: TeleportHarnessId) => void | Promise<void>) | undefined;
  readonly className?: string | undefined;
}) {
  const gt = useGT();
  const normalizedCurrent = currentHarness?.trim().toLowerCase() ?? null;
  const allowedSet = availableHarnesses ? new Set(availableHarnesses) : null;

  return (
    <div
      data-slot="fork-harness-teleport-selector"
      role="group"
      aria-label={gt`Teleport thread to another harness`}
      className={cn("flex flex-wrap items-center gap-1", className)}
    >
      <span className="inline-flex items-center gap-1 pe-1 text-xs text-muted-foreground">
        <ArrowRightLeftIcon aria-hidden="true" className="size-3" />
        <T>Teleport</T>
      </span>
      {TELEPORT_HARNESS_OPTIONS.map((option) => {
        const isCurrent = normalizedCurrent === option.id;
        const isAllowed = allowedSet === null || allowedSet.has(option.id);
        const isPending = pendingHarness === option.id;
        const isDisabled =
          disabled ||
          isCurrent ||
          !isAllowed ||
          pendingHarness !== null ||
          onTeleport === undefined;

        return (
          <Button
            key={option.id}
            size="micro"
            variant={isCurrent ? "secondary" : "outline"}
            disabled={isDisabled}
            aria-current={isCurrent ? "true" : undefined}
            aria-label={
              isCurrent
                ? gt`Current harness: ${{ harness: option.label }}`
                : gt`Teleport thread to ${{ harness: option.label }}`
            }
            onClick={() => {
              if (onTeleport !== undefined) {
                void onTeleport(option.id);
              }
            }}
          >
            {isPending ? <T>Sending…</T> : <span dir="ltr">{option.label}</span>}
          </Button>
        );
      })}
    </div>
  );
}

/**
 * Combined composer banner providing 1-click Harness Teleport selection and the calm
 * `dispatched_unconfirmed` reconciliation controls (`Check/Confirm`, `Retry`, `Recall`,
 * `View Packet`).
 */
export function ForkTeleportBanner({
  currentHarness,
  availableHarnesses,
  teleport = null,
  detached = false,
  disabled = false,
  onTeleport,
  onCheckConfirm,
  onRetry,
  onRecall,
  onViewPacket,
  className,
}: ForkTeleportBannerProps) {
  const gt = useGT();
  const [pendingHarness, setPendingHarness] = useState<TeleportHarnessId | null>(null);
  const [busyAction, setBusyAction] = useState<"confirm" | "retry" | "recall" | null>(null);
  const [packetOpen, setPacketOpen] = useState(false);
  const [copiedPacket, setCopiedPacket] = useState(false);

  const isUnconfirmed =
    teleport !== null &&
    (teleport.status === "dispatched_unconfirmed" || teleport.status === "dispatched");
  const targetLabel = teleport !== null ? formatHarnessLabel(teleport.targetHarness) : "";

  const handleTeleport = async (harness: TeleportHarnessId) => {
    if (disabled || onTeleport === undefined || pendingHarness !== null) return;
    setPendingHarness(harness);
    await Promise.resolve(onTeleport(harness)).catch(() => undefined);
    setPendingHarness(null);
  };

  const runReconciliationAction = async (
    kind: "confirm" | "retry" | "recall",
    handler: ((teleportId: string) => void | Promise<void>) | undefined,
  ) => {
    if (teleport === null || handler === undefined || busyAction !== null) return;
    setBusyAction(kind);
    await Promise.resolve(handler(teleport.id)).catch(() => undefined);
    setBusyAction(null);
  };

  const handleOpenPacket = () => {
    if (teleport === null) return;
    setCopiedPacket(false);
    setPacketOpen(true);
    onViewPacket?.(teleport);
  };

  const handleCopyPacket = async () => {
    if (teleport === null || typeof navigator === "undefined" || !navigator.clipboard) return;
    const ok = await navigator.clipboard
      .writeText(formatPacketJson(teleport.packetJson))
      .then(() => true)
      .catch(() => false);
    if (ok) setCopiedPacket(true);
  };

  const showSelector = onTeleport !== undefined;
  if (!showSelector && !isUnconfirmed) return null;

  return (
    <div data-slot="fork-teleport-banner" className={cn("flex flex-col gap-1.5", className)}>
      {isUnconfirmed && teleport !== null ? (
        <ComposerBanner.Root variant="info" detached={detached} density="comfortable">
          <ComposerBanner.Row layout="wrap-actions">
            <ComposerBanner.Icon>
              <InfoIcon aria-hidden="true" />
            </ComposerBanner.Icon>

            <ComposerBanner.Content className="flex-wrap">
              <Badge size="sm" variant="info">
                <T>Unconfirmed</T>
              </Badge>
              <span className="text-foreground">
                <T>
                  Teleport dispatched to{" "}
                  <bdi>
                    <Var>{targetLabel}</Var>
                  </bdi>
                  ; awaiting confirmation from the target harness.
                </T>
              </span>
              {teleport.detail ? (
                <span className="text-muted-foreground">
                  <bdi>{teleport.detail}</bdi>
                </span>
              ) : null}
            </ComposerBanner.Content>

            <ComposerBanner.Actions>
              {onCheckConfirm !== undefined ? (
                <Button
                  size="xs"
                  variant="outline"
                  disabled={disabled || busyAction !== null}
                  onClick={() => {
                    void runReconciliationAction("confirm", onCheckConfirm);
                  }}
                >
                  <CheckCircle2Icon aria-hidden="true" />
                  {busyAction === "confirm" ? <T>Checking…</T> : <T>Check/Confirm</T>}
                </Button>
              ) : null}

              {onRetry !== undefined ? (
                <Button
                  size="xs"
                  variant="outline"
                  disabled={disabled || busyAction !== null}
                  onClick={() => {
                    void runReconciliationAction("retry", onRetry);
                  }}
                >
                  <RefreshCwIcon aria-hidden="true" />
                  {busyAction === "retry" ? <T>Retrying…</T> : <T>Retry</T>}
                </Button>
              ) : null}

              {onRecall !== undefined ? (
                <Button
                  size="xs"
                  variant="ghost-muted"
                  disabled={disabled || busyAction !== null}
                  onClick={() => {
                    void runReconciliationAction("recall", onRecall);
                  }}
                >
                  <Undo2Icon aria-hidden="true" />
                  {busyAction === "recall" ? <T>Recalling…</T> : <T>Recall</T>}
                </Button>
              ) : null}

              <Button size="xs" variant="ghost-muted" onClick={handleOpenPacket}>
                <FileCode2Icon aria-hidden="true" />
                <T>View Packet</T>
              </Button>
            </ComposerBanner.Actions>
          </ComposerBanner.Row>
        </ComposerBanner.Root>
      ) : null}

      {showSelector ? (
        <ComposerBanner.Root variant="default" detached={detached}>
          <ComposerBanner.Row>
            <ComposerBanner.Content>
              <ForkHarnessTeleportSelector
                currentHarness={currentHarness}
                availableHarnesses={availableHarnesses}
                disabled={disabled || busyAction !== null}
                pendingHarness={pendingHarness}
                onTeleport={handleTeleport}
              />
            </ComposerBanner.Content>
          </ComposerBanner.Row>
        </ComposerBanner.Root>
      ) : null}

      {teleport !== null ? (
        <Dialog open={packetOpen} onOpenChange={setPacketOpen}>
          <DialogPopup className="max-w-lg" data-slot="fork-teleport-packet-dialog">
            <DialogHeader>
              <DialogTitle>
                <T>
                  Teleport Packet ·{" "}
                  <bdi>
                    <Var>{targetLabel}</Var>
                  </bdi>
                </T>
              </DialogTitle>
              <DialogDescription>
                <T>
                  Crash-safe handoff packet ID <Var>{teleport.id}</Var> (status:{" "}
                  <Var>{teleport.status}</Var>).
                </T>
              </DialogDescription>
            </DialogHeader>

            <DialogPanel>
              <pre
                dir="ltr"
                className="max-h-80 overflow-auto rounded-lg border border-border/60 bg-muted/40 p-3 font-mono text-xs text-foreground"
              >
                {formatPacketJson(teleport.packetJson)}
              </pre>
            </DialogPanel>

            <DialogFooter>
              <Button
                size="sm"
                variant="outline"
                aria-label={gt`Copy teleport packet JSON`}
                onClick={() => {
                  void handleCopyPacket();
                }}
              >
                <CopyIcon aria-hidden="true" />
                {copiedPacket ? <T>Copied</T> : <T>Copy JSON</T>}
              </Button>
              <DialogClose render={<Button size="sm" variant="default" />}>
                <T>Close</T>
              </DialogClose>
            </DialogFooter>
          </DialogPopup>
        </Dialog>
      ) : null}
    </div>
  );
}
