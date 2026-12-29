/**
 * Runs `thread/unarchive` or `thread/delete` via a short-lived `codex app-server`
 * without touching Codex rollout files directly. Fork add-on.
 * @module external-sessions/codexNativeArchive
 */
import * as NodeOS from "node:os";

import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import { withCodexAppServerClient } from "../provider/CodexProvider.ts";
import { resolveCodexLaunchArgs } from "../provider/codexLaunchArgs.ts";
import { mergeProviderInstanceEnvironment } from "@t3tools/provider-core/server/instanceEnvironment";
import * as ServerSettings from "../serverSettings.ts";
import { codexInstanceHome, enabledInstancesOf } from "./continueExternalSession.ts";

const REQUEST_TIMEOUT = "20 seconds";

export type CodexArchiveMethod = "thread/unarchive" | "thread/delete";

export const make = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const hostEnvironment = yield* HostProcess.Environment;
  const homeDirectory = yield* HostProcess.HomeDirectory;
  const platform = yield* HostProcess.Platform;

  const realPath = (target: string) =>
    fileSystem.realPath(target).pipe(Effect.orElseSucceed(() => path.resolve(target)));

  /**
   * The listing reads `~/.codex`, so the session belongs to the enabled
   * instance (built-in first) whose shared home is that directory. Launched
   * the way CodexDriver launches its own app-server for that instance.
   */
  const findInstance = Effect.gen(function* () {
    const settings = yield* serverSettings.getSettings;
    const listedHome = yield* realPath(path.join(NodeOS.homedir(), ".codex"));
    for (const { config: instance } of enabledInstancesOf(settings, "codex")) {
      const codex = yield* codexInstanceHome(instance, hostEnvironment);
      // A managed instance runs its own Codex install and home.
      if (codex === null || codex.settings.setupMode === "managed") continue;
      if ((yield* realPath(codex.layout.sharedHomePath)) !== listedHome) continue;
      const environment = yield* mergeProviderInstanceEnvironment(
        instance.environment,
        hostEnvironment,
      ).pipe(
        Effect.provideService(HostProcess.HomeDirectory, homeDirectory),
        Effect.provideService(HostProcess.Platform, platform),
      );
      return {
        binaryPath: expandHomePath(codex.settings.binaryPath, homeDirectory),
        homePath: codex.layout.effectiveHomePath ?? "",
        launchArgs: resolveCodexLaunchArgs(codex.settings.launchArgs, environment),
        environment,
      };
    }
    return null;
  }).pipe(Effect.provideService(Path.Path, path));

  /**
   * Runs the request; returns why it could not, or null when Codex did it.
   * Never fails: the T3 side of an unarchive does not depend on Codex, and a
   * delete reports the reason instead.
   */
  const run = Effect.fn("CodexNativeArchive.run")(
    function* (method: CodexArchiveMethod, threadId: string) {
      const instance = yield* findInstance;
      if (instance === null) return "no enabled Codex provider in T3 uses ~/.codex.";
      yield* Effect.scoped(
        Effect.gen(function* () {
          const { client } = yield* withCodexAppServerClient({
            ...instance,
            // Thread-level request; any directory serves.
            cwd: NodeOS.homedir(),
          });
          yield* client.request(method, { threadId });
        }),
      ).pipe(Effect.timeout(REQUEST_TIMEOUT));
      return null;
    },
    (effect, method, threadId) =>
      effect.pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.catchCause((cause) => {
          const error = Cause.squash(cause);
          const reason = error instanceof Error ? error.message : String(error);
          return Effect.logWarning("Codex native archive failed", { method, threadId, cause }).pipe(
            Effect.as(reason.length > 0 ? reason : "Codex reported an error."),
          );
        }),
      ),
  );

  return { run };
});
