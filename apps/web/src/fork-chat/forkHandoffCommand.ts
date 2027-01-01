/**
 * Sourcegraph Amp-style `/handoff <next goal>` slash-command parser, payload
 * builder, and clean server RPC invoker adapter.
 *
 * Fork add-on: serve-efficiency.
 *
 * @module forkHandoffCommand
 */
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { msg } from "gt-react";

import type { TeleportHarnessId } from "./ForkTeleportBanner";

export const FORK_HANDOFF_SLASH_COMMAND = "handoff" as const;

/** Canonical server WebSocket RPC method name for Amp-style goal-focused handoffs. */
export const FORK_HANDOFF_RPC_METHOD = "forkHandoff.create" as const;

export const FORK_HANDOFF_COMMAND_METADATA = {
  command: FORK_HANDOFF_SLASH_COMMAND,
  label: "/handoff",
  usage: "/handoff <next goal>",
  description: msg("Start a fresh thread focused on the next goal with extracted context"),
} as const;

const HANDOFF_PREFIX_PATTERN = /^\/handoff(?:\s+([\s\S]*))?$/i;
const INLINE_FLAG_PATTERN = /--(?<key>harness|target|files|no-diff)(?:=(?<value>\S+))?/gi;
const INLINE_FILE_MENTION_PATTERN = /(?:^|\s)@([A-Za-z0-9_./-]+)/g;

const KNOWN_HARNESSES = new Set<string>(["codex", "claude", "agy", "pi", "hermes", "opencode"]);

export interface ParsedForkHandoffCommand {
  readonly raw: string;
  readonly nextGoal: string;
  readonly targetHarness: TeleportHarnessId | string | null;
  readonly referencedPaths: ReadonlyArray<string>;
  readonly includeRecentDiff: boolean;
}

export type ForkHandoffParseResult =
  | { readonly kind: "not_handoff" }
  | { readonly kind: "missing_goal"; readonly raw: string }
  | { readonly kind: "parsed"; readonly command: ParsedForkHandoffCommand };

export type ForkHandoffRolloverReason = "manual_slash" | "context_150k_rollover";

export interface ForkHandoffRpcPayload {
  readonly sourceThreadId: ThreadId;
  readonly nextGoal: string;
  readonly targetHarness?: string | undefined;
  readonly targetEnvironmentId?: EnvironmentId | undefined;
  readonly referencedPaths: ReadonlyArray<string>;
  readonly includeRecentDiff: boolean;
  readonly rolloverReason: ForkHandoffRolloverReason;
}

export interface ForkHandoffRpcResponse {
  readonly targetThreadId: ThreadId;
  readonly targetEnvironmentId?: EnvironmentId | undefined;
  readonly handoffId?: string | undefined;
  readonly packetJson?: string | undefined;
}

export interface ForkHandoffRpcRequest {
  readonly method: typeof FORK_HANDOFF_RPC_METHOD;
  readonly environmentId: EnvironmentId;
  readonly payload: ForkHandoffRpcPayload;
}

/**
 * Typed RPC executor plug-in. Callers bind this to `createEnvironmentRpcCommand` +
 * `runAtomCommand` once the server RPC tag is registered in `FORK_WS_RPCS`.
 */
export type ForkHandoffRpcInvoker = (
  request: ForkHandoffRpcRequest,
) => Promise<ForkHandoffRpcResponse>;

export type ForkHandoffDispatchResult =
  | { readonly status: "not_handoff" }
  | { readonly status: "invalid"; readonly reason: "missing_goal" }
  | {
      readonly status: "ok";
      readonly payload: ForkHandoffRpcPayload;
      readonly response: ForkHandoffRpcResponse;
    }
  | {
      readonly status: "error";
      readonly payload: ForkHandoffRpcPayload;
      readonly message: string;
    };

function normalizeHarnessFlag(rawValue: string | undefined): TeleportHarnessId | string | null {
  if (!rawValue) return null;
  const trimmed = rawValue.trim().toLowerCase();
  if (trimmed.length === 0) return null;
  if (KNOWN_HARNESSES.has(trimmed)) return trimmed as TeleportHarnessId;
  return trimmed;
}

function dedupeStrings(values: ReadonlyArray<string>): ReadonlyArray<string> {
  const seen = new Set<string>();
  const ordered: Array<string> = [];
  for (const value of values) {
    const trimmed = value.trim();
    if (trimmed.length === 0 || seen.has(trimmed)) continue;
    seen.add(trimmed);
    ordered.push(trimmed);
  }
  return ordered;
}

/** Fast check for composer input routing before parsing full flags. */
export function isForkHandoffSlashCommand(input: string): boolean {
  return HANDOFF_PREFIX_PATTERN.test(input.trim());
}

/**
 * Parses Sourcegraph Amp-style `/handoff <next goal>` text, extracting optional
 * `--harness=<id>`, `--files=a,b`, `--no-diff`, and inline `@path/to/file` hints.
 */
