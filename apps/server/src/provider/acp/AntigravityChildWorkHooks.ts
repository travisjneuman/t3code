/**
 * Fork add-on(serve-efficiency): bounded LRU stat cache to skip re-reading and re-parsing
 * unchanged Antigravity child transcripts during polling, extracted from AntigravityChildWork.ts
 * to keep upstream diffs minimal.
 *
 * @module provider/acp/AntigravityChildWorkHooks
 */

export interface ChildTranscriptStat {
  readonly size: number;
  readonly mtimeMs: number;
}

export type ChildTranscriptRawResult =
  | { readonly unchanged: true; readonly stat: ChildTranscriptStat }
  | {
      readonly unchanged: false;
      readonly contents: string;
      readonly truncated: boolean;
      readonly stat: ChildTranscriptStat;
    };

const MAX_CACHED_CHILD_TRANSCRIPT_STATS = 512;

interface CachedChildTranscriptStat {
  readonly size: number;
  readonly mtimeMs: number;
  readonly childCount: number;
  readonly childIdsKey: string;
  readonly model: string | undefined;
}

const cachedChildTranscriptStats = new Map<string, CachedChildTranscriptStat>();

const setCachedChildTranscriptStat = (key: string, value: CachedChildTranscriptStat): void => {
  cachedChildTranscriptStats.delete(key);
  cachedChildTranscriptStats.set(key, value);
  if (cachedChildTranscriptStats.size > MAX_CACHED_CHILD_TRANSCRIPT_STATS) {
    const oldestKey = cachedChildTranscriptStats.keys().next().value;
    if (oldestKey !== undefined) cachedChildTranscriptStats.delete(oldestKey);
  }
};

/** Compare current file stat against the last shown poll's stat. */
export function checkChildTranscriptStat(
  stat: { readonly size: number; readonly mtimeMs: number },
  skipIfStat?: ChildTranscriptStat | undefined,
):
  | { readonly unchanged: true; readonly stat: ChildTranscriptStat }
  | { readonly unchanged: false; readonly stat: ChildTranscriptStat } {
  const currentStat: ChildTranscriptStat = { size: stat.size, mtimeMs: stat.mtimeMs };
  if (
    skipIfStat !== undefined &&
    skipIfStat.size === currentStat.size &&
    skipIfStat.mtimeMs === currentStat.mtimeMs
  ) {
    return { unchanged: true, stat: currentStat };
  }
  return { unchanged: false, stat: currentStat };
}

/** Per-poll helper encapsulating stat-cache lookup, invalidation, and updates across children. */
export function makeChildTranscriptPollCache(input: {
  readonly profileRoot: string;
  readonly rootSessionId: string;
  readonly nativeTaskId: string;
  readonly children: ReadonlyArray<{ readonly conversationId: string }>;
  readonly finalize: boolean;
}) {
  const childCount = input.children.length;
  const childIdsKey = input.children.map((child) => child.conversationId).join("\0");

  const prepare = (conversationId: string) => {
    const statKey = JSON.stringify([
      input.profileRoot,
      input.rootSessionId,
      input.nativeTaskId,
      conversationId,
    ]);
    const cachedStat = cachedChildTranscriptStats.get(statKey);
    const skipIfStat: ChildTranscriptStat | undefined =
      !input.finalize &&
      cachedStat !== undefined &&
      cachedStat.childCount === childCount &&
      cachedStat.childIdsKey === childIdsKey
        ? { size: cachedStat.size, mtimeMs: cachedStat.mtimeMs }
        : undefined;

    const handleSkippedOrEmpty = (
      raw: ChildTranscriptRawResult | undefined,
      rosterModel: string | undefined,
    ): { readonly entries: Array<never>; readonly model: string | undefined } => {
      if (raw !== undefined && raw.unchanged) {
        return { entries: [], model: rosterModel ?? cachedStat?.model };
      }
      cachedChildTranscriptStats.delete(statKey);
      return { entries: [], model: rosterModel };
    };

    const recordAndResolveModel = (
      stat: ChildTranscriptStat,
      entryCount: number,
      rosterModel: string | undefined,
      parsedModel: string | undefined,
    ): string | undefined => {
      if (input.finalize) {
        cachedChildTranscriptStats.delete(statKey);
      } else if (entryCount > 0) {
        setCachedChildTranscriptStat(statKey, {
          size: stat.size,
          mtimeMs: stat.mtimeMs,
          childCount,
          childIdsKey,
          model: parsedModel,
        });
      } else {
        cachedChildTranscriptStats.delete(statKey);
      }
      return rosterModel ?? parsedModel;
    };

    return { skipIfStat, handleSkippedOrEmpty, recordAndResolveModel };
  };

  return { prepare };
}
