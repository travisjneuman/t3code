/**
 * Fork add-on(serve-efficiency): stateless MCP `2026-07-28` extension helpers for
 * `tasks/*`, Rule-1 `elicitation/create` payloads, and strict Rule-16 `ui://` CSP descriptors.
 */
import { canonicalJsonDigest } from "@t3tools/contracts/canonicalDigest";
import { NonNegativeInt, TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as McpSchema from "effect/ai/McpSchema";

export const MCP_PROTOCOL_2026_07_28 = "2026-07-28" as const;

export const MCP_TASK_METHODS = {
  create: "tasks/create",
  get: "tasks/get",
  list: "tasks/list",
  cancel: "tasks/cancel",
} as const;

export const McpAsyncTaskStatus = Schema.Literals([
  "queued",
  "running",
  "completed",
  "failed",
  "cancelled",
]);
export type McpAsyncTaskStatus = typeof McpAsyncTaskStatus.Type;

export const McpAsyncTaskHandle = Schema.Struct({
  taskId: TrimmedNonEmptyString,
  namespace: TrimmedNonEmptyString,
  method: TrimmedNonEmptyString,
  label: TrimmedNonEmptyString,
  status: McpAsyncTaskStatus,
  progress: Schema.optionalKey(Schema.Number),
  progressMessage: Schema.optionalKey(Schema.String),
  result: Schema.optionalKey(Schema.Unknown),
  error: Schema.optionalKey(Schema.String),
  createdAt: Schema.String,
  updatedAt: Schema.String,
  expiresAt: Schema.String,
});
export type McpAsyncTaskHandle = typeof McpAsyncTaskHandle.Type;

export interface CreateAsyncTaskInput {
  readonly taskId: string;
  readonly namespace: string;
  readonly method: string;
  readonly label: string;
  readonly ttlMs?: number | undefined;
}

export interface McpAsyncTaskRegistryOptions {
  readonly maxTasks?: number | undefined;
  readonly defaultTtlMs?: number | undefined;
  readonly now?: (() => number) | undefined;
}

const DEFAULT_MAX_TASKS = 512;
const DEFAULT_TASK_TTL_MS = 6 * 60 * 60 * 1000;
const MAX_TASK_TTL_MS = 24 * 60 * 60 * 1000;

export interface McpAsyncTaskRegistryShape {
  readonly create: (input: CreateAsyncTaskInput) => Effect.Effect<McpAsyncTaskHandle>;
  readonly get: (
    namespace: string,
    taskId: string,
  ) => Effect.Effect<McpAsyncTaskHandle | undefined>;
  readonly list: (
    namespace: string,
    options?: {
      readonly status?: McpAsyncTaskStatus | undefined;
      readonly limit?: number | undefined;
    },
  ) => Effect.Effect<ReadonlyArray<McpAsyncTaskHandle>>;
  readonly updateProgress: (
    namespace: string,
    taskId: string,
    progress: number,
    progressMessage?: string,
  ) => Effect.Effect<McpAsyncTaskHandle | undefined>;
  readonly complete: (
    namespace: string,
    taskId: string,
    result: unknown,
  ) => Effect.Effect<McpAsyncTaskHandle | undefined>;
  readonly fail: (
    namespace: string,
    taskId: string,
    error: string,
  ) => Effect.Effect<McpAsyncTaskHandle | undefined>;
  readonly cancel: (
    namespace: string,
    taskId: string,
    reason?: string,
  ) => Effect.Effect<McpAsyncTaskHandle | undefined>;
}

export class McpAsyncTaskRegistry extends Context.Service<
  McpAsyncTaskRegistry,
  McpAsyncTaskRegistryShape
>()("t3/mcp/forkMcp20260728/McpAsyncTaskRegistry") {}

const isTerminalTaskStatus = (status: McpAsyncTaskStatus): boolean =>
  status === "completed" || status === "failed" || status === "cancelled";

export const makeMcpAsyncTaskRegistry = Effect.fn("forkMcp20260728.makeMcpAsyncTaskRegistry")(
  function* (options: McpAsyncTaskRegistryOptions = {}) {
    const maxTasks = Math.max(1, options.maxTasks ?? DEFAULT_MAX_TASKS);
    const defaultTtlMs = Math.min(
      MAX_TASK_TTL_MS,
      Math.max(10_000, options.defaultTtlMs ?? DEFAULT_TASK_TTL_MS),
    );
    const now = options.now ?? Date.now;
    const tasksRef = yield* Ref.make(new Map<string, McpAsyncTaskHandle>());

    const keyOf = (namespace: string, taskId: string) => `${namespace}\u0000${taskId}`;

    const prune = (map: Map<string, McpAsyncTaskHandle>, timestamp: number) => {
      for (const [key, task] of map) {
        if (Date.parse(task.expiresAt) <= timestamp) {
          map.delete(key);
        }
      }
      // Evict oldest terminal handles first, then oldest overall, to stay bounded.
      if (map.size > maxTasks) {
        for (const [key, task] of map) {
          if (map.size <= maxTasks) break;
          if (isTerminalTaskStatus(task.status)) map.delete(key);
        }
      }
      for (const oldest of map.keys()) {
        if (map.size <= maxTasks) break;
        map.delete(oldest);
      }
    };

    const create = Effect.fnUntraced(function* (input: CreateAsyncTaskInput) {
      const timestamp = now();
      const ttlMs = Math.min(MAX_TASK_TTL_MS, Math.max(10_000, input.ttlMs ?? defaultTtlMs));
      const isoNow = DateTime.formatIso(DateTime.makeUnsafe(timestamp));
      const handle: McpAsyncTaskHandle = {
        taskId: input.taskId,
        namespace: input.namespace,
        method: input.method,
        label: input.label,
        status: "queued",
        createdAt: isoNow,
        updatedAt: isoNow,
        expiresAt: DateTime.formatIso(DateTime.makeUnsafe(timestamp + ttlMs)),
      };
      yield* Ref.update(tasksRef, (current) => {
        const next = new Map(current);
        const key = keyOf(input.namespace, input.taskId);
        next.delete(key);
        next.set(key, handle);
        prune(next, timestamp);
        return next;
      });
      return handle;
    });

    const get = Effect.fnUntraced(function* (namespace: string, taskId: string) {
      const timestamp = now();
      const current = yield* Ref.get(tasksRef);
      const task = current.get(keyOf(namespace, taskId));
      if (task === undefined || Date.parse(task.expiresAt) <= timestamp) return undefined;
      return task;
    });

    const list = Effect.fnUntraced(function* (
      namespace: string,
      listOptions?: {
        readonly status?: McpAsyncTaskStatus | undefined;
        readonly limit?: number | undefined;
      },
    ) {
      const timestamp = now();
      const limit = Math.min(100, Math.max(1, listOptions?.limit ?? 50));
      const current = yield* Ref.get(tasksRef);
      const results: Array<McpAsyncTaskHandle> = [];
      for (const task of current.values()) {
        if (task.namespace !== namespace) continue;
        if (Date.parse(task.expiresAt) <= timestamp) continue;
        if (listOptions?.status !== undefined && task.status !== listOptions.status) continue;
        results.push(task);
      }
      return results.slice(-limit).reverse();
    });

    const transition = Effect.fnUntraced(function* (
      namespace: string,
      taskId: string,
      updater: (task: McpAsyncTaskHandle, isoNow: string) => McpAsyncTaskHandle,
    ) {
      const timestamp = now();
      const isoNow = DateTime.formatIso(DateTime.makeUnsafe(timestamp));
      return yield* Ref.modify(tasksRef, (current) => {
        const key = keyOf(namespace, taskId);
        const existing = current.get(key);
        if (existing === undefined || Date.parse(existing.expiresAt) <= timestamp) {
          return [undefined, current] as const;
        }
        const updated = updater(existing, isoNow);
        const next = new Map(current);
        next.delete(key);
        next.set(key, updated);
        return [updated, next] as const;
      });
    });

    const updateProgress = Effect.fn("McpAsyncTaskRegistry.updateProgress")(function* (
      namespace: string,
      taskId: string,
      progress: number,
      progressMessage?: string,
    ) {
      return yield* transition(namespace, taskId, (task, isoNow) =>
        isTerminalTaskStatus(task.status)
          ? task
          : {
              ...task,
              status: "running",
              progress: Math.min(1, Math.max(0, progress)),
              ...(progressMessage === undefined ? {} : { progressMessage }),
              updatedAt: isoNow,
            },
      );
    });

    const complete = Effect.fn("McpAsyncTaskRegistry.complete")(function* (
      namespace: string,
      taskId: string,
      result: unknown,
    ) {
      return yield* transition(namespace, taskId, (task, isoNow) =>
        isTerminalTaskStatus(task.status)
          ? task
          : {
              ...task,
              status: "completed",
              progress: 1,
              result,
              updatedAt: isoNow,
            },
      );
    });

    const fail = Effect.fn("McpAsyncTaskRegistry.fail")(function* (
      namespace: string,
      taskId: string,
      error: string,
    ) {
      return yield* transition(namespace, taskId, (task, isoNow) =>
        isTerminalTaskStatus(task.status)
          ? task
          : {
              ...task,
              status: "failed",
              error,
              updatedAt: isoNow,
            },
      );
    });

    const cancel = Effect.fn("McpAsyncTaskRegistry.cancel")(function* (
      namespace: string,
      taskId: string,
      reason?: string,
    ) {
      return yield* transition(namespace, taskId, (task, isoNow) =>
        isTerminalTaskStatus(task.status)
          ? task
          : {
              ...task,
              status: "cancelled",
              ...(reason === undefined ? {} : { error: reason }),
              updatedAt: isoNow,
            },
      );
    });

    return McpAsyncTaskRegistry.of({
      create,
      get,
      list,
      updateProgress,
      complete,
      fail,
      cancel,
    });
  },
);

export const layerMcpAsyncTaskRegistry = Layer.effect(
  McpAsyncTaskRegistry,
  makeMcpAsyncTaskRegistry(),
);

export const RuleOneConfirmationCategory = Schema.Literals([
  "destructive_action",
  "external_write",
  "credentials_or_access",
  "billing_or_paid_service",
  "provider_config",
  "production_data",
  "essential_choice",
]);
export type RuleOneConfirmationCategory = typeof RuleOneConfirmationCategory.Type;

export interface RuleOneConfirmationInput {
  /** Stable request key inside `inputRequests` (e.g. `"rule1_confirm"`). */
  readonly key: string;
  readonly category: RuleOneConfirmationCategory;
  /** Exact target being acted upon (never vague). */
  readonly target: string;
  /** Concise description of the irreversible/high-impact action. */
  readonly actionSummary: string;
  /** Optional explicit alternatives for an essential choice. */
  readonly options?: ReadonlyArray<string> | undefined;
}

export interface RuleOneElicitationPayload {
  readonly key: string;
  readonly state: string;
  readonly method: "elicitation/create";
  readonly params: {
    readonly mode: "form";
    readonly message: string;
    readonly requestedSchema: {
      readonly type: "object";
      readonly properties: Record<string, unknown>;
      readonly required: ReadonlyArray<string>;
    };
  };
  readonly inputRequired: McpSchema.InputRequired;
}

/**
 * Builds a deterministic MCP `2026-07-28` `elicitation/create` form payload for
 * Rule-1 owner confirmation gates, binding the approval state to the exact
 * category, target, action, and options digest.
 */
export function buildRuleOneElicitationPayload(
  input: RuleOneConfirmationInput,
): RuleOneElicitationPayload {
  const options =
    input.options !== undefined && input.options.length > 0 ? [...input.options] : undefined;
  const stateDigest = canonicalJsonDigest({
    category: input.category,
    target: input.target,
    actionSummary: input.actionSummary,
    ...(options === undefined ? {} : { options }),
  });
  const state = `rule1:${input.category}:${stateDigest}`;

  const properties: Record<string, unknown> = {
    confirmed: {
      type: "boolean",
      title: "Approve this exact action",
      description: `Confirm ${input.actionSummary} on ${input.target}.`,
      default: false,
    },
    ...(options === undefined
      ? {}
      : {
          selectedOption: {
            type: "string",
            title: "Selected option",
            enum: options,
          },
        }),
    note: {
      type: "string",
      title: "Optional operator note",
      maxLength: 500,
    },
  };

  const required = options === undefined ? ["confirmed"] : ["confirmed", "selectedOption"];
  const message = `[${input.category}] Confirm action on ${input.target}: ${input.actionSummary}`;
  const params = {
    mode: "form" as const,
    message,
    requestedSchema: {
      type: "object" as const,
      properties,
      required,
    },
  };

  return {
    key: input.key,
    state,
    method: "elicitation/create",
    params,
    inputRequired: new McpSchema.InputRequired({
      inputRequests: {
        [input.key]: {
          method: "elicitation/create",
          params,
        },
      },
      requestState: state,
    }),
  };
}

export interface RuleOneElicitationVerdict {
  readonly approved: boolean;
  readonly selectedOption?: string | undefined;
  readonly note?: string | undefined;
  readonly reason?: string | undefined;
}

/** Validates an MCP `elicitation/create` response against the expected Rule-1 state digest. */
export function evaluateRuleOneElicitationResponse(
  response:
    | {
        readonly action: string;
        readonly content?: Readonly<Record<string, unknown>> | undefined;
      }
    | undefined,
  actualState: string | undefined,
  expectedState: string,
): RuleOneElicitationVerdict {
  if (response === undefined) {
    return { approved: false, reason: "Missing elicitation response." };
  }
  if (actualState !== expectedState) {
    return { approved: false, reason: "Approval state mismatch; re-confirmation required." };
  }
  if (response.action !== "accept") {
    return { approved: false, reason: `Operator ${response.action}ed the request.` };
  }
  if (response.content?.confirmed !== true) {
    return { approved: false, reason: "Explicit confirmation flag was not checked." };
  }
  const selectedOption =
    typeof response.content.selectedOption === "string"
      ? response.content.selectedOption
      : undefined;
  const note = typeof response.content.note === "string" ? response.content.note : undefined;
  return {
    approved: true,
    ...(selectedOption === undefined ? {} : { selectedOption }),
    ...(note === undefined ? {} : { note }),
  };
}

/** Mandatory Rule-16 CSP baseline for every `ui://` MCP App descriptor. */
export const STRICT_RULE16_MCP_APP_CSP =
  "default-src 'self'; font-src 'self'; connect-src 'none'" as const;

export const MCP_APP_MIME_TYPE = "text/html;profile=mcp-app" as const;

const UI_RESOURCE_URI_PATTERN = /^ui:\/\/[a-z0-9][a-z0-9.-]{0,62}(?:\/[A-Za-z0-9._~/-]*)?$/;

const FORBIDDEN_CSP_PATTERNS: ReadonlyArray<RegExp> = [
  /fonts\.googleapis\.com/i,
  /fonts\.gstatic\.com/i,
  /https?:\/\//i,
  /\b(?:https?:|wss?:|data:|blob:)\b/i,
  /(?:^|[\s;])\*(?:[\s;]|$)/,
  /connect-src\s+(?!'none'(?:\s*;|\s*$))/i,
  /font-src\s+(?!'self'(?:\s*;|\s*$))/i,
  /default-src\s+(?!'self'(?:\s*;|\s*$))/i,
];

export class McpAppDescriptorPolicyError extends Schema.TaggedError<McpAppDescriptorPolicyError>()(
  "McpAppDescriptorPolicyError",
  {
    code: Schema.Literals(["invalid_uri", "csp_violation"]),
    message: Schema.String,
  },
) {}

export const McpAppUiResourceDescriptor = Schema.Struct({
  uri: TrimmedNonEmptyString,
  name: TrimmedNonEmptyString,
  title: Schema.optionalKey(TrimmedNonEmptyString),
  description: Schema.optionalKey(Schema.String),
  mimeType: Schema.Literal(MCP_APP_MIME_TYPE),
  _meta: Schema.Struct({
    ui: Schema.Struct({
      csp: Schema.String,
      prefersBorder: Schema.optionalKey(Schema.Boolean),
      maxHeightPx: Schema.optionalKey(NonNegativeInt),
    }),
  }),
});
export type McpAppUiResourceDescriptor = typeof McpAppUiResourceDescriptor.Type;

export interface CreateMcpAppDescriptorInput {
  readonly uri: string;
  readonly name: string;
  readonly title?: string | undefined;
  readonly description?: string | undefined;
  /** Optional extra CSP directives (e.g. `style-src 'self' 'unsafe-inline'`); never loosens Rule-16 core directives. */
  readonly extraCspDirectives?: ReadonlyArray<string> | undefined;
  readonly prefersBorder?: boolean | undefined;
  readonly maxHeightPx?: number | undefined;
}

/** Validates a `ui://` URI and refuses traversal or non-`ui://` schemes. */
export function isValidMcpAppUri(uri: string): boolean {
  if (!UI_RESOURCE_URI_PATTERN.test(uri)) return false;
  if (uri.includes("..") || uri.includes("\\")) return false;
  return true;
}

/**
 * Validates and builds a strict Rule-16 Content-Security-Policy string that
 * always enforces `default-src 'self'; font-src 'self'; connect-src 'none'`
 * and rejects external font/CDN origins or outbound network overrides.
 */
export function enforceRule16Csp(
  extraDirectives?: ReadonlyArray<string>,
): Effect.Effect<string, McpAppDescriptorPolicyError> {
  if (extraDirectives === undefined || extraDirectives.length === 0) {
    return Effect.succeed(STRICT_RULE16_MCP_APP_CSP);
  }
  const normalizedExtras: Array<string> = [];
  for (const rawDirective of extraDirectives) {
    const directive = rawDirective.trim().replace(/;+$/u, "");
    if (directive.length === 0) continue;
    const lower = directive.toLowerCase();
    if (
      lower.startsWith("default-src") ||
      lower.startsWith("font-src") ||
      lower.startsWith("connect-src")
    ) {
      return Effect.fail(
        new McpAppDescriptorPolicyError({
          code: "csp_violation",
          message: `Directive "${directive}" cannot override the locked Rule-16 baseline (${STRICT_RULE16_MCP_APP_CSP}).`,
        }),
      );
    }
    if (FORBIDDEN_CSP_PATTERNS.some((pattern) => pattern.test(directive))) {
      return Effect.fail(
        new McpAppDescriptorPolicyError({
          code: "csp_violation",
          message: `Directive "${directive}" violates Rule-16 self-hosted/zero-egress CSP policy.`,
        }),
      );
    }
    normalizedExtras.push(directive);
  }
  const combined =
    normalizedExtras.length === 0
      ? STRICT_RULE16_MCP_APP_CSP
      : `${STRICT_RULE16_MCP_APP_CSP}; ${normalizedExtras.join("; ")}`;
  return Effect.succeed(combined);
}

/** Creates a validated MCP `2026-07-28` `ui://` resource descriptor with strict Rule-16 CSP. */
export const createMcpAppDescriptor = Effect.fn("forkMcp20260728.createMcpAppDescriptor")(
  function* (input: CreateMcpAppDescriptorInput) {
    if (!isValidMcpAppUri(input.uri)) {
      return yield* new McpAppDescriptorPolicyError({
        code: "invalid_uri",
        message: `MCP App resource URI must use a safe ui:// address (received "${input.uri}").`,
      });
    }
    const csp = yield* enforceRule16Csp(input.extraCspDirectives);
    return {
      uri: input.uri,
      name: input.name,
      ...(input.title === undefined ? {} : { title: input.title }),
      ...(input.description === undefined ? {} : { description: input.description }),
      mimeType: MCP_APP_MIME_TYPE,
      _meta: {
        ui: {
          csp,
          ...(input.prefersBorder === undefined ? {} : { prefersBorder: input.prefersBorder }),
          ...(input.maxHeightPx === undefined ? {} : { maxHeightPx: input.maxHeightPx }),
        },
      },
    } satisfies McpAppUiResourceDescriptor;
  },
);
