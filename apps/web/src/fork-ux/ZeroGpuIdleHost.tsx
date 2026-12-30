/**
 * Pauses CSS animations and heavy transitions whenever the T3 window is hidden or unfocused, and
 * tags battery discharge so laptop GPUs and fans stay silent when idle. Fork add-on(serve-efficiency).
 */
import { useEffect } from "react";

interface BatteryManagerLike extends EventTarget {
  readonly charging: boolean;
}

interface NavigatorWithBattery extends Navigator {
  getBattery?: () => Promise<BatteryManagerLike>;
}

export function ZeroGpuIdleHost() {
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Syncs window visibility, focus, and battery state to root data attributes for zero-GPU idle CSS.
  useEffect(() => {
    const root = document.documentElement;
    let windowFocused = typeof document.hasFocus === "function" ? document.hasFocus() : true;

    const syncIdle = () => {
      if (document.hidden || !windowFocused) {
        root.dataset.forkWindowIdle = "true";
      } else {
        delete root.dataset.forkWindowIdle;
      }
    };

    const onVisibilityChange = () => {
      if (!document.hidden && typeof document.hasFocus === "function") {
        windowFocused = document.hasFocus();
      }
      syncIdle();
    };
    const onBlur = () => {
      windowFocused = false;
      syncIdle();
    };
    const onFocus = () => {
      windowFocused = true;
      syncIdle();
    };

    syncIdle();
    document.addEventListener("visibilitychange", onVisibilityChange);
    window.addEventListener("blur", onBlur);
    window.addEventListener("focus", onFocus);

    let cancelled = false;
    let battery: BatteryManagerLike | null = null;
    const syncBattery = () => {
      if (battery && !battery.charging) {
        root.dataset.forkOnBattery = "true";
      } else {
        delete root.dataset.forkOnBattery;
      }
    };

    const nav = navigator as NavigatorWithBattery;
    if (typeof nav.getBattery === "function") {
      void nav
        .getBattery()
        .then((manager) => {
          if (cancelled) return;
          battery = manager;
          syncBattery();
          manager.addEventListener("chargingchange", syncBattery);
        })
        .catch(() => undefined);
    }

    return () => {
      cancelled = true;
      document.removeEventListener("visibilitychange", onVisibilityChange);
      window.removeEventListener("blur", onBlur);
      window.removeEventListener("focus", onFocus);
      battery?.removeEventListener("chargingchange", syncBattery);
      delete root.dataset.forkWindowIdle;
      delete root.dataset.forkOnBattery;
    };
  }, []);

  return null;
}