export function parseForkHandoffCommand(input: string): ForkHandoffParseResult {
  const trimmed = input.trim();
  const match = HANDOFF_PREFIX_PATTERN.exec(trimmed);
  if (match === null) {
    return { kind: "not_handoff" };
  }

  const remainder = (match[1] ?? "").trim();
  if (remainder.length === 0) {
    return { kind: "missing_goal", raw: trimmed };
  }

  let targetHarness: TeleportHarnessId | string | null = null;
  let includeRecentDiff = true;
  const explicitFiles: Array<string> = [];

  const goalWithoutFlags = remainder
    .replace(INLINE_FLAG_PATTERN, (_full, key: string, value?: string) => {
      const normalizedKey = key.toLowerCase();
      if (normalizedKey === "harness" || normalizedKey === "target") {
        targetHarness = normalizeHarnessFlag(value);
      } else if (normalizedKey === "files" && value) {
        for (const item of value.split(",")) {
          if (item.trim().length > 0) explicitFiles.push(item.trim());
        }
      } else if (normalizedKey === "no-diff") {
        includeRecentDiff = false;
      }
      return "";
    })
    .replace(/\s+/g, " ")
    .trim();

  if (goalWithoutFlags.length === 0) {
    return { kind: "missing_goal", raw: trimmed };
  }

  const inlineMentions: Array<string> = [];
  for (const mention of goalWithoutFlags.matchAll(INLINE_FILE_MENTION_PATTERN)) {
    const path = mention[1];
    if (path && (path.includes("/") || path.includes("."))) {
      inlineMentions.push(path);
    }
  }

  return {
    kind: "parsed",
    command: {
      raw: trimmed,
      nextGoal: goalWithoutFlags,
      targetHarness,
      referencedPaths: dedupeStrings([...explicitFiles, ...inlineMentions]),
      includeRecentDiff,
    },
  };
}

/** Builds a clean, wire-ready payload for the server handoff RPC. */
export function buildForkHandoffPayload(input: {
  readonly sourceThreadId: ThreadId;
  readonly command: ParsedForkHandoffCommand;
  readonly targetEnvironmentId?: EnvironmentId | undefined;
  readonly extraReferencedPaths?: ReadonlyArray<string> | undefined;
  readonly rolloverReason?: ForkHandoffRolloverReason | undefined;
}): ForkHandoffRpcPayload {
  const referencedPaths = dedupeStrings([
    ...input.command.referencedPaths,
    ...(input.extraReferencedPaths ?? []),
  ]);

  return {
    sourceThreadId: input.sourceThreadId,
    nextGoal: input.command.nextGoal,
    ...(input.command.targetHarness !== null ? { targetHarness: input.command.targetHarness } : {}),
    ...(input.targetEnvironmentId !== undefined
      ? { targetEnvironmentId: input.targetEnvironmentId }
      : {}),
    referencedPaths,
    includeRecentDiff: input.command.includeRecentDiff,
    rolloverReason: input.rolloverReason ?? "manual_slash",
  };
}

/** Builds a 1-click 150K context rollover payload without requiring manual `/handoff` typing. */
export function buildForkRolloverHandoffPayload(input: {
  readonly sourceThreadId: ThreadId;
  readonly nextGoal: string;
  readonly targetHarness?: TeleportHarnessId | string | null | undefined;
  readonly targetEnvironmentId?: EnvironmentId | undefined;
  readonly referencedPaths?: ReadonlyArray<string> | undefined;
}): ForkHandoffRpcPayload {
  const normalizedGoal = input.nextGoal.trim() || "Continue current task in fresh context window";
  return {
    sourceThreadId: input.sourceThreadId,
    nextGoal: normalizedGoal,
    ...(input.targetHarness ? { targetHarness: input.targetHarness } : {}),
    ...(input.targetEnvironmentId !== undefined
      ? { targetEnvironmentId: input.targetEnvironmentId }
      : {}),
    referencedPaths: dedupeStrings(input.referencedPaths ?? []),
    includeRecentDiff: true,
    rolloverReason: "context_150k_rollover",
  };
}

/** Invokes the server handoff RPC with a pre-built payload. */
export async function invokeForkHandoffRpc(
  invoker: ForkHandoffRpcInvoker,
  environmentId: EnvironmentId,
  payload: ForkHandoffRpcPayload,
): Promise<ForkHandoffRpcResponse> {
  return invoker({
    method: FORK_HANDOFF_RPC_METHOD,
    environmentId,
    payload,
  });
}

/**
 * End-to-end composer helper: parses `/handoff <next goal>`, builds the payload,
 * and invokes the server handoff RPC cleanly.
 */
export async function dispatchForkHandoffSlashCommand(
  rawInput: string,
  context: {
    readonly environmentId: EnvironmentId;
    readonly sourceThreadId: ThreadId;
    readonly targetEnvironmentId?: EnvironmentId | undefined;
    readonly extraReferencedPaths?: ReadonlyArray<string> | undefined;
    readonly invoker: ForkHandoffRpcInvoker;
  },
): Promise<ForkHandoffDispatchResult> {
  const parsed = parseForkHandoffCommand(rawInput);
  if (parsed.kind === "not_handoff") {
    return { status: "not_handoff" };
  }
  if (parsed.kind === "missing_goal") {
    return { status: "invalid", reason: "missing_goal" };
  }

  const payload = buildForkHandoffPayload({
    sourceThreadId: context.sourceThreadId,
    command: parsed.command,
    targetEnvironmentId: context.targetEnvironmentId,
    extraReferencedPaths: context.extraReferencedPaths,
    rolloverReason: "manual_slash",
  });

  try {
    const response = await invokeForkHandoffRpc(context.invoker, context.environmentId, payload);
    return { status: "ok", payload, response };
  } catch (error) {
    return {
      status: "error",
      payload,
      message: error instanceof Error ? error.message : String(error),
    };
  }
}
