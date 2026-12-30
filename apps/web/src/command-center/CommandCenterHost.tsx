/**
 * App-wide host for the Calm "Active Now" Command Center modal. Listens for
 * `OPEN_COMMAND_CENTER_EVENT` and `Mod+Shift+A` and renders `null` when closed
 * so it has zero render cost and zero atom subscriptions while closed.
 * Fork add-on(command-center).
 */
import { lazy, Suspense, useEffect, useState } from "react";

import { isMacPlatform } from "../lib/utils";

export const OPEN_COMMAND_CENTER_EVENT = "t3:fork:open-command-center";

const LazyCommandCenterModal = lazy(() =>
  import("./CommandCenterModal").then((module) => ({
    default: module.CommandCenterModal,
  })),
);

/** Dispatches the custom window event that opens the Command Center modal. */
export function openCommandCenter(): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new CustomEvent(OPEN_COMMAND_CENTER_EVENT));
}

export function CommandCenterHost() {
  const [open, setOpen] = useState(false);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to window custom event and Mod+Shift+A shortcut for the Command Center modal.
  useEffect(() => {
    const handleOpenEvent = () => {
      setOpen(true);
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.repeat || event.isComposing) return;
      const isMac = isMacPlatform(navigator.platform);
      const hasMod = isMac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
      if (!hasMod || !event.shiftKey || event.altKey) return;
      if (event.key.toLowerCase() !== "a") return;
      event.preventDefault();
      event.stopPropagation();
      setOpen((current) => !current);
    };

    window.addEventListener(OPEN_COMMAND_CENTER_EVENT, handleOpenEvent);
    window.addEventListener("keydown", handleKeyDown);
    return () => {
      window.removeEventListener(OPEN_COMMAND_CENTER_EVENT, handleOpenEvent);
      window.removeEventListener("keydown", handleKeyDown);
    };
  }, []);

  if (!open) return null;

  return (
    <Suspense fallback={null}>
      <LazyCommandCenterModal onClose={() => setOpen(false)} />
    </Suspense>
  );
}
