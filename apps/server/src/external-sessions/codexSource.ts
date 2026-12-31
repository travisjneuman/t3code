/**
 * Codex external sessions from `~/.codex/sessions/` and `archived_sessions/`,
 * including external subagent rollouts while excluding T3's own Codex sessions.
 * @module external-sessions/codexSource
 */
import * as NodeOS from "node:os";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- synchronous path joins inside ExternalSessionSource factory.
import * as NodePath from "node:path";

import type { ExternalSessionMessage } from "@t3tools/contracts/forkExports";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import * as Effect from "effect/Effect";

import {
  asCount,
  asRecord,
  asString,
  branchName,
  clipMessage,
  contentText,
  type ExternalSessionSource,
  firstLine,
  isoTimestamp,
  listDirectory,
  parseJsonObject,
  readLines,
  resolveHomeDirs,
  scanLinesBackward,
  sessionDetails,
  statMtimeMs,
  statSizeMtime,
  toolLine,
} from "./ExternalSessionSource.ts";
import {
  INJECTED_USER_TEXT,
  makeCodexInsights,
  readTurnContext,
  type TurnSettings,
} from "./codexInsights.ts";

const ROLLOUT_FILE =
  /^rollout-.*-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i;
// session_meta carries the full base instructions, so the first line runs to tens of KB.
const HEAD_BYTES = 512 * 1024;
const TAIL_BYTES = 256 * 1024;
// A burst of writes larger than this re-reads the tail instead of every byte.
const APPEND_BYTES = 4 * 1024 * 1024;
// How far back past the tail to look for the open turn's start and settings.
// One long turn can write megabytes of tool output after its start.
const SEARCH_BYTES = 64 * 1024 * 1024;
// The records the list needs. Each names its type near the line's start, ahead
// of any large payload, so other lines are skipped without parsing.
const STATE_RECORD =
  /"type":"(?:turn_context|token_count|task_started|task_complete|turn_aborted)"/;
const STATE_RECORD_HEAD = 160;
const INDEX_BYTES = 256 * 1024;

const originFor = (originator: string | null, source: unknown): string | null => {
  if (originator === "Codex Desktop") return "Desktop";
  if (source === "vscode") return "VS Code";
  if (source === "cli" || originator === "codex_cli_rs") return "CLI";
  if (source === "exec") return "Exec";
  return originator;
};

const toolDetail = (name: string, payload: Record<string, unknown>): string | null => {
  const input = asString(payload.input);
  if (input !== null) return name === "apply_patch" ? patchFiles(input) : input;
  const args = parseJsonObject(asString(payload.arguments) ?? "");
  if (args === null) return null;
  const command = args.cmd ?? args.command;
  if (Array.isArray(command)) return command.filter((part) => typeof part === "string").join(" ");
  return asString(command) ?? asString(args.path) ?? asString(args.query);
};

const patchFiles = (patch: string): string =>
  [...patch.matchAll(/^\*\*\* (?:Add|Update|Delete) File: (.+)$/gm)].map((m) => m[1]).join(", ");

