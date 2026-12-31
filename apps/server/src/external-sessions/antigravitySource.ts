/**
 * Antigravity conversations across App, IDE, CLI, Backup, and custom homes
 * (`~/.gemini/antigravity.../conversation_summaries.db`), with live JSONL
 * transcripts from `brain/<id>/.system_generated/logs/transcript.jsonl`.
 *
 * @module external-sessions/antigravitySource
 */
// oxlint-disable-next-line effecttsgo/node-builtin-import -- synchronous transcript checks inside ExternalSessionSource factory.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- pure synchronous path joins inside ExternalSessionSource factory.
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import * as NodeURL from "node:url";

import type { ExternalSessionMessage } from "@t3tools/contracts/forkExports";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import * as Effect from "effect/Effect";

import {
  asCount,
  asRecord,
  asString,
  clipMessage,
  type ExternalSessionInfo,
  type ExternalSessionSource,
  firstLine,
  isoTimestamp,
  parseJsonObject,
  resolveHomeDirs,
  sessionDetails,
  timestampMs,
  toolLine,
} from "./ExternalSessionSource.ts";
import { makeAntigravityUsage } from "./antigravityInsights.ts";

const DATABASE = "conversation_summaries.db";
const TRANSCRIPT_FILE = "transcript.jsonl";
const MAX_ROWS = 250;
const FIRST_LINE_READ_BYTES = 8 * 1024;

interface AntigravityRootSpec {
  readonly root: string;
  readonly database: string;
  readonly brainDir: string;
  readonly conversationsDir: string;
  readonly origin: string;
}

interface StoredAntigravityEntry {
  readonly info: ExternalSessionInfo;
  readonly transcriptPath: string | null;
}

interface CachedRootState {
  readonly fingerprint: string | null;
  readonly paths: ReadonlyArray<string>;
  readonly entries: ReadonlyMap<
    string,
    { readonly fingerprint: string; readonly entry: StoredAntigravityEntry }
  >;
}

