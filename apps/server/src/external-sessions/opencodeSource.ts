/**
 * Read-only session discovery and transcript mirror for OpenCode SQLite and
 * legacy `storage/` JSON stores. Never writes to OpenCode's own files.
 * @module external-sessions/opencodeSource
 */
// oxlint-disable-next-line effecttsgo/node-builtin-import -- synchronous SHA-256 key hashing and temp-file UUIDs outside Effect.
import * as NodeCrypto from "node:crypto";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- async transcript mirror helper needs utimes outside Effect.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- synchronous path joins inside ExternalSessionSource factory.
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import type { ExternalSessionMessage } from "@t3tools/contracts/forkExports";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import { label, sessionRecord, wholeCount } from "./codexInsights.ts";
import {
  asCount,
  asRecord,
  asString,
  clipMessage,
  contentText,
  type ExternalSessionInfo,
  type ExternalSessionSource,
  firstLine,
  isoTimestamp,
  listDirectory,
  parseJsonObject,
  readText,
  resolveHomeDirs,
  sessionDetails,
  statSizeMtime,
  timestampMs,
  toolLine,
} from "./ExternalSessionSource.ts";

const OPENCODE_DRIVER = ProviderDriverKind.make("opencode");
const OPENCODE_DB_NAME_PATTERN = /^opencode(?:-[a-zA-Z0-9_-]+)?\.db$/;
// Ignore SQLite -shm (shared WAL index) touched by read-only readers to prevent reload loops.
const OPENCODE_DB_WATCH_PATTERN = /^opencode(?:-[a-zA-Z0-9_-]+)?\.db(?:-wal)?$/;
const MIRROR_DIR_NAME = "opencode-transcripts";
const MAX_SESSIONS_PER_DB = 250;
const MAX_LEGACY_SESSIONS = 250;
const MAX_TRANSCRIPT_CACHE_ENTRIES = 32;

export interface OpenCodeSourceOptions {
  /**
   * Optional T3 state directory for read-only JSONL transcript mirrors so
   * OpenCode sessions stored in SQLite or multi-file JSON storage can be viewed
   * and full-text searched without mutating OpenCode's own files. When omitted,
   * sessions still list and match on title with zero disk writes.
   */
  readonly stateDir?: string;
}

interface OpenCodeSessionMeta {
  readonly id: string;
  readonly info: ExternalSessionInfo;
  readonly transcriptSignature: string;
  readonly startedAtMs: number | null;
  readonly lastActiveAtMs: number;
  readonly version: string | null;
  readonly messageCount: number | null;
  readonly inputTokens: number | null;
  readonly outputTokens: number | null;
  readonly cacheReadTokens: number | null;
  readonly cacheWriteTokens: number | null;
  readonly reasoningTokens: number | null;
  readonly costUsd: number | null;
}

interface ParsedOpenCodeSession {
  readonly meta: OpenCodeSessionMeta;
  readonly messages: ReadonlyArray<ExternalSessionMessage>;
}

interface IndexedOpenCodeSession {
  readonly path: string;
  readonly fingerprint: string;
  readonly meta: OpenCodeSessionMeta;
}

const transcriptSignatureOf = (messages: ReadonlyArray<ExternalSessionMessage>): string => {
  const last = messages[messages.length - 1];
  return `${messages.length}:${last?.id ?? ""}:${last?.text.length ?? 0}`;
};

const sessionFingerprint = (meta: OpenCodeSessionMeta): string => {
  const { info } = meta;
  return [
    info.id,
    info.title,
    info.cwd ?? "",
    info.model ?? "",
    String(info.updatedAtMs),
    info.busy ? "1" : "0",
    info.parentId ?? "",
    meta.transcriptSignature,
    String(meta.messageCount ?? ""),
    String(meta.costUsd ?? ""),
    String(meta.inputTokens ?? ""),
    String(meta.outputTokens ?? ""),
  ].join("\u0000");
};

const hashKey = (value: string): string =>
  NodeCrypto.createHash("sha256").update(value).digest("hex").slice(0, 12);

const safeFileId = (sessionId: string): string =>
  sessionId.replaceAll("/", "_").replaceAll("\\", "_").replaceAll("..", "_");

const resolveOpenCodeDataDirs = (): ReadonlyArray<string> => {
  const envDirs = (process.env.OPENCODE_DATA_DIR ?? "")
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
  const xdgDataHome = process.env.XDG_DATA_HOME?.trim();
  const xdgDir =
    xdgDataHome && NodePath.isAbsolute(xdgDataHome)
      ? NodePath.join(xdgDataHome, "opencode")
      : undefined;
  const defaultDir = NodePath.join(NodeOS.homedir(), ".local", "share", "opencode");
  return resolveHomeDirs([...envDirs, xdgDir], defaultDir);
};

const formatModel = (providerId: string | null, modelId: string | null): string | null => {
  if (modelId === null) return null;
  if (providerId === null || modelId.includes("/")) return modelId;
  return `${providerId}/${modelId}`;
};