// Codex Desktop and the IDE extension put attachments and editor context ahead
// of the typed prompt, which follows the last request heading.
const CONTEXT_PREAMBLE = /^\s*# (?:Files mentioned by the user|Context from my IDE setup):/;
const REQUEST_HEADING = /^## My request(?: for Codex)?:/gm;
const IMAGE_ATTACHMENT = /<image\b[^>]*>[\s\S]*?<\/image>|\[Image #\d+\]/g;

/** The typed prompt in a user message, for a title; null when it holds none. */
const promptText = (text: string): string | null => {
  let prompt = text;
  if (CONTEXT_PREAMBLE.test(text)) {
    const headings = [...text.matchAll(REQUEST_HEADING)];
    const last = headings[headings.length - 1];
    if (last?.index === undefined) return null;
    prompt = text.slice(last.index + last[0].length);
  }
  prompt = prompt.replace(IMAGE_ATTACHMENT, "").trim();
  return prompt === "" ? null : prompt;
};

/** What a rollout's records say so far, kept so a write reads only what it appended. */
interface CodexTail {
  /** Byte offset read up to; always a line start. */
  end: number;
  mtimeMs: number;
  /** Whether a turn is open; null until a turn start or end is seen. */
  busy: boolean | null;
  /** The latest turn_context; unset fields fall back to the session's first turn. */
  readonly turn: TurnSettings;
  tokens: Record<string, unknown> | null;
}

const stateRecord = (line: string) =>
  STATE_RECORD.test(line.slice(0, STATE_RECORD_HEAD)) ? parseJsonObject(line) : null;

const turnBoundary = (payload: Record<string, unknown> | null): boolean | null =>
  payload?.type === "task_started"
    ? true
    : payload?.type === "task_complete" || payload?.type === "turn_aborted"
      ? false
      : null;

/** Applies a record newer than everything read so far. */
const applyNewer = (tail: CodexTail, line: string) => {
  const record = stateRecord(line);
  const payload = asRecord(record?.payload);
  if (record?.type === "turn_context") readTurnContext(payload, tail.turn);
  if (payload?.type === "token_count") tail.tokens = asRecord(payload.info) ?? tail.tokens;
  tail.busy = turnBoundary(payload) ?? tail.busy;
};

/** Applies an older record to what newer ones left unknown; true once nothing is. */
const applyOlder = (tail: CodexTail, line: string): boolean => {
  const record = stateRecord(line);
  const payload = asRecord(record?.payload);
  if (record?.type === "turn_context" && tail.turn.model === null) {
    readTurnContext(payload, tail.turn);
  }
  if (tail.busy === null) tail.busy = turnBoundary(payload);
  return tail.busy !== null && tail.turn.model !== null;
};

const subagentParentId = (source: unknown): string | null => {
  const subagent = asRecord(asRecord(source)?.subagent);
  if (subagent === null) return null;
  const threadSpawn = asRecord(subagent.thread_spawn);
  return (
    asString(threadSpawn?.parent_thread_id) ??
    asString(threadSpawn?.parent_session_id) ??
    asString(subagent.parent_thread_id) ??
    asString(subagent.parent_session_id)
  );
};

interface CodexHead {
  readonly id: string;
  readonly cwd: string | null;
  readonly origin: string | null;
  readonly parentId: string | null;
  readonly firstPrompt: string | null;
  /**
   * Any user message beyond injected context, even one with no title text (only
   * an image). Assumed for a rollout longer than the head, whose prompt may lie past it.
   */
  readonly prompted: boolean;
  /** The first turn's settings, for a tail that holds no turn_context. */
  readonly turn: Readonly<TurnSettings>;
  readonly createdAt: string | null;
  readonly version: string | null;
  /** Codex records the branch once, when the session starts. */
  readonly gitBranch: string | null;
}

export const makeCodexSource = (): ExternalSessionSource => {
  const homes = resolveHomeDirs(
    [process.env.CODEX_HOME],
    NodePath.join(NodeOS.homedir(), ".codex"),
  );
  const stores = homes.map((home) => ({
    sessions: NodePath.join(home, "sessions"),
    archivedSessions: NodePath.join(home, "archived_sessions"),
    index: NodePath.join(home, "session_index.jsonl"),
  }));

  // Every summary asks for a name, so each index tail is parsed once per change
  // to the file rather than once per session. Bounded by INDEX_BYTES per home.
  const namesByIndex = new Map<
    string,
    { size: number; mtimeMs: number; byId: Map<string, string> }
  >();
  // Hot per-session helper called from summarize: avoid flooding server.trace.ndjson.
  const threadName = Effect.fnUntraced(function* (id: string) {
    for (const { index } of stores) {
      const stat = yield* statSizeMtime(index);
      if (stat === null) continue;
      let cached = namesByIndex.get(index);
      if (cached === undefined || cached.size !== stat.size || cached.mtimeMs !== stat.mtimeMs) {
        const slice = yield* readLines(index, { fromEnd: true, maxBytes: INDEX_BYTES });
        const byId = new Map<string, string>();
        for (const line of slice?.lines ?? []) {
          const record = parseJsonObject(line);
          const recordId = asString(record?.id);
          const name = asString(record?.thread_name);
          // A later record without a name keeps the earlier name.
          if (recordId !== null && name !== null) byId.set(recordId, name);
        }
        cached = {
          size: slice?.size ?? stat.size,
          mtimeMs: slice?.mtimeMs ?? stat.mtimeMs,
          byId,
        };
        namesByIndex.set(index, cached);
      }
      const match = cached.byId.get(id);
      if (match !== undefined) return match;
    }
    return null;
  });

  // A rollout's head never changes once its first prompt is written.
  const heads = new Map<string, CodexHead>();
  // Hot per-session helper called from summarize: avoid flooding server.trace.ndjson.
  const readHead = Effect.fnUntraced(function* (path: string) {
    const cached = heads.get(path);
    if (cached !== undefined) return cached;
    const slice = yield* readLines(path, { maxBytes: HEAD_BYTES });
    const meta = asRecord(parseJsonObject(slice?.lines[0] ?? "")?.payload);
    if (slice === null || meta === null) return null;
    const originator = asString(meta.originator);
    // T3 renders its own Codex sessions (including its subagents).
    if (originator?.toLowerCase().includes("t3code")) return "hidden" as const;
    const isSubagent = asRecord(meta.source)?.subagent !== undefined;
    const id = asString(meta.id) ?? ROLLOUT_FILE.exec(NodePath.basename(path))?.[1] ?? null;
    if (id === null) return null;
    let firstPrompt: string | null = null;
    let prompted = false;
    let turn: TurnSettings | null = null;
    for (const line of slice.lines) {
      const record = parseJsonObject(line);
      const payload = asRecord(record?.payload);
      if (record?.type === "turn_context" && turn === null) {
        turn = { model: null, effort: null, approval: null, sandbox: null };
        readTurnContext(payload, turn);
      }
      if (firstPrompt !== null || payload?.type !== "message" || payload.role !== "user") continue;
      const text = contentText(payload.content, ["input_text"]);
      if (INJECTED_USER_TEXT.test(text)) continue;
      // An image-only message has no input_text yet is still a prompt.
      const image =
        Array.isArray(payload.content) &&
        payload.content.some((block) => asRecord(block)?.type === "input_image");
      if (text.trim() !== "" || image) prompted = true;
      firstPrompt = promptText(text);
    }
    const baseOrigin = originFor(originator, meta.source);
    const head: CodexHead = {
      id,
      cwd: asString(meta.cwd),
      origin: isSubagent ? (baseOrigin ? `${baseOrigin} · Subagent` : "Subagent") : baseOrigin,
      parentId: isSubagent ? subagentParentId(meta.source) : null,
      firstPrompt,
      prompted: prompted || slice.size > HEAD_BYTES,
      turn: turn ?? { model: null, effort: null, approval: null, sandbox: null },
      createdAt: asString(meta.timestamp),
      version: asString(meta.cli_version),
      gitBranch: branchName(asRecord(meta.git)?.branch),
    };
    if (firstPrompt !== null || slice.size > HEAD_BYTES) {
      if (heads.size > 1_000) heads.clear();
      heads.set(path, head);
    }
    return head;
  });

  const tails = new Map<string, CodexTail>();
  // Hot per-session helper called from summarize: avoid flooding server.trace.ndjson.
  const readTail = Effect.fnUntraced(function* (path: string) {
    const cached = tails.get(path);
    if (cached !== undefined) {
      const appended = yield* readLines(path, { from: cached.end, maxBytes: APPEND_BYTES });
      // Shrunk means rewritten; a larger burst is cheaper to read from the tail.
      if (
        appended !== null &&
        appended.size >= cached.end &&
        appended.size <= cached.end + APPEND_BYTES
      ) {
        for (const line of appended.lines) applyNewer(cached, line);
        cached.end = appended.end;
        cached.mtimeMs = appended.mtimeMs;
        return cached;
      }
      tails.delete(path);
    }
    const slice = yield* readLines(path, { fromEnd: true, maxBytes: TAIL_BYTES });
    if (slice === null) return null;
    const tail: CodexTail = {
      end: slice.end,
      mtimeMs: slice.mtimeMs,
      busy: null,
      turn: { model: null, effort: null, approval: null, sandbox: null },
      tokens: null,
    };
    for (const line of slice.lines) applyNewer(tail, line);
    if (tail.busy === null || tail.turn.model === null) {
      yield* scanLinesBackward(path, slice.start, SEARCH_BYTES, (line) => applyOlder(tail, line));
    }
    if (tails.size > 1_000) tails.clear();
    tails.set(path, tail);
    return tail;
  });

  return {
    driver: ProviderDriverKind.make("codex"),
    // Codex moves an archived rollout out of `sessions`, so what is here is unarchived.
    listsUntilArchived: true,
    // Codex Desktop holds every loaded thread's rollout open.
    writesHeldOpen: true,
    // Active `sessions/` roots come first so active rollouts take precedence over `archived_sessions/`.
    roots: [
      ...stores.map(({ sessions }) => ({ path: sessions, recursive: true })),
      ...stores.map(({ archivedSessions }) => ({ path: archivedSessions, recursive: true })),
    ],
    sessionPathsFor: (changed) =>
      Effect.succeed(ROLLOUT_FILE.test(NodePath.basename(changed)) ? [changed] : []),
    // A rollout stays in the folder of the day it started, so a thread started
    // weeks ago and used today sits in an old folder: check every file's mtime.
    // Archived rollouts under `archived_sessions/` are also scanned read-only,
    // deduped by session ID with active `sessions/` taking precedence.
    discover: Effect.fn("CodexSource.discover")(function* (sinceMs) {
      const found: Array<string> = [];
      const seenIds = new Set<string>();
      // Hot per-file loop inside CodexSource.discover: keep outer discover span only.
      const collectFile = Effect.fnUntraced(function* (
        path: string,
        name: string,
        markEvenIfOld: boolean,
      ) {
        const match = ROLLOUT_FILE.exec(name);
        if (match === null) return;
        const id = match[1]!.toLowerCase();
        if (seenIds.has(id)) return;
        if (markEvenIfOld) seenIds.add(id);
        const mtime = yield* statMtimeMs(path);
        if (mtime !== null && mtime >= sinceMs) {
          seenIds.add(id);
          found.push(path);
        }
      });
      // Directory-walk helper inside CodexSource.discover: keep outer discover span only.
      const scanDatedTree = Effect.fnUntraced(function* (root: string, markEvenIfOld: boolean) {
        for (const year of yield* listDirectory(root)) {
          if (!/^\d{4}$/.test(year)) continue;
          for (const month of yield* listDirectory(NodePath.join(root, year))) {
            for (const day of yield* listDirectory(NodePath.join(root, year, month))) {
              const dir = NodePath.join(root, year, month, day);
              for (const name of yield* listDirectory(dir)) {
                yield* collectFile(NodePath.join(dir, name), name, markEvenIfOld);
              }
            }
          }
        }
      });
      for (const { sessions } of stores) {
        yield* scanDatedTree(sessions, true);
      }
      for (const { archivedSessions } of stores) {
        for (const entry of yield* listDirectory(archivedSessions)) {
          if (ROLLOUT_FILE.test(entry)) {
            yield* collectFile(NodePath.join(archivedSessions, entry), entry, false);
          }
        }
        yield* scanDatedTree(archivedSessions, false);
      }
      return found;
    }),
    // Hot per-session loop: keep outer batch span only to avoid flooding server.trace.ndjson.
    summarize: Effect.fnUntraced(function* (path: string) {
      const head = yield* readHead(path);
      if (head === null || head === "hidden") return head ?? [];
      const tail = yield* readTail(path);
      if (tail === null) return [];
      const turn: TurnSettings = {
        model: tail.turn.model ?? head.turn.model,
        effort: tail.turn.effort ?? head.turn.effort,
        approval: tail.turn.approval ?? head.turn.approval,
        sandbox: tail.turn.sandbox ?? head.turn.sandbox,
      };
      const tokens = tail.tokens;
      const name = yield* threadName(head.id);
      return [
        {
          id: head.id,
          title: firstLine(name ?? head.firstPrompt ?? "Untitled session"),
          cwd: head.cwd,
          model: turn.model,
          origin: head.origin,
          updatedAtMs: tail.mtimeMs,
          busy: tail.busy === true,
          ...(name === null && !head.prompted ? { empty: true as const } : {}),
          ...(head.parentId !== null ? { parentId: head.parentId } : {}),
          details: sessionDetails(head.id, {
            effort: turn.effort,
            gitBranches: head.gitBranch === null ? null : [head.gitBranch],
            version: head.version,
            approval: turn.approval,
            sandbox: turn.sandbox,
            createdAt: head.createdAt,
            // Counted the way the Codex adapter counts context.
            contextTokens: asCount(asRecord(tokens?.last_token_usage)?.total_tokens),
            contextWindow: asCount(tokens?.model_context_window),
            totalTokens: asCount(asRecord(tokens?.total_token_usage)?.total_tokens),
          }),
        },
      ];
    }),
    transcriptPath: (path) => path,
    readInsights: makeCodexInsights(),
    createParser: () => {
      let counter = 0;
      return {
        push: (line) => {
          const record = parseJsonObject(line);
          const payload = asRecord(record?.payload);
          if (record?.type !== "response_item" || payload === null) return [];
          const id = asString(payload.id) ?? asString(payload.call_id) ?? `codex-${counter++}`;
          const createdAt = isoTimestamp(record.timestamp);
          const out: Array<ExternalSessionMessage> = [];
          if (payload.type === "message") {
            if (payload.role === "user") {
              const text = contentText(payload.content, ["input_text"]).trim();
              if (text !== "" && !INJECTED_USER_TEXT.test(text)) {
                out.push({ id, role: "user", text: clipMessage(text), createdAt });
              }
            } else if (payload.role === "assistant") {
              const text = contentText(payload.content, ["output_text"]).trim();
              if (text !== "")
                out.push({ id, role: "assistant", text: clipMessage(text), createdAt });
            }
          } else if (payload.type === "function_call" || payload.type === "custom_tool_call") {
            const name = asString(payload.name) ?? "tool";
            out.push({
              id,
              role: "tool",
              text: toolLine(name, toolDetail(name, payload)),
              createdAt,
            });
          }
          return out;
        },
      };
    },
  };
};