const statFileStamp = (filePath: string): string | null => {
  try {
    const stat = NodeFS.statSync(filePath);
    return `${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
  } catch {
    return null;
  }
};

const statDatabaseFingerprint = (databasePath: string): string | null => {
  const main = statFileStamp(databasePath);
  if (main === null) return null;
  const wal = statFileStamp(`${databasePath}-wal`) ?? "none";
  return `${main}|${wal}`;
};

const entryFingerprint = (entry: StoredAntigravityEntry): string => {
  const { info, transcriptPath } = entry;
  return [
    info.id,
    info.title,
    info.cwd ?? "",
    info.origin ?? "",
    String(info.updatedAtMs),
    info.busy ? "1" : "0",
    info.parentId ?? "",
    String(info.details.stepCount ?? ""),
    transcriptPath ?? "",
  ].join("\u0000");
};

const firstWorkspace = (value: unknown): string | null => {
  try {
    const uris: unknown = JSON.parse(typeof value === "string" ? value : "[]");
    const uri = Array.isArray(uris) ? asString(uris[0]) : null;
    return uri === null ? null : uri.startsWith("file:") ? NodeURL.fileURLToPath(uri) : uri;
  } catch {
    return null;
  }
};

const extractUserRequestText = (raw: string): string => {
  const userReq = /<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/i.exec(raw);
  if (userReq?.[1] !== undefined) return userReq[1].trim();
  const sysContent =
    /<SYSTEM_MESSAGE>[\s\S]*?\bcontent=([\s\S]*?)(?:\s*<\/SYSTEM_MESSAGE>|$)/i.exec(raw);
  if (sysContent?.[1] !== undefined) return sysContent[1].trim();
  return raw
    .replace(/<CONTEXT_SUMMARY>[\s\S]*?<\/CONTEXT_SUMMARY>/gi, "")
    .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/gi, "")
    .trim();
};

const readFirstPromptTitle = (transcriptPath: string): string | null => {
  let fd: number | undefined;
  try {
    fd = NodeFS.openSync(transcriptPath, "r");
    const buf = Buffer.alloc(FIRST_LINE_READ_BYTES);
    const bytesRead = NodeFS.readSync(fd, buf, 0, buf.length, 0);
    if (bytesRead <= 0) return null;
    const chunk = buf.toString("utf8", 0, bytesRead);
    const nl = chunk.indexOf("\n");
    const line = nl === -1 ? chunk : chunk.slice(0, nl);
    const record = parseJsonObject(line);
    const content = asString(record?.content);
    if (content === null) return null;
    const cleaned = extractUserRequestText(content);
    const title = firstLine(cleaned);
    return title === "" ? null : title;
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try {
        NodeFS.closeSync(fd);
      } catch {
        // Ignore close failures on read-only transcript probe.
      }
    }
  }
};

const formatToolArg = (args: unknown): string | null => {
  const record = asRecord(args);
  if (record === null) return null;
  for (const key of ["CommandLine", "Path", "Role", "query", "focus", "toolSummary"]) {
    const raw = asString(record[key]);
    if (raw !== null) return raw.replace(/^"|"$/g, "");
  }
  const firstVal = Object.values(record).find((v) => typeof v === "string" && v.trim() !== "");
  return typeof firstVal === "string" ? firstVal.replace(/^"|"$/g, "") : null;
};

const parseTranscriptLine = (line: string): ReadonlyArray<ExternalSessionMessage> => {
  const record = parseJsonObject(line);
  if (record === null) return [];
  const stepIndex = asCount(record.step_index) ?? 0;
  const type = asString(record.type) ?? "";
  const createdAt = isoTimestamp(record.created_at);

  if (type === "USER_INPUT") {
    const content = asString(record.content);
    if (content === null) return [];
    const cleaned = extractUserRequestText(content);
    if (cleaned === "") return [];
    return [
      {
        id: `ag-user:${stepIndex}`,
        role: "user",
        text: clipMessage(cleaned),
        createdAt,
      },
    ];
  }

  if (type === "SYSTEM_MESSAGE" && stepIndex === 0) {
    const content = asString(record.content);
    if (content === null) return [];
    const cleaned = extractUserRequestText(content);
    if (cleaned === "") return [];
    return [
      {
        id: `ag-brief:${stepIndex}`,
        role: "user",
        text: clipMessage(cleaned),
        createdAt,
      },
    ];
  }

  if (type === "PLANNER_RESPONSE") {
    const out: Array<ExternalSessionMessage> = [];
    const content = asString(record.content);
    if (content !== null && content.trim() !== "") {
      out.push({
        id: `ag-assistant:${stepIndex}`,
        role: "assistant",
        text: clipMessage(content.trim()),
        createdAt,
      });
    }
    const calls = Array.isArray(record.tool_calls) ? record.tool_calls : [];
    for (let idx = 0; idx < calls.length; idx += 1) {
      const call = asRecord(calls[idx]);
      const name = asString(call?.name);
      if (name === null) continue;
      const summary = toolLine(name, formatToolArg(call?.args));
      out.push({
        id: `ag-tool:${stepIndex}:${idx}`,
        role: "tool",
        text: clipMessage(summary),
        createdAt,
      });
    }
    return out;
  }

  return [];
};

export interface AntigravitySourceOptions {
  /** Skip conversation `.db` usage/model lookups (used by SessionSearch). */
  readonly skipUsageLookup?: boolean;
}

const readRootEntries = (
  spec: AntigravityRootSpec,
  titleCache: Map<string, string>,
): ReadonlyArray<{
  readonly sessionPath: string;
  readonly entry: StoredAntigravityEntry;
}> | null => {
  let database: NodeSqlite.DatabaseSync | undefined;
  try {
    database = new NodeSqlite.DatabaseSync(spec.database, { readOnly: true });
    // Antigravity owns the writer; never wait on it.
    database.exec("PRAGMA busy_timeout = 100");
    const rows = database
      .prepare(
        `SELECT c.conversation_id, c.title, c.preview, c.last_modified_time,
                c.last_user_input_time, c.workspace_uris, c.status, c.step_count,
                c.nesting_depth, c.parent_conversation_id, p.title AS parent_title
           FROM conversation_summaries c
           LEFT JOIN conversation_summaries p ON p.conversation_id = c.parent_conversation_id
          ORDER BY MAX(COALESCE(c.last_modified_time, ''), COALESCE(c.last_user_input_time, '')) DESC
          LIMIT ${MAX_ROWS}`,
      )
      .all();
    const out: Array<{ readonly sessionPath: string; readonly entry: StoredAntigravityEntry }> = [];
    for (const row of rows) {
      const id = asString(row.conversation_id);
      if (id === null) continue;
      const status = asString(row.status) ?? "";
      const stepCount = asCount(row.step_count);
      const nestingDepth = asCount(row.nesting_depth) ?? 0;
      const origin = nestingDepth > 0 ? `${spec.origin} · Subagent` : spec.origin;
      const candidateTx = NodePath.join(
        spec.brainDir,
        id,
        ".system_generated",
        "logs",
        TRANSCRIPT_FILE,
      );
      const hasTranscript = NodeFS.existsSync(candidateTx);
      const transcriptPath = hasTranscript ? candidateTx : null;
      const rawTitle = asString(row.title) ?? asString(row.preview);
      // Hide empty 0-step abandoned draft tabs with no title and no transcript.
      if ((stepCount ?? 0) === 0 && rawTitle === null && transcriptPath === null) continue;
      let updatedAtMs = Math.max(
        timestampMs(row.last_modified_time, 0),
        timestampMs(row.last_user_input_time, 0),
      );
      if (updatedAtMs <= 0 && transcriptPath !== null) {
        try {
          updatedAtMs = NodeFS.statSync(transcriptPath).mtimeMs;
        } catch {
          updatedAtMs = 0;
        }
      }
      let resolvedTitle = rawTitle === null ? "" : firstLine(rawTitle);
      if (resolvedTitle === "" && transcriptPath !== null) {
        const cached = titleCache.get(id);
        if (cached !== undefined) {
          resolvedTitle = cached;
        } else {
          const derived = readFirstPromptTitle(transcriptPath);
          if (derived !== null) {
            if (titleCache.size > 2_000) titleCache.clear();
            titleCache.set(id, derived);
            resolvedTitle = derived;
          }
        }
      }
      if (resolvedTitle === "") {
        const parentTitle = asString(row.parent_title);
        resolvedTitle =
          parentTitle !== null && nestingDepth > 0
            ? `Subagent · ${firstLine(parentTitle)}`
            : "Untitled conversation";
      }
      const parentId = nestingDepth > 0 ? asString(row.parent_conversation_id) : null;
      const info: ExternalSessionInfo = {
        id,
        title: resolvedTitle,
        cwd: firstWorkspace(row.workspace_uris),
        model: null,
        origin,
        updatedAtMs,
        busy: status.includes("RUNNING"),
        ...(parentId !== null ? { parentId } : {}),
        details: sessionDetails(id, { stepCount }),
      };
      const sessionPath = transcriptPath ?? `${spec.database}#${id}`;
      out.push({ sessionPath, entry: { info, transcriptPath } });
    }
    return out;
  } catch {
    return null;
  } finally {
    database?.close();
  }
};

