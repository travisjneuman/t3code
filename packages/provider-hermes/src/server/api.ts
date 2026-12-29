/**
 * HTTP clients for one Hermes Agent: its API server (sessions and runs) and
 * its dashboard (config, keys, custom endpoints). Both speak JSON over plain
 * `fetch`, so a tailnet URL works the same as a local one.
 */
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Schema from "effect/Schema";

import type { HermesSettings } from "../settings.ts";

export class HermesApiError extends Schema.TaggedError<HermesApiError>()("HermesApiError", {
  /** HTTP status; absent when the request never got a response. */
  status: Schema.optional(Schema.Number),
  /** Hermes's own error code, such as `session_active_turn`. */
  code: Schema.optional(Schema.String),
  detail: Schema.String,
}) {
  override get message(): string {
    return this.detail;
  }
}

const isHermesApiError = Schema.is(HermesApiError);
const UnknownJsonString = Schema.fromJsonString(Schema.Unknown);
const decodeUnknownJson = Schema.decodeEffect(UnknownJsonString);
const encodeUnknownJson = Schema.encodeEffect(UnknownJsonString);

export interface HermesConnection {
  readonly apiUrl: string;
  readonly apiKey: string;
}

export interface HermesDashboardConnection {
  readonly dashboardUrl: string;
  readonly username: string;
  readonly password: string;
}

export const connectionOf = (settings: HermesSettings): HermesConnection => ({
  apiUrl: settings.apiUrl,
  apiKey: settings.apiKey,
});

export const dashboardConnectionOf = ({
  dashboardUrl,
  dashboardUsername,
  dashboardPassword,
}: HermesSettings): HermesDashboardConnection => ({
  dashboardUrl,
  username: dashboardUsername,
  password: dashboardPassword,
});

const REQUEST_TIMEOUT_MS = 30_000;
/** Hermes's API server answers 413 `body_too_large` above this (its `MAX_REQUEST_BYTES`). */
const HERMES_MAX_REQUEST_BYTES = 10_000_000;
const TERMINAL_EVENTS = new Set([
  "run.completed",
  "run.failed",
  "run.cancelled",
  "run.interrupted",
]);
export const TERMINAL_RUN_STATUSES = new Set(["completed", "failed", "cancelled", "interrupted"]);

const joinUrl = (base: string, path: string) => `${base.replace(/\/+$/, "")}${path}`;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Reads Hermes's `{error: {message, code}}` or the dashboard's `{detail}` from a failed response. */
const errorFromResponse = async (response: Response, what: string) => {
  let body: unknown;
  try {
    body = await response.json();
  } catch {
    body = undefined;
  }
  const error = isRecord(body) && isRecord(body.error) ? body.error : undefined;
  const message =
    (typeof error?.message === "string" && error.message) ||
    (isRecord(body) && typeof body.detail === "string" && body.detail) ||
    response.statusText ||
    "request failed";
  const code =
    (typeof error?.code === "string" && error.code) ||
    (isRecord(body) && typeof body.code === "string" ? body.code : undefined);
  return new HermesApiError({
    status: response.status,
    ...(code ? { code } : {}),
    detail: `${what} failed (${response.status}): ${message}`,
  });
};

const networkError = (what: string, cause: unknown) =>
  new HermesApiError({
    detail: `${what} failed: ${cause instanceof Error ? cause.message : String(cause)}`,
  });

const fetchJson = Effect.fn("HermesApi.fetchJson")(function* (
  url: string,
  init: RequestInit & { readonly what: string },
): Effect.fn.Return<unknown, HermesApiError> {
  const fetchImpl = yield* FetchHttpClient.Fetch;
  const text = yield* Effect.tryPromise({
    try: async (signal) => {
      const response = await fetchImpl(url, { ...init, signal });
      if (!response.ok) throw await errorFromResponse(response, init.what);
      return await response.text();
    },
    catch: (cause) => (isHermesApiError(cause) ? cause : networkError(init.what, cause)),
  }).pipe(
    Effect.timeoutOrElse({
      duration: REQUEST_TIMEOUT_MS,
      orElse: () =>
        Effect.fail(new HermesApiError({ detail: `${init.what} failed: request timed out` })),
    }),
  );
  if (!text) return undefined;
  return yield* decodeUnknownJson(text).pipe(
    Effect.mapError((cause) => networkError(init.what, cause)),
  );
});

