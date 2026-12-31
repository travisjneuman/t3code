/**
 * Fork add-on(serve-efficiency): Windows/no-loadavg process CPU fallback for
 * noticeable event-loop stalls, extracted from `EventLoopMonitor.ts`.
 *
 * @module observability/forkEventLoopMonitorHooks
 */
import type { ServerEventLoopStall } from "@t3tools/contracts/server";

import type { EventLoopReadings } from "./EventLoopMonitor.ts";

/**
 * Without a load average (Windows), the sample's own process CPU time is the only
 * measured figure to show; the stall lies inside that sample's interval.
 */
export function stallProcessCpuFallback(
  readings: Pick<EventLoopReadings, "loadAverage" | "elapsedMs" | "usage">,
): Pick<ServerEventLoopStall, "processCpu"> {
  const intervalMs = Math.round(readings.elapsedMs);
  if (readings.loadAverage !== undefined || intervalMs <= 0) return {};
  return {
    processCpu: {
      cpuMs: Math.max(
        0,
        Math.round((readings.usage.userCPUTime + readings.usage.systemCPUTime) / 1000),
      ),
      intervalMs,
    },
  };
}