const parseModelField = (value: unknown): string | null => {
  const raw = asString(value)?.trim() ?? null;
  if (raw === null) return null;
  if (raw.startsWith("{")) {
    const parsed = parseJsonObject(raw);
    if (parsed !== null) {
      return formatModel(
        asString(parsed.providerID) ?? asString(parsed.providerId),
        asString(parsed.id) ?? asString(parsed.modelID) ?? asString(parsed.modelId),
      );
    }
  }
  return raw;
};

const toolDetail = (input: unknown): string | null => {
  const record = asRecord(input);
  if (record === null) return asString(input);
  return (
    asString(record.description) ??
    asString(record.command) ??
    asString(record.cmd) ??
    asString(record.filePath) ??
    asString(record.file_path) ??
    asString(record.path) ??
    asString(record.pattern) ??
    asString(record.url) ??
    asString(record.query)
  );
};

const extractContentMessages = (
  id: string,
  role: "user" | "assistant",
  data: Record<string, unknown>,
  createdAt: string,
): ReadonlyArray<ExternalSessionMessage> => {
  const out: Array<ExternalSessionMessage> = [];
  if (role === "user") {
    const text = (asString(data.text) ?? contentText(data.content, ["text", "input_text"])).trim();
    if (text !== "") out.push({ id, role: "user", text: clipMessage(text), createdAt });
    return out;
  }
  const directText = asString(data.text)?.trim();
  if (directText) {
    out.push({ id, role: "assistant", text: clipMessage(directText), createdAt });
  }
  const content = data.content;
  if (typeof content === "string") {
    const trimmed = content.trim();
    if (trimmed !== "" && trimmed !== directText) {
      out.push({ id: `${id}:text`, role: "assistant", text: clipMessage(trimmed), createdAt });
    }
    return out;
  }
  if (!Array.isArray(content)) return out;
  content.forEach((block, index) => {
    const record = asRecord(block);
    if (record === null) return;
    const type = asString(record.type);
    if (type === "text" || type === "output_text") {
      const text = asString(record.text)?.trim();
      if (text) {
        out.push({
          id: `${id}:${index}`,
          role: "assistant",
          text: clipMessage(text),
          createdAt,
        });
      }
    } else if (type === "tool-call" || type === "tool_use" || type === "tool") {
      const name =
        asString(record.toolName) ?? asString(record.name) ?? asString(record.tool) ?? "tool";
      const state = asRecord(record.state);
      const detail = toolDetail(record.input ?? record.args ?? state?.input ?? state?.title);
      out.push({
        id: `${id}:${index}`,
        role: "tool",
        text: toolLine(name, detail),
        createdAt,
      });
    }
  });
  return out;
};

const extractPartMessage = (
  partId: string,
  role: "user" | "assistant",
  data: Record<string, unknown>,
  createdAt: string,
): ExternalSessionMessage | null => {
  const type = asString(data.type);
  if (type === "text") {
    const text = asString(data.text)?.trim();
    return text ? { id: partId, role, text: clipMessage(text), createdAt } : null;
  }
  if (type === "tool" || type === "tool-invocation" || type === "tool-call") {
    const name = asString(data.tool) ?? asString(data.toolName) ?? asString(data.name) ?? "tool";
    const state = asRecord(data.state);
    const detail = toolDetail(state?.input ?? data.input ?? data.args ?? state?.title);
    return { id: partId, role: "tool", text: toolLine(name, detail), createdAt };
  }
  return null;
};

const columnSet = (database: NodeSqlite.DatabaseSync, table: string): ReadonlySet<string> => {
  const rows = database.prepare(`PRAGMA table_info(${table})`).all();
  const names = new Set<string>();
  for (const row of rows) {
    const name = asString(row.name);
    if (name !== null) names.add(name);
  }
  return names;
};

const selectCol = (columns: ReadonlySet<string>, name: string): string =>
  columns.has(name) ? name : `NULL AS ${name}`;