/** One JSON request to the Hermes API server. */
export const apiRequest = Effect.fn("HermesApi.apiRequest")(function* (
  connection: HermesConnection,
  method: string,
  path: string,
  options: { readonly body?: unknown; readonly headers?: Record<string, string> } = {},
) {
  if (!connection.apiUrl) {
    return yield* new HermesApiError({
      detail: "Set the Hermes API URL in Settings › Providers.",
    });
  }
  const what = `Hermes ${method} ${path.split("?")[0]}`;
  const body =
    options.body === undefined
      ? undefined
      : yield* encodeUnknownJson(options.body).pipe(
          Effect.mapError((cause) => networkError(what, cause)),
        );
  const bytes = body === undefined ? 0 : Buffer.byteLength(body);
  // Refused here so the user sees why, rather than a reset or a bare 413.
  if (bytes > HERMES_MAX_REQUEST_BYTES) {
    return yield* new HermesApiError({
      code: "body_too_large",
      detail: `${what} not sent: the request is ${formatMegabytes(bytes)} and Hermes accepts at most ${formatMegabytes(HERMES_MAX_REQUEST_BYTES)}.`,
    });
  }
  return yield* fetchJson(joinUrl(connection.apiUrl, path), {
    what,
    method,
    headers: {
      Accept: "application/json",
      ...(connection.apiKey ? { Authorization: `Bearer ${connection.apiKey}` } : {}),
      ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      ...options.headers,
    },
    ...(body === undefined ? {} : { body }),
  });
});

const formatMegabytes = (bytes: number) => `${(bytes / 1_000_000).toFixed(1)} MB`;

// ── Sessions ──────────────────────────────────────────────────────────

export interface HermesSession {
  readonly id: string;
  readonly source: string | null;
  readonly model: string | null;
  readonly title: string | null;
  readonly startedAt: number | null;
  readonly endedAt: number | null;
  readonly lastActive: number | null;
  readonly messageCount: number;
  readonly preview: string | null;
  readonly pinned: boolean;
  readonly archived: boolean;
  readonly parentSessionId: string | null;
  /** `compression` when the conversation went on in a continuation session. */
  readonly endReason: string | null;
  /**
   * Set on a listed row that Hermes projected onto its newest compression
   * segment: the chain's first session, which keeps the conversation's children.
   */
  readonly lineageRootId: string | null;
}

const str = (value: unknown) => (typeof value === "string" && value ? value : null);
const num = (value: unknown) =>
  typeof value === "number" && Number.isFinite(value) ? value : null;

export const decodeSession = (value: unknown): HermesSession | undefined => {
  if (!isRecord(value) || typeof value.id !== "string") return undefined;
  return {
    id: value.id,
    source: str(value.source),
    model: str(value.model),
    title: str(value.title),
    startedAt: num(value.started_at),
    endedAt: num(value.ended_at),
    lastActive: num(value.last_active) ?? num(value.started_at),
    messageCount: num(value.message_count) ?? 0,
    preview: str(value.preview),
    pinned: value.pinned === true,
    archived: value.archived === true,
    parentSessionId: str(value.parent_session_id),
    endReason: str(value.end_reason),
    lineageRootId: str(value._lineage_root_id),
  };
};

export const listSessions = (
  connection: HermesConnection,
  options: {
    readonly limit: number;
    readonly offset: number;
    /** Also list subagent runs and every compression segment, each as its own row. */
    readonly includeChildren?: boolean;
  },
) =>
  apiRequest(
    connection,
    "GET",
    `/api/sessions?limit=${Math.min(200, options.limit)}&offset=${options.offset}` +
      (options.includeChildren ? "&include_children=true" : ""),
  ).pipe(
    Effect.map((body) => ({
      sessions: (isRecord(body) && Array.isArray(body.data) ? body.data : []).flatMap((entry) => {
        const session = decodeSession(entry);
        return session ? [session] : [];
      }),
      hasMore: isRecord(body) && body.has_more === true,
    })),
  );

