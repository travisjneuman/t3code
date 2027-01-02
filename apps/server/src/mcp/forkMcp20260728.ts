/**
 * Fork add-on(agent-instructions): stateless MCP `2026-07-28` extension helpers for
 * `tasks/*`, confirmation `elicitation/create` payloads, and strict self-hosted `ui://` CSP descriptors.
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
 * operator confirmation gates, binding the approval state to the exact category,
 * target, action, and options digest.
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

/** Validates an MCP `elicitation/create` response against the expected confirmation state digest. */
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

/** Mandatory self-hosted, zero-egress CSP baseline for every `ui://` MCP App descriptor. */
export const STRICT_MCP_APP_CSP =
  "default-src 'self'; font-src 'self'; connect-src 'none'" as const;
/** Alias kept for backwards compatibility with existing callers. */
export const STRICT_RULE16_MCP_APP_CSP = STRICT_MCP_APP_CSP;

export const MCP_APP_MIME_TYPE = "text/html;profile=mcp-app" as const;

const UI_RESOURCE_URI_PATTERN = /^ui:\/\/[a-z0-9][a-z0-9.-]{0,62}(?:\/[A-Za-z0-9._~/-]*)?$/;
const CSP_CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f]/u;
const CSP_DIRECTIVE_NAME_PATTERN = /^[a-z][a-z0-9-]*$/;
const CSP_HASH_TOKEN_PATTERN = /^'sha(?:256|384|512)-[A-Za-z0-9+/=]{16,128}'$/;
const CSP_NONCE_TOKEN_PATTERN = /^'nonce-[A-Za-z0-9+/=_-]{8,128}'$/;

const LOCKED_CORE_CSP_DIRECTIVES: ReadonlySet<string> = new Set([
  "default-src",
  "font-src",
  "connect-src",
]);

const ALLOWED_EXTRA_CSP_DIRECTIVES: ReadonlySet<string> = new Set([
  "base-uri",
  "child-src",
  "form-action",
  "frame-ancestors",
  "frame-src",
  "img-src",
  "manifest-src",
  "media-src",
  "object-src",
  "script-src",
  "script-src-attr",
  "script-src-elem",
  "style-src",
  "style-src-attr",
  "style-src-elem",
  "worker-src",
]);

const STYLE_DIRECTIVES: ReadonlySet<string> = new Set([
  "style-src",
  "style-src-attr",
  "style-src-elem",
]);

function isAllowedZeroEgressCspToken(directiveName: string, token: string): boolean {
  const lower = token.toLowerCase();
  if (lower === "'none'" || lower === "'self'") return true;
  if (lower === "'unsafe-inline'") return STYLE_DIRECTIVES.has(directiveName);
  return CSP_HASH_TOKEN_PATTERN.test(token) || CSP_NONCE_TOKEN_PATTERN.test(token);
}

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
  /** Optional extra CSP directives (e.g. `style-src 'self' 'unsafe-inline'`); never loosens core directives. */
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
 * Validates and builds a strict self-hosted, zero-egress Content-Security-Policy string
 * (`default-src 'self'; font-src 'self'; connect-src 'none'`) and rejects malformed
 * directives, semicolon/header injection, external origins, wildcards, or script loosening.
 */
export function enforceStrictMcpAppCsp(
  extraDirectives?: ReadonlyArray<string>,
): Effect.Effect<string, McpAppDescriptorPolicyError> {
  if (extraDirectives === undefined || extraDirectives.length === 0) {
    return Effect.succeed(STRICT_MCP_APP_CSP);
  }
  const seenDirectives = new Set<string>();
  const normalizedExtras: Array<string> = [];
  for (const rawDirective of extraDirectives) {
    if (typeof rawDirective !== "string" || CSP_CONTROL_CHAR_PATTERN.test(rawDirective)) {
      return Effect.fail(
        new McpAppDescriptorPolicyError({
          code: "csp_violation",
          message: "CSP directive must be a single-line string without control characters.",
        }),
      );
    }
    const directive = rawDirective.trim().replace(/;+$/u, "").trim();
    if (directive.length === 0) {
      return Effect.fail(
        new McpAppDescriptorPolicyError({
          code: "csp_violation",
          message: "Empty CSP directive is not allowed.",
        }),
      );
    }
    if (directive.includes(";")) {
      return Effect.fail(
        new McpAppDescriptorPolicyError({
          code: "csp_violation",
          message: `Directive "${directive}" must not contain embedded semicolons.`,
        }),
      );
    }
    const tokens = directive.split(/\s+/u);
    const name = tokens[0]?.toLowerCase() ?? "";
    const values = tokens.slice(1);
    if (!CSP_DIRECTIVE_NAME_PATTERN.test(name) || values.length === 0) {
      return Effect.fail(
        new McpAppDescriptorPolicyError({
          code: "csp_violation",
          message: `Malformed CSP directive "${directive}". Expected "<directive> <source...>".`,
        }),
      );
    }
    if (LOCKED_CORE_CSP_DIRECTIVES.has(name)) {
      return Effect.fail(
        new McpAppDescriptorPolicyError({
          code: "csp_violation",
          message: `Directive "${directive}" cannot override the locked baseline (${STRICT_MCP_APP_CSP}).`,
        }),
      );
    }
    if (!ALLOWED_EXTRA_CSP_DIRECTIVES.has(name)) {
      return Effect.fail(
        new McpAppDescriptorPolicyError({
          code: "csp_violation",
          message: `Unsupported CSP directive "${name}" in zero-egress MCP App policy.`,
        }),
      );
    }
    if (seenDirectives.has(name)) {
      return Effect.fail(
        new McpAppDescriptorPolicyError({
          code: "csp_violation",
          message: `Duplicate CSP directive "${name}" is not allowed.`,
        }),
      );
    }
    if (values.some((token) => token.toLowerCase() === "'none'") && values.length > 1) {
      return Effect.fail(
        new McpAppDescriptorPolicyError({
          code: "csp_violation",
          message: `Directive "${directive}" cannot combine 'none' with other source tokens.`,
        }),
      );
    }
    for (const token of values) {
      if (!isAllowedZeroEgressCspToken(name, token)) {
        return Effect.fail(
          new McpAppDescriptorPolicyError({
            code: "csp_violation",
            message: `Directive "${directive}" contains disallowed source token "${token}" under self-hosted/zero-egress CSP policy.`,
          }),
        );
      }
    }
    seenDirectives.add(name);
    normalizedExtras.push(`${name} ${values.join(" ")}`);
  }
  return Effect.succeed(`${STRICT_MCP_APP_CSP}; ${normalizedExtras.join("; ")}`);
}

/** Backwards-compatible alias for `enforceStrictMcpAppCsp`. */
export const enforceRule16Csp = enforceStrictMcpAppCsp;

/** Creates a validated MCP `2026-07-28` `ui://` resource descriptor with strict zero-egress CSP. */
export const createMcpAppDescriptor = Effect.fn("forkMcp20260728.createMcpAppDescriptor")(
  function* (input: CreateMcpAppDescriptorInput) {
    if (!isValidMcpAppUri(input.uri)) {
      return yield* new McpAppDescriptorPolicyError({
        code: "invalid_uri",
        message: `MCP App resource URI must use a safe ui:// address (received "${input.uri}").`,
      });
    }
    const csp = yield* enforceStrictMcpAppCsp(input.extraCspDirectives);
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