const readSqliteSessionsV2 = (
  database: NodeSqlite.DatabaseSync,
  tables: ReadonlySet<string>,
): ReadonlyArray<ParsedOpenCodeSession> => {
  const columns = columnSet(database, "session_v2");
  if (!columns.has("id")) return [];
  const orderCol = columns.has("time_updated")
    ? "time_updated"
    : columns.has("time_created")
      ? "time_created"
      : "rowid";
  const rows = database
    .prepare(
      `SELECT ${selectCol(columns, "id")},
              ${selectCol(columns, "parent_id")},
              ${selectCol(columns, "slug")},
              ${selectCol(columns, "directory")},
              ${selectCol(columns, "title")},
              ${selectCol(columns, "model")},
              ${selectCol(columns, "version")},
              ${selectCol(columns, "time_created")},
              ${selectCol(columns, "time_updated")},
              ${selectCol(columns, "time_busy")},
              ${selectCol(columns, "cost")},
              ${selectCol(columns, "tokens_input")},
              ${selectCol(columns, "tokens_output")},
              ${selectCol(columns, "tokens_reasoning")},
              ${selectCol(columns, "tokens_cache_read")},
              ${selectCol(columns, "tokens_cache_write")}
         FROM session_v2
        ORDER BY ${orderCol} DESC
        LIMIT ${MAX_SESSIONS_PER_DB}`,
    )
    .all();

  const hasMessages = tables.has("session_message");
  const msgCols = hasMessages ? columnSet(database, "session_message") : new Set<string>();
  const msgQuery =
    hasMessages && msgCols.has("session_id") && msgCols.has("type") && msgCols.has("data")
      ? database.prepare(
          `SELECT ${selectCol(msgCols, "id")},
                  type,
                  ${selectCol(msgCols, "time_created")},
                  data
             FROM session_message
            WHERE session_id = ? AND type IN ('user', 'assistant')
            ORDER BY ${msgCols.has("seq") ? "seq ASC, " : ""}${msgCols.has("time_created") ? "time_created ASC" : "rowid ASC"}`,
        )
      : null;

  const out: Array<ParsedOpenCodeSession> = [];
  for (const row of rows) {
    const id = asString(row.id);
    if (id === null) continue;
    const createdMs = timestampMs(row.time_created, 0);
    const updatedMs = Math.max(timestampMs(row.time_updated, 0), createdMs);
    let model = parseModelField(row.model);
    let firstPrompt: string | null = null;
    const messages: Array<ExternalSessionMessage> = [];
    let messageCount = 0;

    if (msgQuery !== null) {
      for (const msgRow of msgQuery.all(id)) {
        const type = asString(msgRow.type);
        if (type !== "user" && type !== "assistant") continue;
        const data = parseJsonObject(asString(msgRow.data) ?? "");
        if (data === null) continue;
        messageCount += 1;
        const msgId = asString(msgRow.id) ?? `${id}:${messageCount}`;
        const msgTime = asRecord(data.time);
        const createdAt = isoTimestamp(msgTime?.created ?? msgRow.time_created ?? updatedMs);
        if (type === "assistant") {
          const modelRef = asRecord(data.model);
          model =
            formatModel(
              asString(modelRef?.providerID) ?? asString(data.providerID),
              asString(modelRef?.id) ?? asString(modelRef?.modelID) ?? asString(data.modelID),
            ) ?? model;
        }
        const extracted = extractContentMessages(msgId, type, data, createdAt);
        for (const message of extracted) {
          if (firstPrompt === null && message.role === "user") firstPrompt = message.text;
          messages.push(message);
        }
      }
    }

    const title = asString(row.title) ?? firstPrompt ?? asString(row.slug) ?? "Untitled session";
    const version = asString(row.version);
    const inputTokens = asCount(row.tokens_input);
    const outputTokens = asCount(row.tokens_output);
    const reasoningTokens = asCount(row.tokens_reasoning);
    const cacheReadTokens = asCount(row.tokens_cache_read);
    const cacheWriteTokens = asCount(row.tokens_cache_write);
    const tokenParts = [
      inputTokens,
      outputTokens,
      reasoningTokens,
      cacheReadTokens,
      cacheWriteTokens,
    ].filter((value): value is number => value !== null);
    const totalTokens =
      tokenParts.length > 0 ? tokenParts.reduce((sum, value) => sum + value, 0) : null;
    const rawCost =
      typeof row.cost === "number" && Number.isFinite(row.cost) && row.cost > 0 ? row.cost : null;
    const busy =
      typeof row.time_busy === "number" && Number.isFinite(row.time_busy) && row.time_busy > 0;
    const parentId = asString(row.parent_id);
    const info: ExternalSessionInfo = {
      id,
      title: firstLine(title),
      cwd: asString(row.directory),
      model,
      origin: "CLI",
      updatedAtMs: updatedMs,
      busy,
      ...(firstPrompt === null && asString(row.title) === null && messageCount === 0
        ? { empty: true as const }
        : {}),
      ...(parentId !== null ? { parentId } : {}),
      details: sessionDetails(id, {
        version,
        createdAt: createdMs > 0 ? DateTime.formatIso(DateTime.makeUnsafe(createdMs)) : null,
        messageCount: messageCount > 0 ? messageCount : null,
        totalTokens: totalTokens !== null && totalTokens > 0 ? totalTokens : null,
      }),
    };
    out.push({
      meta: {
        id,
        info,
        transcriptSignature: transcriptSignatureOf(messages),
        startedAtMs: createdMs > 0 ? createdMs : null,
        lastActiveAtMs: updatedMs,
        version,
        messageCount: messageCount > 0 ? messageCount : null,
        inputTokens,
        outputTokens,
        cacheReadTokens,
        cacheWriteTokens,
        reasoningTokens,
        costUsd: rawCost,
      },
      messages,
    });
  }
  return out;
};