const sessionPath = (id: string) => `/api/sessions/${encodeURIComponent(id)}`;

/** Creates an empty session. No model is passed: that would lock the session to it. */
export const createSession = Effect.fn("HermesApi.createSession")(function* (
  connection: HermesConnection,
  title?: string,
) {
  const body = yield* apiRequest(connection, "POST", "/api/sessions", {
    body: title ? { title } : {},
  });
  const session = decodeSession(isRecord(body) ? body.session : undefined);
  if (!session) {
    return yield* new HermesApiError({ detail: "Hermes returned no session." });
  }
  return session;
});

export const getSession = (connection: HermesConnection, id: string) =>
  apiRequest(connection, "GET", sessionPath(id)).pipe(
    Effect.map((body) =>
      decodeSession(isRecord(body) && isRecord(body.session) ? body.session : body),
    ),
  );

export const patchSession = (
  connection: HermesConnection,
  id: string,
  patch: { readonly title?: string; readonly pinned?: boolean; readonly archived?: boolean },
) => apiRequest(connection, "PATCH", sessionPath(id), { body: patch }).pipe(Effect.asVoid);

export const deleteSession = (connection: HermesConnection, id: string) =>
  apiRequest(connection, "DELETE", sessionPath(id)).pipe(Effect.asVoid);

export interface HermesToolCall {
  readonly id: string;
  readonly name: string;
  /** The call's arguments as Hermes stored them, usually a JSON object string. */
  readonly arguments: string;
}

export interface HermesMessage {
  readonly id: string;
  /** The segment that stored it; a compressed session's messages span its whole chain. */
  readonly sessionId: string | null;
  readonly role: string;
  readonly content: string;
  readonly timestamp: number | null;
  /** The calls an assistant message made; empty otherwise. */
  readonly toolCalls: ReadonlyArray<HermesToolCall>;
  /** On a `tool` message, the call it answers. */
  readonly toolCallId: string | null;
  readonly toolName: string | null;
  readonly reasoning: string | null;
}

const MESSAGES_PAGE = 500;
// Bounds a very long session's walk; the newest messages past it stay in Hermes.
const MAX_MESSAGE_PAGES = 20;

const decodeToolCalls = (value: unknown): HermesToolCall[] =>
  (Array.isArray(value) ? value : []).flatMap((call, index): HermesToolCall[] => {
    if (!isRecord(call)) return [];
    const fn = isRecord(call.function) ? call.function : {};
    const name = str(fn.name) ?? str(call.name);
    if (name === null) return [];
    const args = fn.arguments ?? call.arguments;
    return [
      {
        id: str(call.id) ?? str(call.call_id) ?? `call-${index}`,
        name,
        arguments: typeof args === "string" ? args : args === undefined ? "" : JSON.stringify(args),
      },
    ];
  });

/** A stored message's text; a multimodal message keeps its text parts and drops the images. */
const messageText = (content: unknown) =>
  typeof content === "string"
    ? content
    : Array.isArray(content)
      ? content
          .flatMap((part) =>
            isRecord(part) && part.type === "text" && typeof part.text === "string"
              ? [part.text]
              : [],
          )
          .join("\n")
      : "";

const decodeMessage = (entry: unknown, index: number): HermesMessage | undefined =>
  isRecord(entry) && typeof entry.role === "string"
    ? {
        id: entry.id === undefined ? `index-${index}` : String(entry.id),
        sessionId: str(entry.session_id),
        role: entry.role,
        content: messageText(entry.content),
        timestamp: num(entry.timestamp),
        toolCalls: decodeToolCalls(entry.tool_calls),
        toolCallId: str(entry.tool_call_id),
        toolName: str(entry.tool_name),
        reasoning: str(entry.reasoning) ?? str(entry.reasoning_content),
      }
    : undefined;

export interface HermesMessageList {
  readonly messages: ReadonlyArray<HermesMessage>;
  /** True when the session hit the 20-page / 10,000-message cap and newer messages stay in Hermes. */
  readonly truncated: boolean;
}

