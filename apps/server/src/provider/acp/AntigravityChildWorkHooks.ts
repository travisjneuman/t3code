// oxlint-disable effecttsgo/node-builtin-import -- reads Antigravity native transcript files directly via open/fstat.
/**
 * Fork add-on(serve-efficiency): bounded LRU stat cache to skip re-reading and re-parsing
 * unchanged Antigravity child transcripts during polling, extracted from AntigravityChildWork.ts
 * to keep upstream diffs minimal.
 *
 * @module provider/acp/AntigravityChildWorkHooks
 */
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeURL from "node:url";

import type { AcpSubagentTranscriptEntry } from "@t3tools/provider-acp/server/adapter";

import { antigravityManagedPath } from "./AntigravityProfilePaths.ts";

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

/** Reads the tail of a child transcript, skipping the read when its stat matches `skipIfStat`. */
async function readChildTranscriptRawCached(
  profileRoot: string,
  child: { readonly conversationId: string; readonly logUri?: string | undefined },
  byteCap: number,
  skipIfStat?: ChildTranscriptStat | undefined,
): Promise<ChildTranscriptRawResult | undefined> {
  const expected = (
    await antigravityManagedPath(
      profileRoot,
      [
        "antigravity-acp",
        "brain",
        child.conversationId,
        ".system_generated",
        "logs",
        "transcript.jsonl",
      ],
      "file",
    )
  )?.path;
  if (expected === undefined) return undefined;
  if (child.logUri !== undefined) {
    let named: string;
    try {
      named = NodeURL.fileURLToPath(child.logUri);
    } catch {
      return undefined;
    }
    if ((await NodeFSP.realpath(named).catch(() => undefined)) !== expected) return undefined;
  }
  const handle = await NodeFSP.open(
    expected,
    NodeFS.constants.O_RDONLY | (NodeFS.constants.O_NOFOLLOW ?? 0),
  );
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) return undefined;
    const statCheck = checkChildTranscriptStat(stat, skipIfStat);
    if (statCheck.unchanged) return statCheck;
    const tailStart = Math.max(0, stat.size - byteCap);
    // One extra byte tells whether the retained tail starts on a line boundary.
    const readStart = Math.max(0, tailStart - 1);
    const buffer = Buffer.alloc(stat.size - readStart);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, readStart);
    const bytes = buffer.subarray(0, bytesRead);
    let lineStart = 0;
    if (tailStart > 0) {
      const newline = bytes.indexOf(0x0a);
      if (newline === -1) {
        return { unchanged: false, contents: "", truncated: true, stat: statCheck.stat };
      }
      lineStart = newline + 1;
    }
    const contents = bytes.toString("utf8", lineStart);
    return { unchanged: false, contents, truncated: tailStart > 0, stat: statCheck.stat };
  } finally {
    await handle.close();
  }
}

/** Poll every child transcript in a batch using the stat LRU cache to skip unchanged files. */
export async function readChildrenWithPollCache(input: {
  readonly profileRoot: string;
  readonly rootSessionId: string;
  readonly nativeTaskId: string;
  readonly launches: ReadonlyArray<{ readonly role: string; readonly prompt: string }>;
  readonly children: ReadonlyArray<{
    readonly conversationId: string;
    readonly logUri?: string | undefined;
  }>;
  readonly defaultPrompt: string;
  readonly byteCap: number;
  readonly multiChild: boolean;
  readonly finalize?: boolean | undefined;
  readonly swarmMembers: ReadonlyMap<string, { readonly model: string | undefined }>;
  readonly parseEntries: (
    contents: string,
    options: {
      readonly prompt: string;
      readonly childPrefix?: string | undefined;
      readonly childLabel?: string | undefined;
      readonly finalize?: boolean | undefined;
      readonly truncated?: boolean | undefined;
    },
  ) => ReadonlyArray<AcpSubagentTranscriptEntry>;
  readonly latestPlannerModel: (contents: string) => string | undefined;
}): Promise<
  ReadonlyArray<{
    readonly entries: ReadonlyArray<AcpSubagentTranscriptEntry>;
    readonly model: string | undefined;
  }>
> {
  const pollCache = makeChildTranscriptPollCache({
    profileRoot: input.profileRoot,
    rootSessionId: input.rootSessionId,
    nativeTaskId: input.nativeTaskId,
    children: input.children,
    finalize: input.finalize === true,
  });
  return Promise.all(
    input.children.map(async (child, index) => {
      const rosterModel = input.swarmMembers.get(child.conversationId)?.model;
      const lookup = pollCache.prepare(child.conversationId);
      const raw = await readChildTranscriptRawCached(
        input.profileRoot,
        child,
        input.byteCap,
        lookup.skipIfStat,
      ).catch(() => undefined);
      if (raw === undefined || raw.unchanged || raw.contents.length === 0) {
        return lookup.handleSkippedOrEmpty(raw, rosterModel);
      }
      const launch = input.launches[index];
      // Prefix even a lone child, so its item ids hold when a sibling appears later.
      const entries = input
        .parseEntries(raw.contents, {
          prompt: launch?.prompt ?? input.defaultPrompt,
          childPrefix: `${child.conversationId}:`,
          childLabel: input.multiChild ? launch?.role || child.conversationId : undefined,
          finalize: input.finalize,
          truncated: raw.truncated,
        })
        .map((entry) => ({ ...entry, childKey: child.conversationId }));
      return {
        entries,
        model: lookup.recordAndResolveModel(
          raw.stat,
          entries.length,
          rosterModel,
          input.latestPlannerModel(raw.contents),
        ),
      };
    }),
  );
}