const readSqliteSessionsV1 = (
  database: NodeSqlite.DatabaseSync,
  tables: ReadonlySet<string>,
  seenIds: ReadonlySet<string>,
): ReadonlyArray<ParsedOpenCodeSession> => {
  const columns = columnSet(database, "session");
  if (!columns.has("id")) return [];
  const orderCol = columns.has("time_updated")
    ? "time_updated"
    : columns.has("time_created")
      ? "time_created"
      : "rowid";
  const rows = database
    .prepare(
      `SELECT ${selectCol(columns, "id")},
              ${selectCol(columns, "parent_id")},
              ${selectCol(columns, "slug")},
              ${selectCol(columns, "directory")},
              ${selectCol(columns, "title")},
              ${selectCol(columns, "version")},
              ${selectCol(columns, "time_created")},
              ${selectCol(columns, "time_updated")}
         FROM session
        ORDER BY ${orderCol} DESC
        LIMIT ${MAX_SESSIONS_PER_DB}`,
    )
    .all();

  const msgCols = tables.has("message") ? columnSet(database, "message") : new Set<string>();
  const msgQuery =
    msgCols.has("session_id") && msgCols.has("data")
      ? database.prepare(
          `SELECT ${selectCol(msgCols, "id")},
                  ${selectCol(msgCols, "time_created")},
                  data
             FROM message
            WHERE session_id = ?
            ORDER BY ${msgCols.has("time_created") ? "time_created ASC" : "rowid ASC"}`,
        )
      : null;

  const partCols = tables.has("part") ? columnSet(database, "part") : new Set<string>();
  const partQuery =
    partCols.has("message_id") && partCols.has("data")
      ? database.prepare(
          `SELECT ${selectCol(partCols, "id")},
                  ${selectCol(partCols, "time_created")},
                  data
             FROM part
            WHERE message_id = ?
            ORDER BY ${partCols.has("time_created") ? "time_created ASC" : "rowid ASC"}`,
        )
      : null;

  const out: Array<ParsedOpenCodeSession> = [];
  for (const row of rows) {
    const id = asString(row.id);
    if (id === null || seenIds.has(id)) continue;
    const createdMs = timestampMs(row.time_created, 0);
    let updatedMs = Math.max(timestampMs(row.time_updated, 0), createdMs);
    let model: string | null = null;
    let firstPrompt: string | null = null;
    let messageCount = 0;
    let inputTokens = 0;
    let outputTokens = 0;
    let cacheReadTokens = 0;
    let cacheWriteTokens = 0;
    let reasoningTokens = 0;
    let hasTokens = false;
    let costUsd = 0;
    let hasCost = false;
    const messages: Array<ExternalSessionMessage> = [];

    if (msgQuery !== null) {
      for (const msgRow of msgQuery.all(id)) {
        const data = parseJsonObject(asString(msgRow.data) ?? "");
        if (data === null) continue;
        const role = asString(data.role);
        if (role !== "user" && role !== "assistant") continue;
        messageCount += 1;
        const msgId = asString(msgRow.id) ?? asString(data.id) ?? `${id}:${messageCount}`;
        const msgTime = asRecord(data.time);
        const msgMs = timestampMs(msgTime?.created ?? msgRow.time_created, updatedMs);
        if (msgMs > updatedMs) updatedMs = msgMs;
        const createdAt = isoTimestamp(msgMs);

        if (role === "assistant") {
          const modelRef = asRecord(data.model);
          model =
            formatModel(
              asString(modelRef?.providerID) ?? asString(data.providerID),
              asString(modelRef?.id) ?? asString(modelRef?.modelID) ?? asString(data.modelID),
            ) ?? model;
          const usage = asRecord(data.tokens);
          if (usage !== null) {
            const cache = asRecord(usage.cache);
            inputTokens += asCount(usage.input) ?? 0;
            outputTokens += asCount(usage.output) ?? 0;
            reasoningTokens += asCount(usage.reasoning) ?? 0;
            cacheReadTokens += asCount(cache?.read) ?? 0;
            cacheWriteTokens += asCount(cache?.write) ?? 0;
            hasTokens = true;
          }
          if (typeof data.cost === "number" && Number.isFinite(data.cost) && data.cost > 0) {
            costUsd += data.cost;
            hasCost = true;
          }
        }

        const beforeCount = messages.length;
        if (partQuery !== null) {
          for (const partRow of partQuery.all(msgId)) {
            const partData = parseJsonObject(asString(partRow.data) ?? "");
            if (partData === null) continue;
            const partId = asString(partRow.id) ?? `${msgId}:p${messages.length}`;
            const partCreated = isoTimestamp(partRow.time_created ?? msgMs);
            const extracted = extractPartMessage(partId, role, partData, partCreated);
            if (extracted !== null) {
              if (firstPrompt === null && extracted.role === "user") firstPrompt = extracted.text;
              messages.push(extracted);
            }
          }
        }
        if (messages.length === beforeCount) {
          for (const extracted of extractContentMessages(msgId, role, data, createdAt)) {
            if (firstPrompt === null && extracted.role === "user") firstPrompt = extracted.text;
            messages.push(extracted);
          }
        }
      }
    }

    const title = asString(row.title) ?? firstPrompt ?? asString(row.slug) ?? "Untitled session";
    const version = asString(row.version);
    const totalTokens = hasTokens
      ? inputTokens + outputTokens + reasoningTokens + cacheReadTokens + cacheWriteTokens
      : null;
    const parentId = asString(row.parent_id);
    const info: ExternalSessionInfo = {
      id,
      title: firstLine(title),
      cwd: asString(row.directory),
      model,
      origin: "CLI",
      updatedAtMs: updatedMs,
      busy: false,
      ...(firstPrompt === null && asString(row.title) === null && messageCount === 0
        ? { empty: true as const }
        : {}),
      ...(parentId !== null ? { parentId } : {}),
      details: sessionDetails(id, {
        version,
        createdAt: createdMs > 0 ? DateTime.formatIso(DateTime.makeUnsafe(createdMs)) : null,
        messageCount: messageCount > 0 ? messageCount : null,
        totalTokens: totalTokens !== null && totalTokens > 0 ? totalTokens : null,
      }),
    };
    out.push({
      meta: {
        id,
        info,
        transcriptSignature: transcriptSignatureOf(messages),
        startedAtMs: createdMs > 0 ? createdMs : null,
        lastActiveAtMs: updatedMs,
        version,
        messageCount: messageCount > 0 ? messageCount : null,
        inputTokens: hasTokens ? inputTokens : null,
        outputTokens: hasTokens ? outputTokens : null,
        cacheReadTokens: hasTokens ? cacheReadTokens : null,
        cacheWriteTokens: hasTokens ? cacheWriteTokens : null,
        reasoningTokens: hasTokens ? reasoningTokens : null,
        costUsd: hasCost ? costUsd : null,
      },
      messages,
    });
  }
  return out;
};