export const makeAntigravitySource = (
  options: AntigravitySourceOptions = {},
): ExternalSessionSource => {
  const geminiHome = NodePath.join(NodeOS.homedir(), ".gemini");
  const builtInRoots: ReadonlyArray<readonly [string, string]> = [
    [NodePath.join(geminiHome, "antigravity"), "App"],
    [NodePath.join(geminiHome, "antigravity-ide"), "IDE"],
    [NodePath.join(geminiHome, "antigravity-cli"), "CLI"],
    [NodePath.join(geminiHome, "antigravity-backup"), "Backup"],
  ];
  const customHomes = resolveHomeDirs([process.env.ANTIGRAVITY_HOME], builtInRoots[0]![0]);
  const rootByPath = new Map<string, AntigravityRootSpec>();
  for (const [root, origin] of builtInRoots) {
    rootByPath.set(root, {
      root,
      database: NodePath.join(root, DATABASE),
      brainDir: NodePath.join(root, "brain"),
      conversationsDir: NodePath.join(root, "conversations"),
      origin,
    });
  }
  for (const custom of customHomes) {
    if (!rootByPath.has(custom)) {
      rootByPath.set(custom, {
        root: custom,
        database: NodePath.join(custom, DATABASE),
        brainDir: NodePath.join(custom, "brain"),
        conversationsDir: NodePath.join(custom, "conversations"),
        origin: "App",
      });
    }
  }
  const specs = [...rootByPath.values()];
  const usage = makeAntigravityUsage(specs.map((spec) => spec.conversationsDir));
  const entriesByPath = new Map<string, StoredAntigravityEntry>();
  const rootStates = new Map<string, CachedRootState>();
  const titleCache = new Map<string, string>();

  const reloadRoot = (
    spec: AntigravityRootSpec,
    mode: "all" | "changed",
  ): ReadonlyArray<string> => {
    const dbFingerprint = statDatabaseFingerprint(spec.database);
    const previous = rootStates.get(spec.root);
    if (dbFingerprint === null) {
      if (previous !== undefined && previous.paths.length > 0) {
        for (const [oldPath, oldRecord] of previous.entries) {
          if (entriesByPath.get(oldPath) === oldRecord.entry) entriesByPath.delete(oldPath);
        }
        rootStates.set(spec.root, { fingerprint: null, paths: [], entries: new Map() });
        return mode === "changed" ? previous.paths : [];
      }
      if (previous === undefined) {
        rootStates.set(spec.root, { fingerprint: null, paths: [], entries: new Map() });
      }
      return [];
    }
    if (previous !== undefined && previous.fingerprint === dbFingerprint) {
      return mode === "all" ? previous.paths : [];
    }
    const items = readRootEntries(spec, titleCache);
    if (items === null) {
      return mode === "all" ? (previous?.paths ?? []) : [];
    }
    const nextEntries = new Map<
      string,
      { readonly fingerprint: string; readonly entry: StoredAntigravityEntry }
    >();
    const paths: Array<string> = [];
    const addedOrUpdated: Array<string> = [];
    for (const { sessionPath, entry } of items) {
      const fp = entryFingerprint(entry);
      nextEntries.set(sessionPath, { fingerprint: fp, entry });
      entriesByPath.set(sessionPath, entry);
      paths.push(sessionPath);
      if (previous?.entries.get(sessionPath)?.fingerprint !== fp) {
        addedOrUpdated.push(sessionPath);
      }
    }
    const removed: Array<string> = [];
    if (previous !== undefined) {
      for (const [oldPath, oldRecord] of previous.entries) {
        if (!nextEntries.has(oldPath)) {
          if (entriesByPath.get(oldPath) === oldRecord.entry) entriesByPath.delete(oldPath);
          removed.push(oldPath);
        }
      }
    }
    rootStates.set(spec.root, { fingerprint: dbFingerprint, paths, entries: nextEntries });
    // Removed paths run before added/updated so path transitions (db#id -> transcript) keep the new entry.
    return mode === "all" ? paths : [...removed, ...addedOrUpdated];
  };

  return {
    driver: ProviderDriverKind.make("antigravity"),
    roots: specs.map((spec) => ({ path: spec.root, recursive: false })),
    writesHeldOpen: true,
    sessionPathsFor: (changed) =>
      Effect.sync(() => {
        const spec = rootByPath.get(NodePath.dirname(changed));
        const basename = NodePath.basename(changed);
        // SQLite readers can update the shared WAL index and trigger their own reloads.
        if (spec !== undefined && basename !== `${DATABASE}-shm` && basename.startsWith(DATABASE)) {
          return reloadRoot(spec, "changed");
        }
        if (basename === TRANSCRIPT_FILE && entriesByPath.has(changed)) {
          return [changed];
        }
        return [];
      }),
    discover: () => Effect.sync(() => specs.flatMap((spec) => reloadRoot(spec, "all"))),
    // Hot per-session loop: keep outer batch span only to avoid flooding server.trace.ndjson.
    summarize: Effect.fnUntraced(function* (sessionPath: string) {
      const entry = entriesByPath.get(sessionPath);
      if (entry === undefined) return [];
      const { info } = entry;
      if (options.skipUsageLookup === true) return [info];
      // The summary database names no model; the conversation's own does.
      if (!info.busy && !usage.attempted(info.id)) yield* usage.refresh;
      const model = usage.model(info.id);
      return [model === null ? info : { ...info, model }];
    }),
    transcriptPath: (sessionPath) => entriesByPath.get(sessionPath)?.transcriptPath ?? null,
    readInsights: usage.readInsights,
    createParser: () => ({ push: parseTranscriptLine }),
  };
};
