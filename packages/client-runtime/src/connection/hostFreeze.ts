import type { ServerEventLoopStall } from "@t3tools/contracts";
import { mSource, msg, plural, part } from "gt-i18n";
import type { M } from "gt-i18n";

export interface HostFreezeNotice {
  readonly title: string;
  readonly description: string;
}

/**
 * Says why a host stopped answering, from the recent stall it reports on
 * connect. Web shows it as a toast, mobile in the environment's connection row.
 */
export function hostFreezeNotice(
  hostLabel: string,
  stall: ServerEventLoopStall | undefined,
  resolve: M = mSource,
): HostFreezeNotice | null {
  if (stall === undefined) return null;
  return {
    title: resolve(
      msg`${{ host: hostLabel }} froze for ${{ seconds: Math.round(stall.durationMs / 1000) }}s`,
    ),
    description: resolve(stallCause(hostLabel, stall)),
  };
}

function stallCause(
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