const readSqliteDatabase = (dbPath: string): ReadonlyArray<ParsedOpenCodeSession> => {
  let database: NodeSqlite.DatabaseSync | undefined;
  try {
    database = new NodeSqlite.DatabaseSync(dbPath, { readOnly: true });
    database.exec("PRAGMA busy_timeout = 100");
    const schemaRows = database
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
      .all();
    const tables = new Set<string>();
    for (const row of schemaRows) {
      const name = asString(row.name);
      if (name !== null) tables.add(name);
    }
    const results: Array<ParsedOpenCodeSession> = [];
    const seenIds = new Set<string>();
    if (tables.has("session_v2")) {
      for (const session of readSqliteSessionsV2(database, tables)) {
        seenIds.add(session.meta.id);
        results.push(session);
      }
    }
    if (tables.has("session")) {
      for (const session of readSqliteSessionsV1(database, tables, seenIds)) {
        seenIds.add(session.meta.id);
        results.push(session);
      }
    }
    return results;
  } catch {
    return [];
  } finally {
    database?.close();
  }
};

const readLegacyStorageSessions = Effect.fn("OpenCodeSource.readLegacyStorageSessions")(function* (
  dataDir: string,
  seenIds: ReadonlySet<string>,
) {
  const sessionRoot = NodePath.join(dataDir, "storage", "session");
  const messageRoot = NodePath.join(dataDir, "storage", "message");
  const partRoot = NodePath.join(dataDir, "storage", "part");
  const topEntries = yield* listDirectory(sessionRoot);
  if (topEntries.length === 0) return [] as ReadonlyArray<ParsedOpenCodeSession>;

  const sessionFiles: Array<string> = [];
  for (const entry of topEntries) {
    const fullPath = NodePath.join(sessionRoot, entry);
    if (entry.endsWith(".json")) {
      sessionFiles.push(fullPath);
    } else {
      for (const child of yield* listDirectory(fullPath)) {
        if (child.endsWith(".json")) sessionFiles.push(NodePath.join(fullPath, child));
      }
    }
  }

  const out: Array<ParsedOpenCodeSession> = [];
  for (const filePath of sessionFiles.slice(0, MAX_LEGACY_SESSIONS)) {
    const record = parseJsonObject((yield* readText(filePath)) ?? "");
    if (record === null) continue;
    const time = asRecord(record.time);
    const id = asString(record.id) ?? NodePath.basename(filePath, ".json");
    if (id === "" || seenIds.has(id)) continue;

    const stat = yield* statSizeMtime(filePath);
    const createdMs = timestampMs(time?.created, stat?.mtimeMs ?? 0);
    let updatedMs = Math.max(timestampMs(time?.updated, 0), createdMs, stat?.mtimeMs ?? 0);
    let model: string | null = null;
    let firstPrompt: string | null = null;
    const messages: Array<ExternalSessionMessage> = [];
    let messageCount = 0;

    const msgDir = NodePath.join(messageRoot, id);
    const msgNames = [...(yield* listDirectory(msgDir))]
      .filter((name) => name.endsWith(".json"))
      .sort();
    for (const msgName of msgNames) {
      const msg = parseJsonObject((yield* readText(NodePath.join(msgDir, msgName))) ?? "");
      if (msg === null) continue;
      const role = asString(msg.role);
      if (role !== "user" && role !== "assistant") continue;
      messageCount += 1;
      const msgId = asString(msg.id) ?? msgName.slice(0, -5);
      const msgTime = asRecord(msg.time);
      const msgMs = timestampMs(msgTime?.created, updatedMs);
      if (msgMs > updatedMs) updatedMs = msgMs;
      const createdAt = isoTimestamp(msgMs);

      if (role === "assistant") {
        const modelRef = asRecord(msg.model);
        model =
          formatModel(
            asString(modelRef?.providerID) ?? asString(msg.providerID),
            asString(modelRef?.id) ?? asString(modelRef?.modelID) ?? asString(msg.modelID),
          ) ?? model;
      }

      const beforeCount = messages.length;
      const partDir = NodePath.join(partRoot, msgId);
      const partNames = [...(yield* listDirectory(partDir))]
        .filter((name) => name.endsWith(".json"))
        .sort();
      for (const partName of partNames) {
        const part = parseJsonObject((yield* readText(NodePath.join(partDir, partName))) ?? "");
        if (part === null) continue;
        const partId = asString(part.id) ?? `${msgId}:${partName.slice(0, -5)}`;
        const extracted = extractPartMessage(partId, role, part, createdAt);
        if (extracted !== null) {
          if (firstPrompt === null && extracted.role === "user") firstPrompt = extracted.text;
          messages.push(extracted);
        }
      }
      if (messages.length === beforeCount) {
        for (const extracted of extractContentMessages(msgId, role, msg, createdAt)) {
          if (firstPrompt === null && extracted.role === "user") firstPrompt = extracted.text;
          messages.push(extracted);
        }
      }
    }

    const title =
      asString(record.title) ?? firstPrompt ?? asString(record.slug) ?? "Untitled session";
    const version = asString(record.version);
    const parentId = asString(record.parentID) ?? asString(record.parent_id);
    const info: ExternalSessionInfo = {
      id,
      title: firstLine(title),
      cwd: asString(record.directory),
      model,
      origin: "CLI",
      updatedAtMs: updatedMs,
      busy: false,
      ...(firstPrompt === null && asString(record.title) === null && messageCount === 0
        ? { empty: true as const }
        : {}),
      ...(parentId !== null ? { parentId } : {}),
      details: sessionDetails(id, {
        version,
        createdAt: createdMs > 0 ? DateTime.formatIso(DateTime.makeUnsafe(createdMs)) : null,
        messageCount: messageCount > 0 ? messageCount : null,
      }),
    };
    out.push({
      meta: {
        id,
        info,
        transcriptSignature: transcriptSignatureOf(messages),
        startedAtMs: createdMs > 0 ? createdMs : null,
        lastActiveAtMs: updatedMs,
        version,
        messageCount: messageCount > 0 ? messageCount : null,
        inputTokens: null,
        outputTokens: null,
        cacheReadTokens: null,
        cacheWriteTokens: null,
        reasoningTokens: null,
        costUsd: null,
      },
      messages,
    });
  }
  return out;
});

