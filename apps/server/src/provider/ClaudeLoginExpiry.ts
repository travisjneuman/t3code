// Fork add-on(fleet-sign-in): reports when the Claude Code login ends, so lapses show before a session fails.
import type { ServerProvider } from "@t3tools/contracts/server";
import { spawnAndCollect } from "@t3tools/provider-core/server/snapshotProbe";
import { resolveSpawnCommand } from "@t3tools/shared/shell";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

// Any of these replaces the saved login, so its end date says nothing about the sessions.
const LOGIN_OVERRIDE_VARIABLES = [
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "CLAUDE_CODE_OAUTH_TOKEN",
  "CLAUDE_CODE_USE_BEDROCK",
  "CLAUDE_CODE_USE_VERTEX",
  "CLAUDE_CODE_USE_FOUNDRY",
] as const;
const OVERRIDE_AUTH_TYPES: ReadonlySet<string> = new Set(["apiKey", "bedrock", "customEndpoint"]);
const EXPIRY_TTL_MS = 60 * 60 * 1000;

export const makeClaudeLoginExpiry = Effect.fn("ClaudeLoginExpiry.make")(function* (options: {
  readonly binaryPath: string;
  /** The exact environment sessions run with: its literal CLAUDE_CONFIG_DIR names the macOS Keychain login. */
  readonly environment: NodeJS.ProcessEnv;
  readonly cwd: string;
  readonly usageAccess: Effect.Effect<boolean>;
}) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const expiry = yield* Ref.make<
    { readonly at: number; readonly value: string | undefined } | undefined
  >(undefined);
  const overriddenByEnvironment = LOGIN_OVERRIDE_VARIABLES.some(
    (name) => (options.environment[name]?.trim() ?? "").length > 0,
  );

  // `claude auth status` reports when the login itself ends, which a token refresh can't move.
  const readLoginExpiresAt = Effect.gen(function* () {
    if (!(yield* options.usageAccess)) return undefined;
    const now = yield* Clock.currentTimeMillis;
    const cached = yield* Ref.get(expiry);
    if (cached && now - cached.at < EXPIRY_TTL_MS) return cached.value;
    const resolved = yield* resolveSpawnCommand(options.binaryPath, ["auth", "status", "--json"], {
      env: options.environment,
    });
    const result = yield* spawnAndCollect(
      options.binaryPath,
      ChildProcess.make(resolved.command, resolved.args, {
        cwd: options.cwd,
        env: options.environment,
        shell: resolved.shell,
      }),
    );
    const parsed: unknown = JSON.parse(result.stdout);
    const raw =
      parsed !== null && typeof parsed === "object" && "loginExpiresAt" in parsed
        ? parsed.loginExpiresAt
        : undefined;
    const value =
      typeof raw === "string" && Number.isFinite(Date.parse(raw))
        ? new Date(raw).toISOString()
        : undefined;
    yield* Ref.set(expiry, { at: now, value });
    return value;
  }).pipe(
    Effect.timeout("10 seconds"),
    Effect.catchCause(() => Effect.succeed(undefined)),
    Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
  );

  const decorate = (provider: ServerProvider): Effect.Effect<ServerProvider> =>
    Effect.gen(function* () {
      const overridden =
        overriddenByEnvironment || OVERRIDE_AUTH_TYPES.has(provider.auth.type ?? "");
      const loginExpiresAt =
        provider.auth.status === "authenticated" && !overridden
          ? yield* readLoginExpiresAt
          : undefined;
      return loginExpiresAt ? { ...provider, auth: { ...provider.auth, loginExpiresAt } } : provider;
    });

  // A new sign-in ends at a new time.
  return { decorate, reset: Ref.set(expiry, undefined) };
});
