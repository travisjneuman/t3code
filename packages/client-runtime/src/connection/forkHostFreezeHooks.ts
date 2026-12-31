/**
 * Fork add-on(serve-efficiency): host event-loop stall cause diagnostics, including
 * Windows per-process CPU time reporting when host load averages are unavailable.
 *
 * @module client-runtime/connection/forkHostFreezeHooks
 */
import type { ServerEventLoopStall } from "@t3tools/contracts/server";
import { msg, plural, part } from "gt-i18n";

export function stallCause(
  hostLabel: string,
  { loadAverage, cpuCount, processCpu }: ServerEventLoopStall,
) {
  // Sent only without a load average (Windows). It is this process's CPU time, not the host's.
  if (processCpu !== undefined) {
    const cpuSeconds = Math.round(processCpu.cpuMs / 1000);
    const intervalSeconds = Math.round(processCpu.intervalMs / 1000);
    return msg`T3 Code on ${{ host: hostLabel }} used ${{ cpuSeconds }}s of CPU time in the ${{ intervalSeconds }}s that included the freeze.`;
  }
  if (loadAverage !== undefined && loadAverage > cpuCount) {
    return msg`Its CPU is overloaded (load ${{ load: Math.round(loadAverage) }} on ${plural(
      { cpuCount },
      {
        one: part`${{ cpuCount }} core`,
        other: part`${{ cpuCount }} cores`,
      },
    )}).`;
  }
  return msg`T3 Code on ${{ host: hostLabel }} was too busy to answer.`;
}