const ensureTranscriptMirror = async (
  filePath: string,
  messages: ReadonlyArray<ExternalSessionMessage>,
  updatedAtMs: number,
): Promise<void> => {
  try {
    const info = await NodeFSP.stat(filePath);
    if (updatedAtMs <= 0 || info.mtimeMs + 1_000 >= updatedAtMs) return;
  } catch {
    // Mirror does not exist yet; create it below.
  }
  const contents =
    messages.length === 0
      ? ""
      : `${messages.map((message) => JSON.stringify(message)).join("\n")}\n`;
  const dir = NodePath.dirname(filePath);
  const temp = `${filePath}.${NodeCrypto.randomUUID()}.tmp`;
  try {
    await NodeFSP.mkdir(dir, { recursive: true });
    await NodeFSP.writeFile(temp, contents, "utf8");
    if (updatedAtMs > 0) {
      const stampSeconds = updatedAtMs / 1000;
      await NodeFSP.utimes(temp, stampSeconds, stampSeconds).catch(() => undefined);
    }
    await NodeFSP.rename(temp, filePath);
  } catch {
    await NodeFSP.rm(temp, { force: true }).catch(() => undefined);
  }
};

export const makeOpenCodeSource = (options: OpenCodeSourceOptions = {}): ExternalSessionSource => {
  const { stateDir } = options;
  const dataDirs = resolveOpenCodeDataDirs();
  const entriesByPath = new Map<string, IndexedOpenCodeSession>();
  const entriesById = new Map<string, IndexedOpenCodeSession>();
  // Metadata-only DB cache; transcripts live on disk and in the bounded LRU below.
  const dbCache = new Map<
    string,
    { readonly stamp: string; readonly sessions: ReadonlyArray<OpenCodeSessionMeta> }
  >();
  // Cached legacy JSON storage per dataDir so DB watch ticks never rescan storage/.
  const legacyCache = new Map<string, ReadonlyArray<OpenCodeSessionMeta>>();
  const transcriptCache = new Map<
    string,
    { readonly fingerprint: string; readonly messages: ReadonlyArray<ExternalSessionMessage> }
  >();

  const putCachedTranscript = (
    path: string,
    fingerprint: string,
    messages: ReadonlyArray<ExternalSessionMessage>,
  ): void => {
    if (transcriptCache.has(path)) transcriptCache.delete(path);
    transcriptCache.set(path, { fingerprint, messages });
    while (transcriptCache.size > MAX_TRANSCRIPT_CACHE_ENTRIES) {
      const oldestKey = transcriptCache.keys().next().value;
      if (oldestKey === undefined) break;
      transcriptCache.delete(oldestKey);
    }
  };

  const getCachedTranscript = (
    path: string,
    fingerprint: string,
  ): ReadonlyArray<ExternalSessionMessage> | undefined => {
    const cached = transcriptCache.get(path);
    if (cached === undefined || cached.fingerprint !== fingerprint) return undefined;
    // Refresh LRU recency on hit.
    transcriptCache.delete(path);
    transcriptCache.set(path, cached);
    return cached.messages;
  };

  const sessionPathFor = (dataDir: string, id: string): string => {
    const hash = hashKey(dataDir);
    const fileId = safeFileId(id);
    return stateDir === undefined
      ? `opencode://${hash}/${fileId}`
      : NodePath.join(stateDir, MIRROR_DIR_NAME, hash, `${fileId}.jsonl`);
  };

  const refresh = Effect.fnUntraced(function* (includeLegacy: boolean) {
    const nextByPath = new Map<string, IndexedOpenCodeSession>();
    const nextById = new Map<string, IndexedOpenCodeSession>();
    const seenIds = new Set<string>();
    const seenDbPaths = new Set<string>();
    const pendingMirrors: Array<{
      readonly path: string;
      readonly messages: ReadonlyArray<ExternalSessionMessage>;
      readonly lastActiveAtMs: number;
    }> = [];

    const registerSession = (
      dataDir: string,
      meta: OpenCodeSessionMeta,
      messages?: ReadonlyArray<ExternalSessionMessage>,
    ) => {
      if (seenIds.has(meta.id)) return;
      seenIds.add(meta.id);
      const path = sessionPathFor(dataDir, meta.id);
      const fingerprint = sessionFingerprint(meta);
      const indexed: IndexedOpenCodeSession = { path, fingerprint, meta };
      nextByPath.set(path, indexed);
      nextById.set(meta.id, indexed);
      if (entriesByPath.get(path)?.fingerprint !== fingerprint) {
        const resolvedMessages = messages ?? getCachedTranscript(path, fingerprint);
        if (stateDir !== undefined && resolvedMessages !== undefined) {
          pendingMirrors.push({
            path,
            messages: resolvedMessages,
            lastActiveAtMs: meta.lastActiveAtMs,
          });
        }
      }
    };

    for (const dataDir of dataDirs) {
      const entries = yield* listDirectory(dataDir);
      const databases = entries
        .filter((name) => OPENCODE_DB_NAME_PATTERN.test(name))
        .sort((left, right) =>
          left === "opencode.db" ? -1 : right === "opencode.db" ? 1 : left.localeCompare(right),
        );

      for (const dbName of databases) {
        const dbPath = NodePath.join(dataDir, dbName);
        const mainStat = yield* statSizeMtime(dbPath);
        if (mainStat === null) continue;
        seenDbPaths.add(dbPath);
        const walStat = yield* statSizeMtime(`${dbPath}-wal`);
        const stamp = `${mainStat.size}:${mainStat.mtimeMs}/${walStat?.size ?? 0}:${walStat?.mtimeMs ?? 0}`;
        const cached = dbCache.get(dbPath);
        if (cached !== undefined && cached.stamp === stamp) {
          for (const meta of cached.sessions) registerSession(dataDir, meta);
        } else {
          const parsed = readSqliteDatabase(dbPath);
          const metas = parsed.map((item) => item.meta);
          dbCache.set(dbPath, { stamp, sessions: metas });
          for (const item of parsed) registerSession(dataDir, item.meta, item.messages);
          // Retain only the newest transcripts in the bounded LRU (oldest inserted first).
          const recentSlice = parsed.slice(0, MAX_TRANSCRIPT_CACHE_ENTRIES);
          for (let index = recentSlice.length - 1; index >= 0; index -= 1) {
            const item = recentSlice[index]!;
            putCachedTranscript(
              sessionPathFor(dataDir, item.meta.id),
              sessionFingerprint(item.meta),
              item.messages,
            );
          }
        }
      }

      const cachedLegacy = legacyCache.get(dataDir);
      if (includeLegacy || cachedLegacy === undefined) {
        const parsedLegacy = yield* readLegacyStorageSessions(dataDir, seenIds);
        const legacyMetas = parsedLegacy.map((item) => item.meta);
        legacyCache.set(dataDir, legacyMetas);
        for (const item of parsedLegacy) registerSession(dataDir, item.meta, item.messages);
        const recentLegacy = parsedLegacy.slice(0, MAX_TRANSCRIPT_CACHE_ENTRIES);
        for (let index = recentLegacy.length - 1; index >= 0; index -= 1) {
          const item = recentLegacy[index]!;
          putCachedTranscript(
            sessionPathFor(dataDir, item.meta.id),
            sessionFingerprint(item.meta),
            item.messages,
          );
        }
      } else {
        for (const meta of cachedLegacy) registerSession(dataDir, meta);
      }
    }

    for (const dbPath of dbCache.keys()) {
      if (!seenDbPaths.has(dbPath)) dbCache.delete(dbPath);
    }

    for (const mirror of pendingMirrors) {
      yield* Effect.promise(() =>
        ensureTranscriptMirror(mirror.path, mirror.messages, mirror.lastActiveAtMs),
      );
    }

    const removed: Array<string> = [];
    const changedOrAdded: Array<string> = [];
    for (const path of entriesByPath.keys()) {
      if (!nextByPath.has(path)) {
        removed.push(path);
        transcriptCache.delete(path);
      }
    }
    for (const [path, entry] of nextByPath) {
      if (entriesByPath.get(path)?.fingerprint !== entry.fingerprint) {
        changedOrAdded.push(path);
      }
    }

    entriesByPath.clear();
    entriesById.clear();
    for (const [path, entry] of nextByPath) entriesByPath.set(path, entry);
    for (const [id, entry] of nextById) entriesById.set(id, entry);
    return [...removed, ...changedOrAdded] as ReadonlyArray<string>;
  });

  return {
    driver: OPENCODE_DRIVER,
    listsUntilArchived: true,
    roots: dataDirs.map((path) => ({ path, recursive: false })),
    sessionPathsFor: (changed) => {
      const basename = NodePath.basename(changed);
      if (basename.endsWith("-shm") || !OPENCODE_DB_WATCH_PATTERN.test(basename)) {
        return Effect.succeed([]);
      }
      return refresh(false);
    },
    discover: (sinceMs) =>
      refresh(true).pipe(
        Effect.map(() => {
          const found: Array<string> = [];
          for (const [path, entry] of entriesByPath) {
            if (entry.meta.info.updatedAtMs >= sinceMs) found.push(path);
          }
          return found;
        }),
      ),
    summarize: (sessionPath) =>
      Effect.sync(() => {
        const entry = entriesByPath.get(sessionPath);
        return entry === undefined ? [] : [entry.meta.info];
      }),
    transcriptPath: (sessionPath) =>
      stateDir !== undefined && entriesByPath.has(sessionPath) ? sessionPath : null,
    readInsights: (summary) =>
      Effect.sync(() => {
        const id = summary.details?.sessionId ?? summary.key.slice(summary.key.indexOf(":") + 1);
        const meta = entriesById.get(id)?.meta;
        if (meta === undefined) return {};
        const session = sessionRecord({
          source: label(summary.origin),
          model: label(meta.info.model),
          version: label(meta.version),
          startedAt:
            meta.startedAtMs !== null
              ? DateTime.formatIso(DateTime.makeUnsafe(meta.startedAtMs))
              : null,
          lastActiveAt:
            meta.lastActiveAtMs > 0
              ? DateTime.formatIso(DateTime.makeUnsafe(meta.lastActiveAtMs))
              : null,
          messageCount: wholeCount(meta.messageCount),
          inputTokens: wholeCount(meta.inputTokens),
          outputTokens: wholeCount(meta.outputTokens),
          cacheReadTokens: wholeCount(meta.cacheReadTokens),
          cacheWriteTokens: wholeCount(meta.cacheWriteTokens),
          reasoningTokens: wholeCount(meta.reasoningTokens),
          costUsd: meta.costUsd,
        });
        return Object.keys(session).length === 0 ? {} : { session };
      }),
    createParser: () => {
      let counter = 0;
      return {
        push: (line) => {
          const record = parseJsonObject(line);
          if (record === null) return [];
          const id = asString(record.id) ?? `opencode-${counter++}`;
          const role = asString(record.role);
          const createdAt = asString(record.createdAt);
          const text = asString(record.text);
          // Normalized JSONL mirror format.
          if (
            createdAt !== null &&
            text !== null &&
            (role === "user" || role === "assistant" || role === "tool")
          ) {
            return [{ id, role, text, createdAt }];
          }
          // Raw OpenCode message JSON line fallback.
          if (role === "user" || role === "assistant") {
            const time = asRecord(record.time);
            return extractContentMessages(id, role, record, isoTimestamp(time?.created));
          }
          const type = asString(record.type);
          const data = asRecord(record.data);
          if ((type === "user" || type === "assistant") && data !== null) {
            const time = asRecord(data.time);
            return extractContentMessages(
              id,
              type,
              data,
              isoTimestamp(time?.created ?? record.time_created),
            );
          }
          return [];
        },
      };
    },
  };
};