/** A session's messages, oldest first, page by page, reporting when the 20-page cap was hit. */
export const listMessagesBounded = Effect.fn("HermesApi.listMessagesBounded")(function* (
  connection: HermesConnection,
  id: string,
): Effect.fn.Return<HermesMessageList, HermesApiError> {
  const messages: HermesMessage[] = [];
  let truncated = false;
  for (let page = 0; page < MAX_MESSAGE_PAGES; page++) {
    const body = yield* apiRequest(
      connection,
      "GET",
      `${sessionPath(id)}/messages?limit=${MESSAGES_PAGE}&offset=${page * MESSAGES_PAGE}&order=oldest`,
    );
    const data = isRecord(body) && Array.isArray(body.data) ? body.data : [];
    data.forEach((entry, index) => {
      const message = decodeMessage(entry, page * MESSAGES_PAGE + index);
      if (message) messages.push(message);
    });
    if (data.length < MESSAGES_PAGE) break;
    if (page === MAX_MESSAGE_PAGES - 1) {
      truncated = isRecord(body) && typeof body.has_more === "boolean" ? body.has_more : true;
    }
  }
  return { messages, truncated };
});

/** A session's messages, oldest first, page by page. */
export const listMessages = Effect.fn("HermesApi.listMessages")(function* (
  connection: HermesConnection,
  id: string,
) {
  return [...(yield* listMessagesBounded(connection, id)).messages];
});

// ── Models ────────────────────────────────────────────────────────────

export const modelOptions = (connection: HermesConnection) =>
  apiRequest(connection, "GET", "/api/model/options");

export const capabilities = (connection: HermesConnection) =>
  apiRequest(connection, "GET", "/v1/capabilities");

// ── Runs ──────────────────────────────────────────────────────────────

/** A user-message part in the shape Hermes's agent loop reads natively. */
export type HermesContentPart =
  | { readonly type: "text"; readonly text: string }
  | { readonly type: "image_url"; readonly image_url: { readonly url: string } };

export interface HermesRunRequest {
  /** Plain text, or the parts of one user message when it carries images. */
  readonly input: string | ReadonlyArray<HermesContentPart>;
  readonly sessionId: string;
  readonly model?: string;
  readonly provider?: string;
  readonly reasoningEffort?: string;
  readonly fast?: boolean;
  readonly instructions?: string;
  readonly idempotencyKey: string;
}

export const startRun = Effect.fn("HermesApi.startRun")(function* (
  connection: HermesConnection,
  request: HermesRunRequest,
) {
  const modelOptions = {
    ...(request.reasoningEffort ? { reasoning_effort: request.reasoningEffort } : {}),
    ...(request.fast === undefined ? {} : { fast: request.fast }),
  };
  const body = yield* apiRequest(connection, "POST", "/v1/runs", {
    headers: { "Idempotency-Key": request.idempotencyKey },
    body: {
      // `/v1/runs` takes the last message of an `input` array as the turn, content parts
      // and all; one message adds no history, so the session keeps its own.
      input:
        typeof request.input === "string"
          ? request.input
          : [{ role: "user", content: request.input }],
      session_id: request.sessionId,
      ...(request.model ? { model: request.model } : {}),
      ...(request.provider ? { provider: request.provider } : {}),
      ...(Object.keys(modelOptions).length ? { model_options: modelOptions } : {}),
      ...(request.instructions ? { instructions: request.instructions } : {}),
    },
  });
  if (!isRecord(body) || typeof body.run_id !== "string") {
    return yield* new HermesApiError({ detail: "Hermes accepted the run without an id." });
  }
  return body.run_id;
});

const runPath = (runId: string) => `/v1/runs/${encodeURIComponent(runId)}`;

export const getRun = (connection: HermesConnection, runId: string) =>
  apiRequest(connection, "GET", runPath(runId)).pipe(
    Effect.map((body) => (isRecord(body) ? body : {})),
  );

export const stopRun = (connection: HermesConnection, runId: string) =>
  apiRequest(connection, "POST", `${runPath(runId)}/stop`, { body: {} }).pipe(Effect.asVoid);

