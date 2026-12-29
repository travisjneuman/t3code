/**
 * Read-only session discovery and transcript parser for GitHub Copilot CLI
 * sessions (`$COPILOT_HOME/session-state/<sessionId>/events.jsonl` and
 * `~/.copilot/session-state/<sessionId>/events.jsonl`, plus legacy `sessions/`
 * stores). Never writes to Copilot's own files.
 *
 * @module external-sessions/copilotSource
 */
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import type { ExternalSessionMessage } from "@t3tools/contracts/forkExports";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import * as Effect from "effect/Effect";

import {
  asRecord,
  asString,
  branchName,
  clipMessage,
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

// Matches packages/provider-copilot/src/server/sdk.ts (`COPILOT_PROVIDER`) and
// packages/contracts/src/model.ts (`PROVIDER_DISPLAY_NAMES`) so icons and labels resolve cleanly.
const COPILOT_DRIVER = ProviderDriverKind.make("githubCopilot");
const EVENTS_FILE = "events.jsonl";
const HEAD_BYTES = 64 * 1024;
const TAIL_BYTES = 256 * 1024;

const toolDetail = (args: unknown): string | null => {
  const record = asRecord(args);
  if (record === null) return asString(args);
  return (
    asString(record.description) ??
    asString(record.command) ??
    asString(record.cmd) ??
    asString(record.path) ??
    asString(record.file_path) ??
    asString(record.filePath) ??
    asString(record.pattern) ??
    asString(record.query) ??
    asString(record.url)
  );
};

const originFor = (producer: string | null): string => {
  if (producer === null) return "CLI";
  const lower = producer.toLowerCase();
  if (lower.includes("vscode") || lower.includes("vs-code")) return "VS Code";
  if (lower.includes("jetbrains")) return "JetBrains";
  return "CLI";
};

const transcriptFor = (sessionPath: string): string =>
  sessionPath.endsWith(".jsonl") ? sessionPath : NodePath.join(sessionPath, EVENTS_FILE);

export const makeCopilotSource = (): ExternalSessionSource => {
  const homes = resolveHomeDirs(
    [process.env.COPILOT_HOME],
    NodePath.join(NodeOS.homedir(), ".copilot"),
  );
  const sessionStateRoots = homes.map((home) => NodePath.join(home, "session-state"));
  const legacySessionsRoots = homes.map((home) => NodePath.join(home, "sessions"));
  const dirRoots = new Set([...sessionStateRoots, ...legacySessionsRoots]);
  const flatFileRoots = new Set(legacySessionsRoots);

  return {
    driver: COPILOT_DRIVER,
    // Primary `session-state/` roots first, then legacy `sessions/`.
    roots: [
      ...sessionStateRoots.map((path) => ({ path, recursive: true })),
      ...legacySessionsRoots.map((path) => ({ path, recursive: true })),
    ],
    sessionPathsFor: (changed) => {
      const base = NodePath.basename(changed);
      const parent = NodePath.dirname(changed);
      if (base === EVENTS_FILE && dirRoots.has(NodePath.dirname(parent))) {
        return Effect.succeed([parent]);
      }
      if (base.endsWith(".jsonl") && flatFileRoots.has(parent)) {
        return Effect.succeed([changed]);
      }
      return Effect.succeed([]);
    },
    discover: (sinceMs) =>
      Effect.gen(function* () {
        const found: Array<string> = [];
        const seenIds = new Set<string>();

        for (const root of sessionStateRoots) {
          for (const entry of yield* listDirectory(root)) {
            const id = entry.toLowerCase();
            if (seenIds.has(id)) continue;
            const sessionDir = NodePath.join(root, entry);
            const mtime = yield* statMtimeMs(NodePath.join(sessionDir, EVENTS_FILE));
            if (mtime !== null && mtime >= sinceMs) {
              seenIds.add(id);
              found.push(sessionDir);
            }
          }
        }

        for (const root of legacySessionsRoots) {
          for (const entry of yield* listDirectory(root)) {
            if (entry.endsWith(".jsonl")) {
              const id = entry.slice(0, -".jsonl".length).toLowerCase();
              if (seenIds.has(id)) continue;
              const filePath = NodePath.join(root, entry);
              const mtime = yield* statMtimeMs(filePath);
              if (mtime !== null && mtime >= sinceMs) {
                seenIds.add(id);
                found.push(filePath);
              }
              continue;
            }
            const id = entry.toLowerCase();
            if (seenIds.has(id)) continue;
            const sessionDir = NodePath.join(root, entry);
            const mtime = yield* statMtimeMs(NodePath.join(sessionDir, EVENTS_FILE));
            if (mtime !== null && mtime >= sinceMs) {
              seenIds.add(id);
              found.push(sessionDir);
            }
          }
        }

        return found;
      }),
    summarize: (sessionPath) =>
      Effect.gen(function* () {
        const filePath = transcriptFor(sessionPath);
        const head = yield* readLines(filePath, { maxBytes: HEAD_BYTES });
        if (head === null) return [];
        const tail =
          head.size > HEAD_BYTES
            ? yield* readLines(filePath, { fromEnd: true, maxBytes: TAIL_BYTES })
            : head;

        const fallbackId = sessionPath.endsWith(".jsonl")
          ? NodePath.basename(sessionPath, ".jsonl")
          : NodePath.basename(sessionPath);
        let id = fallbackId;
        let cwd: string | null = null;
        let gitBranch: string | null = null;
        let model: string | null = null;
        let version: string | null = null;
        let effort: string | null = null;
        let producer: string | null = null;
        let createdAt: string | null = null;
        let customTitle: string | null = null;
        let firstPrompt: string | null = null;
        let busy = false;

        const processLine = (line: string, captureStart: boolean) => {
          const record = parseJsonObject(line);
          if (record === null) return;
          const type = asString(record.type);
          const data = asRecord(record.data);
          if (type === null || data === null) return;

          if (type === "session.start") {
            id = asString(data.sessionId) ?? id;
            const context = asRecord(data.context);
            cwd = asString(context?.cwd) ?? cwd;
            gitBranch = branchName(context?.branch) ?? gitBranch;
            model = asString(data.selectedModel) ?? model;
            version = asString(data.copilotVersion) ?? version;
            effort = asString(data.reasoningEffort) ?? effort;
            producer = asString(data.producer) ?? producer;
            createdAt ??= asString(data.startTime) ?? asString(record.timestamp);
          } else if (type === "session.title_changed") {
            customTitle = asString(data.title) ?? customTitle;
          } else if (type === "session.model_change") {
            model = asString(data.newModel) ?? model;
            effort = asString(data.reasoningEffort) ?? effort;
          } else if (type === "user.message") {
            if (
              captureStart &&
              firstPrompt === null &&
              data.isAutopilotContinuation !== true &&
              asString(record.agentId) === null
            ) {
              const text = asString(data.content)?.trim();
              if (text) firstPrompt = text;
            }
          } else if (type === "assistant.message") {
            model = asString(data.model) ?? model;
          } else if (type === "assistant.turn_start") {
            busy = true;
          } else if (
            type === "assistant.turn_end" ||
            type === "assistant.idle" ||
            type === "session.idle" ||
            type === "session.task_complete" ||
            type === "session.error"
          ) {
            busy = false;
          }
        };

        for (const line of head.lines) processLine(line, true);
        if (tail !== null && tail !== head) {
          for (const line of tail.lines) processLine(line, false);
        }

        const updatedAtMs = Math.max(head.mtimeMs, tail?.mtimeMs ?? 0);
        return [
          {
            id,
            title: firstLine(customTitle ?? firstPrompt ?? "Untitled session"),
            cwd,
            model,
            origin: originFor(producer),
            updatedAtMs,
            busy,
            ...(customTitle === null && firstPrompt === null && head.size <= HEAD_BYTES
              ? { empty: true as const }
              : {}),
            details: sessionDetails(id, {
              effort,
              gitBranches: gitBranch === null ? null : [gitBranch],
              version,
              createdAt,
            }),
          },
        ];
      }),
    transcriptPath: transcriptFor,
    createParser: () => {
      let counter = 0;
      return {
        push: (line) => {
          const record = parseJsonObject(line);
          if (record === null || record.ephemeral === true || asString(record.agentId) !== null) {
            return [];
          }
          const type = asString(record.type);
          const data = asRecord(record.data);
          if (type === null || data === null) return [];
          const createdAt = isoTimestamp(record.timestamp);
          const eventId = asString(record.id) ?? `copilot-${counter++}`;

          if (type === "user.message") {
            const text = asString(data.content)?.trim();
            if (!text) return [];
            const message: ExternalSessionMessage = {
              id: asString(data.messageId) ?? eventId,
              role: "user",
              text: clipMessage(text),
              createdAt,
            };
            return [message];
          }

          if (type === "assistant.message") {
            const text = asString(data.content)?.trim();
            if (!text) return [];
            const message: ExternalSessionMessage = {
              id: asString(data.messageId) ?? eventId,
              role: "assistant",
              text: clipMessage(text),
              createdAt,
            };
            return [message];
          }

          if (type === "tool.execution_start") {
            const name = asString(data.toolTitle) ?? asString(data.toolName) ?? "tool";
            const shellInfo = asRecord(data.shellToolInfo);
            const detail = asString(shellInfo?.displayCommand) ?? toolDetail(data.arguments);
            const message: ExternalSessionMessage = {
              id: asString(data.toolCallId) ?? eventId,
              role: "tool",
              text: toolLine(name, detail),
              createdAt,
            };
            return [message];
          }

          return [];
        },
      };
    },
  };
};
