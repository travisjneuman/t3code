/**
 * Antigravity conversations across App, IDE, CLI, Backup, and custom homes
 * (`~/.gemini/antigravity.../conversation_summaries.db`), including subagents.
 *
 * @module external-sessions/antigravitySource
 */
import * as NodeOS from "node:os";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- pure synchronous path joins inside ExternalSessionSource factory.
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import * as NodeURL from "node:url";

import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import * as Effect from "effect/Effect";

import {
  asCount,
  asString,
  type ExternalSessionInfo,
  type ExternalSessionSource,
  firstLine,
  resolveHomeDirs,
  sessionDetails,
  timestampMs,
} from "./ExternalSessionSource.ts";
import { makeAntigravityUsage } from "./antigravityInsights.ts";

const DATABASE = "conversation_summaries.db";
const MAX_ROWS = 250;

interface AntigravityRootSpec {
  readonly root: string;
  readonly database: string;
  readonly conversationsDir: string;
  readonly origin: string;
}

const firstWorkspace = (value: unknown): string | null => {
  try {
    const uris: unknown = JSON.parse(typeof value === "string" ? value : "[]");
    const uri = Array.isArray(uris) ? asString(uris[0]) : null;
    return uri === null ? null : uri.startsWith("file:") ? NodeURL.fileURLToPath(uri) : uri;
  } catch {
    return null;
  }
};

const readSummaries = (path: string, baseOrigin: string): ReadonlyArray<ExternalSessionInfo> => {
  let database: NodeSqlite.DatabaseSync | undefined;
  try {
    database = new NodeSqlite.DatabaseSync(path, { readOnly: true });
    // Antigravity owns the writer; never wait on it.
    database.exec("PRAGMA busy_timeout = 100");
    const rows = database
      .prepare(
        `SELECT conversation_id, title, preview, last_modified_time, last_user_input_time,
                workspace_uris, status, step_count, nesting_depth
           FROM conversation_summaries
          ORDER BY COALESCE(last_user_input_time, last_modified_time) DESC
          LIMIT ${MAX_ROWS}`,
      )
      .all();
    const infos: Array<ExternalSessionInfo> = [];
    for (const row of rows) {
      const id = asString(row.conversation_id);
      if (id === null) continue;
      const updatedAtMs = Math.max(
        timestampMs(row.last_modified_time, 0),
        timestampMs(row.last_user_input_time, 0),
      );
      const status = asString(row.status) ?? "";
      const nestingDepth = asCount(row.nesting_depth) ?? 0;
      const origin = nestingDepth > 0 ? `${baseOrigin} · Subagent` : baseOrigin;
      infos.push({
        id,
        title: firstLine(asString(row.title) ?? asString(row.preview) ?? "Untitled conversation"),
        cwd: firstWorkspace(row.workspace_uris),
        model: null,
        origin,
        updatedAtMs,
        busy: status.includes("RUNNING"),
        details: sessionDetails(id, { stepCount: asCount(row.step_count) }),
      });
    }
    return infos;
  } catch {
    return [];
  } finally {
    database?.close();
  }
};

export const makeAntigravitySource = (): ExternalSessionSource => {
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
      conversationsDir: NodePath.join(root, "conversations"),
      origin,
    });
  }
  for (const custom of customHomes) {
    if (!rootByPath.has(custom)) {
      rootByPath.set(custom, {
        root: custom,
        database: NodePath.join(custom, DATABASE),
        conversationsDir: NodePath.join(custom, "conversations"),
        origin: "App",
      });
    }
  }
  const specs = [...rootByPath.values()];
  const specByDatabase = new Map(specs.map((spec) => [spec.database, spec]));
  const usage = makeAntigravityUsage(specs.map((spec) => spec.conversationsDir));

  return {
    driver: ProviderDriverKind.make("antigravity"),
    roots: specs.map((spec) => ({ path: spec.root, recursive: false })),
    sessionPathsFor: (changed) => {
      const parent = NodePath.dirname(changed);
      const spec = rootByPath.get(parent);
      return Effect.succeed(
        spec !== undefined && NodePath.basename(changed).startsWith(DATABASE)
          ? [spec.database]
          : [],
      );
    },
    discover: () => Effect.succeed(specs.map((spec) => spec.database)),
    summarize: Effect.fn("AntigravitySource.summarize")(function* (path) {
      const spec = specByDatabase.get(path);
      const infos = readSummaries(path, spec?.origin ?? "CLI");
      // The summary database names no model; the conversation's own does.
      // Only a new idle conversation triggers a decode here.
      if (infos.some((info) => !info.busy && !usage.attempted(info.id))) yield* usage.refresh;
      return infos.map((info) => {
        const model = usage.model(info.id);
        return model === null ? info : { ...info, model };
      });
    }),
    transcriptPath: () => null,
    readInsights: usage.readInsights,
    createParser: () => ({ push: () => [] }),
  };
};