export const steerRun = (connection: HermesConnection, runId: string, input: string) =>
  apiRequest(connection, "POST", `${runPath(runId)}/steer`, { body: { input } }).pipe(
    Effect.asVoid,
  );

export const answerApproval = (
  connection: HermesConnection,
  runId: string,
  choice: "once" | "session" | "always" | "deny",
  requestId?: string,
) =>
  apiRequest(connection, "POST", `${runPath(runId)}/approval`, {
    body: { choice, ...(requestId ? { request_id: requestId } : {}) },
  }).pipe(Effect.asVoid);

/** One structured run event: `event` names it, the rest are its fields. */
export type HermesRunEvent = Record<string, unknown> & { readonly event: string };

const RECONNECT_ATTEMPTS = 5;
const RUN_POLL_INTERVAL_MS = 2_000;

const isRetryableRunError = (cause: unknown): boolean =>
  !isHermesApiError(cause) ||
  cause.status === undefined ||
  cause.status === 429 ||
  cause.status >= 500;

const sleepAbortable = async (ms: number, signal: AbortSignal): Promise<boolean> => {
  try {
    await Effect.runPromise(Effect.sleep(ms), { signal });
    return !signal.aborted;
  } catch {
    return false;
  }
};

const lostRunContactError = (cause: unknown) =>
  new HermesApiError({
    ...(isHermesApiError(cause) && cause.status !== undefined ? { status: cause.status } : {}),
    ...(isHermesApiError(cause) && cause.code !== undefined ? { code: cause.code } : {}),
    detail: `Lost contact with Hermes while following this run (the run may still be running in Hermes): ${
      cause instanceof Error ? cause.message : String(cause)
    }`,
  });

/**
 * Follows a run's SSE stream until a terminal event, resuming with
 * `Last-Event-ID` when the connection drops. When the stream closes without
 * one (the run outlived its replay buffer), polls the run's status until it
 * finishes. Gives up without stopping a healthy run in Hermes.
 */
export async function* runEvents(
  connection: HermesConnection,
  runId: string,
  signal: AbortSignal,
): AsyncGenerator<HermesRunEvent> {
  const fetchImpl = FetchHttpClient.Fetch.defaultValue();
  let lastId: string | undefined;
  let failures = 0;
  while (!signal.aborted) {
    let closedCleanly = false;
    try {
      const response = await fetchImpl(joinUrl(connection.apiUrl, `${runPath(runId)}/events`), {
        headers: {
          Accept: "text/event-stream",
          ...(connection.apiKey ? { Authorization: `Bearer ${connection.apiKey}` } : {}),
          ...(lastId === undefined ? {} : { "Last-Event-ID": lastId }),
        },
        signal,
      });
      if (!response.ok || !response.body) {
        if (response.status === 404 && lastId !== undefined) break;
        throw await errorFromResponse(response, "Hermes run events");
      }
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      let data: Array<string> = [];
      let id: string | undefined;
      for (;;) {
        const chunk = await reader.read();
        if (chunk.done) break;
        buffer += decoder.decode(chunk.value, { stream: true });
        let newline: number;
        while ((newline = buffer.indexOf("\n")) >= 0) {
          const line = buffer.slice(0, newline).replace(/\r$/, "");
          buffer = buffer.slice(newline + 1);
          if (line === "") {
            if (data.length) {
              const payload = JSON.parse(data.join("\n")) as unknown;
              if (id !== undefined) lastId = id;
              if (isRecord(payload) && typeof payload.event === "string") {
                failures = 0;
                yield payload as HermesRunEvent;
                if (TERMINAL_EVENTS.has(payload.event)) return;
              }
            }
            data = [];
            id = undefined;
          } else if (line.startsWith(": stream closed")) {
            closedCleanly = true;
          } else if (line.startsWith(":")) {
            // Comment frame: open or keepalive.
          } else if (line.startsWith("data:")) {
            data.push(line.slice(5).replace(/^ /, ""));
          } else if (line.startsWith("id:")) {
            id = line.slice(3).trim();
          }
        }
      }
    } catch (cause) {
      if (signal.aborted) return;
      if (!isRetryableRunError(cause)) throw cause;
      if (++failures > RECONNECT_ATTEMPTS) throw lostRunContactError(cause);
      if (!(await sleepAbortable(1000 * failures, signal))) return;
      continue;
    }
    if (closedCleanly) break;
    if (signal.aborted) return;
    if (++failures > RECONNECT_ATTEMPTS) {
      throw lostRunContactError(
        new HermesApiError({
          detail: "Hermes ended the run's event stream without a final event.",
        }),
      );
    }
    if (!(await sleepAbortable(1000 * failures, signal))) return;
  }
  if (signal.aborted) return;
  // The stream ended without a terminal event; poll the run's own status until it finishes.
  let pollFailures = 0;
  while (!signal.aborted) {
    const exit = await Effect.runPromiseExit(getRun(connection, runId), { signal });
    if (Exit.isFailure(exit)) {
      if (signal.aborted || Cause.hasInterruptsOnly(exit.cause)) return;
      const cause = Cause.squash(exit.cause);
      if (!isRetryableRunError(cause)) throw cause;
      if (++pollFailures > RECONNECT_ATTEMPTS) throw lostRunContactError(cause);
      if (!(await sleepAbortable(1000 * pollFailures, signal))) return;
      continue;
    }
    const status = exit.value;
    pollFailures = 0;
    const state = typeof status.status === "string" ? status.status : "";
    if (TERMINAL_RUN_STATUSES.has(state)) {
      yield { ...status, event: `run.${state}` };
      return;
    }
    if (!state) {
      yield {
        ...status,
        event: "run.failed",
        error: "Hermes returned no status for the run (the run may still be running in Hermes).",
      };
      return;
    }
    if (!(await sleepAbortable(RUN_POLL_INTERVAL_MS, signal))) return;
  }
}

