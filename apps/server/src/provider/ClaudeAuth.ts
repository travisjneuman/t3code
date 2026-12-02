// Fork add-on(fleet-sign-in): Claude Code sign-in from Settings, so every host can be renewed from one page.
import {
  ProviderSetupError,
  type ProviderInstanceId,
  type ServerProvider,
} from "@t3tools/contracts";
import * as ProviderAuthFlow from "@t3tools/provider-core/server/providerAuthFlow";
import { spawnAndCollect } from "@t3tools/provider-core/server/snapshotProbe";
import { resolveSpawnCommand } from "@t3tools/shared/shell";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

const CODE_FIELD = "code";
const SIGN_IN_HOSTS: ReadonlySet<string> = new Set([
  "claude.ai",
  "claude.com",
  "platform.claude.com",
  "console.anthropic.com",
]);
// Claude's code is `<code>#<state>` in URL-safe characters.
const CODE_PATTERN = /^[A-Za-z0-9._~#-]{8,2048}$/;
// Any of these replaces the saved login, so signing in from T3 would change nothing.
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

const signInUrlFrom = (line: string): string | undefined => {
  for (const candidate of line.match(/https:\/\/\S+/g) ?? []) {
    const url = URL.parse(candidate);
    if (
      url?.protocol === "https:" &&
      SIGN_IN_HOSTS.has(url.hostname) &&
      url.pathname.includes("/oauth/authorize")
    )
      return url.href;
  }
  return undefined;
};

export const makeClaudeSignIn = Effect.fn("ClaudeAuth.make")(function* (options: {
  readonly instanceId: ProviderInstanceId;
  readonly binaryPath: string;
  /** The exact environment sessions run with: its literal CLAUDE_CONFIG_DIR names the macOS Keychain login. */
  readonly environment: NodeJS.ProcessEnv;
  readonly configDir: string;
  readonly cwd: string;
  readonly usageAccess: Effect.Effect<boolean>;
  readonly onSignedIn: Effect.Effect<void>;
}) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const authorizationUrl = yield* Ref.make<
    { readonly flowId: string; readonly url: string } | undefined
  >(undefined);
  const expiry = yield* Ref.make<
    { readonly at: number; readonly value: string | undefined } | undefined
  >(undefined);
  const failed = (operation: string, detail: string) =>
    new ProviderSetupError({ instanceId: options.instanceId, operation, detail });
  // Without a display the CLI prints the link instead of opening a browser on this host.
  const { DISPLAY: _display, WAYLAND_DISPLAY: _wayland, ...loginEnvironment } = options.environment;
  const overriddenByEnvironment = LOGIN_OVERRIDE_VARIABLES.some(
    (name) => (options.environment[name]?.trim() ?? "").length > 0,
  );

  const flow = yield* ProviderAuthFlow.make({
    instanceId: options.instanceId,
    credentialBinding: { owner: "provider", key: `claude:login:${options.configDir}` },
    keepSessionsDuringSignIn: true,
    methods: Effect.succeed([
      { id: "claude", name: "Sign in with Claude", description: null, type: "agent" as const },
    ]),
    authenticate: (_methodId, context) =>
      Effect.gen(function* () {
        const resolved = yield* resolveSpawnCommand(options.binaryPath, ["auth", "login"], {
          env: loginEnvironment,
        });
        const child = yield* spawner
          .spawn(
            ChildProcess.make(resolved.command, resolved.args, {
              cwd: options.cwd,
              env: loginEnvironment,
              extendEnv: false,
              shell: resolved.shell,
            }),
          )
          .pipe(Effect.mapError(() => failed("start", "Could not start Claude Code sign-in.")));
        const code = yield* Deferred.make<string>();
        yield* Stream.fromEffect(Deferred.await(code)).pipe(
          Stream.map((value) => `${value}\n`),
          Stream.encodeText,
          Stream.run(child.stdin),
          Effect.ignore,
          Effect.forkScoped,
        );
        // Stderr and every other stdout line can hold account details, so only the link is read.
        yield* Stream.runDrain(child.stderr).pipe(Effect.ignore, Effect.forkScoped);
        const shown = yield* Deferred.make<void>();
        const reader = yield* child.stdout.pipe(
          Stream.decodeText(),
          Stream.splitLines,
          Stream.runForEach((line) =>
            Effect.gen(function* () {
              if (yield* Deferred.isDone(shown)) return;
              const url = signInUrlFrom(line);
              if (!url) return;
              yield* Ref.set(authorizationUrl, { flowId: context.flowId, url });
              yield* Deferred.succeed(shown, undefined);
              yield* context.setInteraction(
                {
                  type: "credentials",
                  id: context.flowId,
                  fields: [{ name: CODE_FIELD, label: "Code from the Claude page", secret: true }],
                },
                (response) =>
                  Effect.gen(function* () {
                    const value =
                      response.type === "credentials"
                        ? (response.values[CODE_FIELD]?.trim() ?? "")
                        : "";
                    if (!CODE_PATTERN.test(value))
                      return yield* failed(
                        "respond",
                        "That doesn't look like a Claude sign-in code. Copy the whole code and paste it again.",
                      );
                    yield* Deferred.succeed(code, value);
                    yield* context.verifying;
                  }),
              );
            }),
          ),
          Effect.forkScoped,
        );
        yield* Fiber.join(reader).pipe(
          Effect.mapError(() => failed("start", "Claude Code sign-in stopped unexpectedly.")),
        );
        const exitCode = yield* child.exitCode.pipe(
          Effect.mapError(() => failed("start", "Claude Code sign-in stopped unexpectedly.")),
        );
        if (!(yield* Deferred.isDone(shown)))
          return yield* failed(
            "start",
            "Claude Code did not show a sign-in link. Update Claude Code and try again.",
          );
        if (Number(exitCode) !== 0)
          return yield* failed("start", "Claude did not accept that sign-in. Start again.");
        yield* Ref.set(expiry, undefined);
        yield* options.onSignedIn;
      }).pipe(Effect.ensuring(Ref.set(authorizationUrl, undefined))),
    logout: Effect.fail(
      failed(
        "logout",
        "Sign out of Claude Code in a terminal on this machine with `claude auth logout`.",
      ),
    ),
  });

  // The flow only publishes links for browser interactions; this one pairs a link with a code box.
  const controller: typeof flow = {
    ...flow,
    subscribe: (owner) =>
      flow.subscribe(owner).pipe(
        Stream.mapEffect((state) =>
          Ref.get(authorizationUrl).pipe(
            Effect.map((link) =>
              link &&
              state.phase === "waiting" &&
              state.flowId === link.flowId &&
              state.interaction?.type === "credentials"
                ? { ...state, authorizationUrl: link.url }
                : state,
            ),
          ),
        ),
      ),
  };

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
      return {
        ...provider,
        setup: {
          canInstall: provider.setup?.canInstall ?? false,
          ...(provider.setup?.documentationUrl
            ? { documentationUrl: provider.setup.documentationUrl }
            : {}),
          canAuthenticate: provider.enabled && provider.installed && !overridden,
        },
        auth: {
          ...provider.auth,
          canLogout: false,
          ...(loginExpiresAt ? { loginExpiresAt } : {}),
        },
      };
    });

  return { controller, decorate };
});
