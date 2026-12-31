/**
 * Sessions older than the sidebar list: the walk cross-agent search reads
 * (session-search/candidates.ts), and the lookup that lets the session view
 * open one of its results. Fork add-on; see docs/internals/external-sessions.md.
 *
 * @module external-sessions/sessionHistory
 */
// oxlint-disable-next-line effecttsgo/node-builtin-import -- synchronous path joins and basename matching.
import * as NodePath from "node:path";

import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import { type ExternalSessionSource, listDirectory } from "./ExternalSessionSource.ts";

const DAY_MS = 24 * 60 * 60 * 1000;
/** How far back search reads, and so how old a session the view can open. */
export const HISTORY_WINDOW_MS = 90 * DAY_MS;
// A rollout lives under the day it started; one started this long before the
// window and still written to inside it is not looked for.
const CODEX_START_SLACK_MS = 365 * DAY_MS;
// One session id names one file; more matches than this are not that session.
const MAX_ID_MATCHES = 4;

// Directory-walk helper inside SessionHistory.codexSessionPaths: keep outer batch span only.
const dayDirs = Effect.fnUntraced(function* (root: string, oldestMs: number) {
  const oldestIso = DateTime.formatIso(DateTime.makeUnsafe(oldestMs));
  const oldestKey =
    Number(oldestIso.slice(0, 4)) * 10_000 +
    Number(oldestIso.slice(5, 7)) * 100 +
    Number(oldestIso.slice(8, 10));
  const dirs: Array<string> = [];
  for (const year of yield* listDirectory(root)) {
    if (!/^\d{4}$/.test(year)) continue;
    for (const month of yield* listDirectory(NodePath.join(root, year))) {
      for (const day of yield* listDirectory(NodePath.join(root, year, month))) {
        const key = Number(year) * 10_000 + Number(month) * 100 + Number(day);
        if (Number.isFinite(key) && key >= oldestKey) {
          dirs.push(NodePath.join(root, year, month, day));
        }
      }
    }
  }
  return dirs;
});

const CODEX_ROLLOUT_ID =
  /^rollout-.*-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i;

/**
 * Codex's own discovery stats every rollout; this walks only the day folders
 * the slack allows plus any flat archived rollouts across every Codex root,
 * deduping by session ID with earlier (active `sessions/`) roots winning.
 * Its paths are not filtered by mtime; callers that need that stat them.
 */
const codexSessionPaths = Effect.fn("SessionHistory.codexSessionPaths")(function* (
  source: ExternalSessionSource,
  sinceMs: number,
) {
  const paths: Array<string> = [];
  const seenIds = new Set<string>();
  // Hot per-file loop inside SessionHistory.codexSessionPaths: keep outer batch span only.
  const addCandidate = Effect.fnUntraced(function* (candidatePath: string) {
    for (const resolved of yield* source.sessionPathsFor(candidatePath)) {
      const id = CODEX_ROLLOUT_ID.exec(NodePath.basename(resolved))?.[1]?.toLowerCase();
      if (id !== undefined) {
        if (seenIds.has(id)) continue;
        seenIds.add(id);
      }
      paths.push(resolved);
    }
  });
  for (const { path: root } of source.roots) {
    for (const entry of yield* listDirectory(root)) {
      if (CODEX_ROLLOUT_ID.test(entry)) {
        yield* addCandidate(NodePath.join(root, entry));
      }
    }
    for (const dir of yield* dayDirs(root, sinceMs - CODEX_START_SLACK_MS)) {
      for (const name of yield* listDirectory(dir)) {
        yield* addCandidate(NodePath.join(dir, name));
      }
    }
  }
  return paths;
});

/** Session paths that may have been active since `sinceMs`, however long ago that is. */
export const historySessionPaths = (
  source: ExternalSessionSource,
  sinceMs: number,
): Effect.Effect<ReadonlyArray<string>, never, FileSystem.FileSystem> =>
  source.driver === "codex" ? codexSessionPaths(source, sinceMs) : source.discover(sinceMs);

/**
 * Every store with a file or folder per session names it after the session
 * id: Claude `<id>.jsonl`, Codex `rollout-<time>-<id>.jsonl`, Pi
 * `<time>_<id>.jsonl`, Grok `<id>/`.
 */
const namesSession = (path: string, id: string) => {
  const name = NodePath.basename(path);
  return (
    name === id ||
    name === `${id}.jsonl` ||
    name.endsWith(`-${id}.jsonl`) ||
    name.endsWith(`_${id}.jsonl`)
  );
};

/**
 * Paths in the history window that are named after session `id`, for the
 * caller to summarize. One directory walk; nothing is read beyond it.
 * Antigravity keeps every session in one database the list already reads, so
 * it never gets here.
 */
export const findSessionPaths = (
  source: ExternalSessionSource,
  id: string,
): Effect.Effect<ReadonlyArray<string>, never, FileSystem.FileSystem> =>
  id.length === 0
    ? Effect.succeed([])
    : Clock.currentTimeMillis.pipe(
        Effect.flatMap((now) => historySessionPaths(source, now - HISTORY_WINDOW_MS)),
        Effect.map((paths) =>
          [...new Set(paths)].filter((path) => namesSession(path, id)).slice(0, MAX_ID_MATCHES),
        ),
      );