// ── Dashboard ─────────────────────────────────────────────────────────

const DASHBOARD_TOKEN_TTL_MS = 11 * 60 * 60 * 1000;
const dashboardTokens = new Map<
  string,
  { readonly token: string; readonly password: string; readonly expiresAt: number }
>();

const dashboardLogin = Effect.fn("HermesApi.dashboardLogin")(function* (
  connection: HermesDashboardConnection,
) {
  const fetchImpl = yield* FetchHttpClient.Fetch;
  const body = yield* encodeUnknownJson({
    provider: "basic",
    username: connection.username,
    password: connection.password,
  }).pipe(Effect.mapError((cause) => networkError("Hermes dashboard sign-in", cause)));
  return yield* Effect.tryPromise({
    try: async (signal) => {
      const response = await fetchImpl(joinUrl(connection.dashboardUrl, "/auth/password-login"), {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body,
        signal,
      });
      if (!response.ok) throw await errorFromResponse(response, "Hermes dashboard sign-in");
      const cookie = response.headers
        .getSetCookie()
        .map((entry) => /^hermes_session_at=([^;]+)/.exec(entry)?.[1])
        .find((value) => value !== undefined);
      if (!cookie)
        throw new HermesApiError({ detail: "Hermes dashboard sign-in returned no session." });
      return decodeURIComponent(cookie);
    },
    catch: (cause) =>
      isHermesApiError(cause) ? cause : networkError("Hermes dashboard sign-in", cause),
  }).pipe(
    Effect.timeoutOrElse({
      duration: REQUEST_TIMEOUT_MS,
      orElse: () =>
        Effect.fail(
          new HermesApiError({ detail: "Hermes dashboard sign-in failed: request timed out" }),
        ),
    }),
  );
});

const dashboardToken = Effect.fn("HermesApi.dashboardToken")(function* (
  connection: HermesDashboardConnection,
  fresh: boolean,
) {
  const key = `${connection.dashboardUrl}\u0000${connection.username}`;
  const cached = dashboardTokens.get(key);
  if (!fresh && cached) {
    const now = yield* Clock.currentTimeMillis;
    if (cached.password === connection.password && cached.expiresAt > now) {
      return cached.token;
    }
  }
  dashboardTokens.delete(key);
  const token = yield* dashboardLogin(connection);
  const expiresAt = (yield* Clock.currentTimeMillis) + DASHBOARD_TOKEN_TTL_MS;
  dashboardTokens.set(key, { token, password: connection.password, expiresAt });
  return token;
});

