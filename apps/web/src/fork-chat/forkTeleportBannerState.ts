/**
 * Lightweight atoms and banner hook for Harness Teleport so `ForkTeleportBanner.tsx` lazy-loads.
 * Fork add-on(agent-instructions).
 */
import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Atom from "effect/reactivity/Atom";
import { useGT } from "gt-react";
import { ArrowRightLeftIcon } from "lucide-react";
import { createElement, lazy, Suspense } from "react";

import type { ComposerBannerStackItem } from "../components/chat/ComposerBannerStack";
import { appAtomRegistry } from "../rpc/atomRegistry";

export const TELEPORT_HARNESS_IDS = ["codex", "claude", "agy", "pi", "hermes", "opencode"] as const;

export type TeleportHarnessId = (typeof TELEPORT_HARNESS_IDS)[number];

export type TeleportReconciliationState =
  | "idle"
  | "copied"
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

export interface ForkTeleportBannerEntry {
  readonly visible: boolean;
  readonly teleport: ForkTeleportSessionState | null;
}

const LazyForkTeleportBannerSlot = lazy(() =>
  import("./ForkTeleportBanner").then((module) => ({
    default: module.ForkTeleportBannerSlot,
  })),
);

const teleportBannerStateAtom = Atom.make<ReadonlyMap<string, ForkTeleportBannerEntry>>(
  new Map(),
).pipe(Atom.keepAlive, Atom.withLabel("fork-chat:teleport-banner"));

// Narrow per-thread derived selector so opening/updating a teleport banner in one thread
// never re-renders unaffected threads or streaming composers.
const teleportBannerEntryAtomFamily = Atom.family((key: string) =>
  Atom.map(teleportBannerStateAtom, (entries) => entries.get(key) ?? null).pipe(
    Atom.setIdleTTL(0),
    Atom.withLabel(`fork-chat:teleport-banner-entry:${key}`),
  ),
);

function teleportKey(environmentId: EnvironmentId, threadId: ThreadId): string {
  return `${environmentId}\u0000${threadId}`;
}

export function updateTeleportEntry(
  environmentId: EnvironmentId,
  threadId: ThreadId,
  updater: (current: ForkTeleportBannerEntry | undefined) => ForkTeleportBannerEntry | undefined,
): void {
  const key = teleportKey(environmentId, threadId);
  const current = appAtomRegistry.get(teleportBannerStateAtom);
  const nextValue = updater(current.get(key));
  const next = new Map(current);
  if (nextValue === undefined) {
    next.delete(key);
  } else {
    next.set(key, nextValue);
  }
  appAtomRegistry.set(teleportBannerStateAtom, next);
}

/** Opens the Harness Teleport composer banner for a thread (and optionally stages a target harness). */
export function openTeleportForThread(
  environmentId: EnvironmentId,
  threadId: ThreadId,
  initialPacket?: ForkTeleportSessionState | null,
): void {
  updateTeleportEntry(environmentId, threadId, (current) => ({
    visible: true,
    teleport: initialPacket ?? current?.teleport ?? null,
  }));
}

/** Dismisses the Harness Teleport composer banner for a thread. */
export function closeTeleportForThread(environmentId: EnvironmentId, threadId: ThreadId): void {
  updateTeleportEntry(environmentId, threadId, () => undefined);
}

/**
 * Appends the lazy Harness Teleport banner only when opened or unconfirmed for this thread.
 */
export function useForkTeleportBanner(
  items: ReadonlyArray<ComposerBannerStackItem>,
  environmentId: EnvironmentId,
  threadId: ThreadId,
): ReadonlyArray<ComposerBannerStackItem> {
  const gt = useGT();
  const entry = useAtomValue(teleportBannerEntryAtomFamily(teleportKey(environmentId, threadId)));
  if (entry === null || (!entry.visible && entry.teleport === null)) {
    return items;
  }

  return [
    ...items,
    {
      id: `fork-teleport-banner:${threadId}`,
      variant: "default",
      icon: createElement(ArrowRightLeftIcon),
      title: gt`Harness Handoff`,
      dismissLabel: gt`Dismiss harness handoff`,
      closesOnEscape: true,
      onDismiss: () => closeTeleportForThread(environmentId, threadId),
      children: createElement(
        Suspense,
        { fallback: null },
        createElement(LazyForkTeleportBannerSlot, {
          environmentId,
          threadId,
          teleport: entry.teleport,
        }),
      ),
    },
  ];
}
