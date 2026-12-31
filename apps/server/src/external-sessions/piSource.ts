/**
 * Pi coding agent sessions: `~/.pi/agent/sessions/<dashed cwd>/<time>_<id>.jsonl`.
 *
 * @module external-sessions/piSource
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
  clipMessage,
  contentText,
  type ExternalSessionSource,
  firstLine,
  isoTimestamp,
  listDirectory,
  parseJsonObject,
  readLines,
  resolveHomeDirs,
  sessionDetails,
  statMtimeMs,
  toolLine,
} from "./ExternalSessionSource.ts";
import { makePiInsights, piContextWindow } from "./piInsights.ts";

const SESSION_FILE = /^.+_([0-9a-f-]{36})\.jsonl$/i;
const HEAD_BYTES = 64 * 1024;
const TAIL_BYTES = 256 * 1024;

const toolDetail = (args: unknown): string | null => {
  const record = asRecord(args);
  if (record === null) return null;
  return asString(record.command) ?? asString(record.path) ?? asString(record.pattern);
};

const resolvePiSessionRoots = (): ReadonlyArray<string> => {
  const defaultAgentDir = NodePath.join(NodeOS.homedir(), ".pi", "agent");
  const agentDirs = resolveHomeDirs(
    [process.env.PI_CODING_AGENT_DIR, process.env.PI_AGENT_DIR],
    defaultAgentDir,
  );
  const candidates: Array<string | undefined> = [process.env.PI_CODING_AGENT_SESSION_DIR];
  for (const dir of agentDirs) {
    candidates.push(NodePath.join(dir, "sessions"));
    // Support custom env values pointed at a `.pi`-style parent root as well as an `agent` dir.
    if (NodePath.basename(dir) !== "agent") {
      candidates.push(NodePath.join(dir, "agent", "sessions"));
    }
  }
  return resolveHomeDirs(candidates, NodePath.join(defaultAgentDir, "sessions"));
};

export const makePiSource = (): ExternalSessionSource => {
  const sessionRoots = resolvePiSessionRoots();
  const sessionRootSet = new Set(sessionRoots);

  return {
    driver: ProviderDriverKind.make("pi"),
    sessionFiles: (path) => [path],
    roots: sessionRoots.map((path) => ({ path, recursive: true })),
    sessionPathsFor: (changed) =>
      Effect.succeed(
        SESSION_FILE.test(NodePath.basename(changed)) &&
          sessionRootSet.has(NodePath.dirname(NodePath.dirname(changed)))
          ? [changed]
          : [],
      ),
    discover: Effect.fn("PiSource.discover")(function* (sinceMs) {
      const found: Array<string> = [];
      const seenIds = new Set<string>();
      for (const sessions of sessionRoots) {
        for (const dir of yield* listDirectory(sessions)) {
          const dirPath = NodePath.join(sessions, dir);
          for (const name of yield* listDirectory(dirPath)) {
            const match = SESSION_FILE.exec(name);
            if (match === null) continue;
            const id = match[1]!.toLowerCase();
            if (seenIds.has(id)) continue;
            const path = NodePath.join(dirPath, name);
            const mtime = yield* statMtimeMs(path);
            if (mtime !== null && mtime >= sinceMs) {
              seenIds.add(id);
              found.push(path);
            }
          }
        }
      }
      return found;
    }),
    // Hot per-session loop: keep outer batch span only to avoid flooding server.trace.ndjson.
    summarize: Effect.fnUntraced(function* (path: string) {
      const head = yield* readLines(path, { maxBytes: HEAD_BYTES });
      if (head === null) return [];
      const tail =
        head.size > HEAD_BYTES
          ? yield* readLines(path, { fromEnd: true, maxBytes: TAIL_BYTES })
          : head;
      let id = SESSION_FILE.exec(NodePath.basename(path))?.[1] ?? null;
      let cwd: string | null = null;
      let name: string | null = null;
      let firstPrompt: string | null = null;
      let model: string | null = null;
      let provider: string | null = null;
      let createdAt: string | null = null;
      let thinkingLevel: string | null = null;
      let contextTokens: number | null = null;
      const lines = tail === head ? head.lines : [...head.lines, ...(tail?.lines ?? [])];
      for (const line of lines) {
        const record = parseJsonObject(line);
        if (record === null) continue;
        if (record.type === "session") {
          id = asString(record.id) ?? id;
          cwd = asString(record.cwd) ?? cwd;
          createdAt = asString(record.timestamp) ?? createdAt;
        } else if (record.type === "session_info") {
          name = asString(record.name) ?? name;
        } else if (record.type === "model_change") {
          model = asString(record.modelId) ?? model;
          provider = asString(record.provider) ?? provider;
        } else if (record.type === "thinking_level_change") {
          thinkingLevel = asString(record.thinkingLevel) ?? thinkingLevel;
        } else if (record.type === "message") {
          const message = asRecord(record.message);
          if (message?.role === "assistant") {
            model = asString(message.model) ?? model;
            provider = asString(message.provider) ?? provider;
            thinkingLevel = asString(message.thinkingLevel) ?? thinkingLevel;
            // Counted the way the Pi adapter counts context.
            contextTokens = asCount(asRecord(message.usage)?.totalTokens) ?? contextTokens;
          }
          if (firstPrompt === null && message?.role === "user") {
            firstPrompt = contentText(message.content, ["text"]).trim() || null;
          }
        }
      }
      if (id === null) return [];
      const contextWindow = yield* piContextWindow(provider, model);
      return [
        {
          id,
          title: firstLine(name ?? firstPrompt ?? "Untitled session"),
          cwd,
          model,
          origin: "CLI",
          updatedAtMs: head.mtimeMs,
          busy: false,
          details: sessionDetails(id, {
            effort: thinkingLevel,
            createdAt,
            contextTokens,
            contextWindow,
          }),
        },
      ];
    }),
    transcriptPath: (path) => path,
    readInsights: makePiInsights(),
    createParser: () => ({
      push: (line) => {
        const record = parseJsonObject(line);
        const message = asRecord(record?.message);
        const id = asString(record?.id);
        if (record?.type !== "message" || message === null || id === null) return [];
        const createdAt = isoTimestamp(record.timestamp);
        if (message.role === "user") {
          const text = contentText(message.content, ["text"]).trim();
          return text === "" ? [] : [{ id, role: "user", text: clipMessage(text), createdAt }];
        }
        if (message.role !== "assistant" || !Array.isArray(message.content)) return [];
        const out: Array<ExternalSessionMessage> = [];
        message.content.forEach((block, index) => {
          const value = asRecord(block);
          if (value?.type === "text") {
            const text = asString(value.text)?.trim();
            if (text)
              out.push({
                id: `${id}:${index}`,
                role: "assistant",
                text: clipMessage(text),
                createdAt,
              });
          } else if (value?.type === "toolCall") {
            out.push({
              id: `${id}:${index}`,
              role: "tool",
              text: toolLine(asString(value.name) ?? "tool", toolDetail(value.arguments)),
              createdAt,
            });
          }
        });
        return out;
      },
    }),
  };
};