/** One JSON request to the Hermes dashboard, signing in again once when its session expired. */
export const dashboardRequest = Effect.fn("HermesApi.dashboardRequest")(function* (
  connection: HermesDashboardConnection,
  method: string,
  path: string,
  body?: unknown,
) {
  if (!connection.dashboardUrl) {
    return yield* new HermesApiError({
      detail: "Set the Hermes dashboard URL in Settings › Providers.",
    });
  }
  const what = `Hermes dashboard ${method} ${path.split("?")[0]}`;
  const encodedBody =
    body === undefined
      ? undefined
      : yield* encodeUnknownJson(body).pipe(Effect.mapError((cause) => networkError(what, cause)));
  const send = Effect.fn("HermesApi.dashboardRequest.send")(function* (fresh: boolean) {
    const token =
      connection.username || connection.password
        ? yield* dashboardToken(connection, fresh)
        : undefined;
    return yield* fetchJson(joinUrl(connection.dashboardUrl, path), {
      what,
      method,
      headers: {
        Accept: "application/json",
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...(encodedBody === undefined ? {} : { "Content-Type": "application/json" }),
      },
      ...(encodedBody === undefined ? {} : { body: encodedBody }),
    });
  });
  return yield* send(false).pipe(
    Effect.catchIf(
      (error) => error.status === 401,
      () => send(true),
    ),
  );
});

// ── Cron reports ──────────────────────────────────────────────────────

export interface HermesCronJob {
  readonly id: string;
  readonly name: string | null;
  /** Where the job delivers, such as `discord:<chat>:<thread>` or `local`. */
  readonly deliver: string | null;
  /** The Hermes home the job's output docs live under. */
  readonly hermesHome: string | null;
}

/** One cron job, or undefined when Hermes has no such job. */
export const getCronJob = (connection: HermesDashboardConnection, jobId: string) =>
  dashboardRequest(connection, "GET", `/api/cron/jobs/${encodeURIComponent(jobId)}`).pipe(
    Effect.map((body): HermesCronJob | undefined =>
      isRecord(body) && typeof body.id === "string"
        ? {
            id: body.id,
            name: str(body.name),
            deliver: str(body.deliver),
            hermesHome: str(body.hermes_home),
          }
        : undefined,
    ),
    Effect.catchIf(
      (error) => error.status === 404,
      () => Effect.void.pipe(Effect.as(undefined)),
    ),
  );

/** The session ids of a cron job's recent agent runs, newest first. */
export const listCronRunSessionIds = (
  connection: HermesDashboardConnection,
  jobId: string,
  limit: number,
) =>
  dashboardRequest(
    connection,
    "GET",
    `/api/cron/jobs/${encodeURIComponent(jobId)}/runs?limit=${limit}`,
  ).pipe(
    Effect.map((body) =>
      (isRecord(body) && Array.isArray(body.runs) ? body.runs : []).flatMap((run) =>
        isRecord(run) && typeof run.id === "string" && run.source === "cron" ? [run.id] : [],
      ),
    ),
  );

/** File names in a directory on the Hermes host, read through the dashboard. */
export const listHostDirectory = (connection: HermesDashboardConnection, path: string) =>
  dashboardRequest(connection, "GET", `/api/fs/list?path=${encodeURIComponent(path)}`).pipe(
    Effect.map((body) =>
      (isRecord(body) && Array.isArray(body.entries) ? body.entries : []).flatMap((entry) =>
        isRecord(entry) && typeof entry.name === "string" && entry.isDirectory !== true
          ? [entry.name]
          : [],
      ),
    ),
  );

/** A text file on the Hermes host, read through the dashboard; undefined for binary. */
export const readHostTextFile = (connection: HermesDashboardConnection, path: string) =>
  dashboardRequest(connection, "GET", `/api/fs/read-text?path=${encodeURIComponent(path)}`).pipe(
    Effect.map((body) =>
      isRecord(body) && body.binary !== true && typeof body.text === "string"
        ? body.text
        : undefined,
    ),
  );
