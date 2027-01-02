import type * as Electron from "electron";
import * as Effect from "effect/Effect";
// fork-addons:begin
import { DESKTOP_UPDATE_RESTART_MARKER_FILE } from "@t3tools/contracts/desktopBootstrap"; // Fork add-on(upstream-sync)
import * as Cause from "effect/Cause"; // Fork add-on(upstream-sync)
import * as Duration from "effect/Duration"; // Fork add-on(upstream-sync)
import * as FileSystem from "effect/FileSystem"; // Fork add-on(upstream-sync)
import * as Option from "effect/Option"; // Fork add-on(upstream-sync)
import * as Ref from "effect/Ref"; // Fork add-on(upstream-sync)
import * as Result from "effect/Result"; // Fork add-on(upstream-sync)
import { msg } from "gt-i18n"; // Fork add-on(upstream-sync)
import * as DesktopEnvironment from "../app/DesktopEnvironment.ts"; // Fork add-on(upstream-sync)
import { makeComponentLogger } from "../app/DesktopObservability.ts"; // Fork add-on(upstream-sync)
import * as DesktopState from "../app/DesktopState.ts"; // Fork add-on(upstream-sync)
import * as DesktopBackendPool from "../backend/DesktopBackendPool.ts"; // Fork add-on(upstream-sync)
import * as ElectronApp from "../electron/ElectronApp.ts"; // Fork add-on(upstream-sync)
import * as ElectronDialog from "../electron/ElectronDialog.ts"; // Fork add-on(upstream-sync)
import { m } from "../i18n/messages.ts"; // Fork add-on(upstream-sync)
import * as DesktopUpdates from "../updates/DesktopUpdates.ts"; // Fork add-on(upstream-sync)
import * as LocalSourceUpdates from "../updates/LocalSourceUpdates.ts"; // Fork add-on(upstream-sync)
// fork-addons:end

// fork-addons:begin
const SYNC_AND_BUILD_LABEL = msg("Sync & Build (Full Monty)"); // Fork add-on(upstream-sync)
const { logError: logMenuError, logWarning: logMenuWarning } = makeComponentLogger("desktop-menu"); // Fork add-on(upstream-sync)

const showNoticeDialog = (
  // Fork add-on(upstream-sync)
  electronDialog: ElectronDialog.ElectronDialog["Service"], // Fork add-on(upstream-sync)
  options: Omit<Electron.MessageBoxOptions, "buttons">, // Fork add-on(upstream-sync)
) =>
  // Fork add-on(upstream-sync)
  electronDialog // Fork add-on(upstream-sync)
    .showMessageBox({ ...options, buttons: [m(msg("OK"))] }) // Fork add-on(upstream-sync)
    .pipe(Effect.catchCause(() => Effect.void)); // Fork add-on(upstream-sync)

/** Runs local source sync + build from the main process without relying on the renderer. */
const runMenuSyncAndBuild = Effect.fn("desktop.menu.syncAndBuild.run")(function* (
  // Fork add-on(upstream-sync)
  localSourceUpdates: LocalSourceUpdates.LocalSourceUpdates["Service"], // Fork add-on(upstream-sync)
  updates: DesktopUpdates.DesktopUpdates["Service"], // Fork add-on(upstream-sync)
  electronDialog: ElectronDialog.ElectronDialog["Service"], // Fork add-on(upstream-sync)
  electronApp: ElectronApp.ElectronApp["Service"], // Fork add-on(upstream-sync)
  backendPool: Option.Option<DesktopBackendPool.DesktopBackendPool["Service"]>, // Fork add-on(upstream-sync)
  desktopState: Option.Option<DesktopState.DesktopState["Service"]>, // Fork add-on(upstream-sync)
  environment: Option.Option<DesktopEnvironment.DesktopEnvironment["Service"]>, // Fork add-on(upstream-sync)
  fileSystem: Option.Option<FileSystem.FileSystem>, // Fork add-on(upstream-sync)
) {
  // Fork add-on(upstream-sync)
  const checked = yield* updates.check("menu-sync-and-build"); // Fork add-on(upstream-sync)
  let version: string | null = null; // Fork add-on(upstream-sync)
  let pushDetail: string | null = null; // Fork add-on(upstream-sync)
  let usedDesktopUpdates = false; // Fork add-on(upstream-sync)

  if (checked.checked && checked.state.status === "available") {
    // Fork add-on(upstream-sync)
    const downloaded = yield* updates.download; // Fork add-on(upstream-sync)
    if (!downloaded.completed) {
      // Fork add-on(upstream-sync)
      yield* showNoticeDialog(electronDialog, {
        // Fork add-on(upstream-sync)
        type: "error", // Fork add-on(upstream-sync)
        title: m(msg("Sync & Build failed")), // Fork add-on(upstream-sync)
        message: m(msg("Could not complete Sync & Build.")), // Fork add-on(upstream-sync)
        detail: // Fork add-on(upstream-sync)
          downloaded.state.message ?? // Fork add-on(upstream-sync)
          (downloaded.accepted // Fork add-on(upstream-sync)
            ? m(msg("Check desktop logs for details.")) // Fork add-on(upstream-sync)
            : m(msg("Another update action is already running."))), // Fork add-on(upstream-sync)
      }); // Fork add-on(upstream-sync)
      return; // Fork add-on(upstream-sync)
    } // Fork add-on(upstream-sync)
    version = downloaded.state.downloadedVersion ?? downloaded.state.availableVersion; // Fork add-on(upstream-sync)
    usedDesktopUpdates = true; // Fork add-on(upstream-sync)
  } else if (checked.checked && checked.state.status === "error" && checked.state.message) {
    // Fork add-on(upstream-sync)
    yield* showNoticeDialog(electronDialog, {
      // Fork add-on(upstream-sync)
      type: "error", // Fork add-on(upstream-sync)
      title: m(msg("Sync & Build failed")), // Fork add-on(upstream-sync)
      message: m(msg("Could not inspect the source checkout.")), // Fork add-on(upstream-sync)
      detail: checked.state.message, // Fork add-on(upstream-sync)
    }); // Fork add-on(upstream-sync)
    return; // Fork add-on(upstream-sync)
  } else {
    // Fork add-on(upstream-sync)
    // Falls back directly to LocalSourceUpdates when upstream/main is ahead of the nightly tag or DesktopUpdates is unconfigured.
    const built = yield* localSourceUpdates.syncAndBuild.pipe(Effect.result); // Fork add-on(upstream-sync)
    if (Result.isFailure(built)) {
      // Fork add-on(upstream-sync)
      const alreadyCurrent = built.failure.detail.includes("already runs upstream nightly"); // Fork add-on(upstream-sync)
      yield* showNoticeDialog(electronDialog, {
        // Fork add-on(upstream-sync)
        type: alreadyCurrent ? "info" : "error", // Fork add-on(upstream-sync)
        title: alreadyCurrent ? m(msg("Already up to date")) : m(msg("Sync & Build failed")), // Fork add-on(upstream-sync)
        message: alreadyCurrent // Fork add-on(upstream-sync)
          ? m(msg("This build is already up to date.")) // Fork add-on(upstream-sync)
          : m(msg("Could not complete Sync & Build.")), // Fork add-on(upstream-sync)
        detail: alreadyCurrent ? built.failure.detail : built.failure.message, // Fork add-on(upstream-sync)
      }); // Fork add-on(upstream-sync)
      return; // Fork add-on(upstream-sync)
    } // Fork add-on(upstream-sync)
    version = built.success.version; // Fork add-on(upstream-sync)
    pushDetail = built.success.push.pushed // Fork add-on(upstream-sync)
      ? m(msg("Changes were pushed to origin.")) // Fork add-on(upstream-sync)
      : m(msg`Push to origin was skipped: ${{ reason: built.success.push.reason }}`); // Fork add-on(upstream-sync)
  } // Fork add-on(upstream-sync)

  const prompt = yield* electronDialog // Fork add-on(upstream-sync)
    .showMessageBox({
      // Fork add-on(upstream-sync)
      type: "info", // Fork add-on(upstream-sync)
      title: m(msg("Sync & Build complete")), // Fork add-on(upstream-sync)
      message: // Fork add-on(upstream-sync)
        version === null // Fork add-on(upstream-sync)
          ? m(msg("A new local build of T3 Code is ready to install.")) // Fork add-on(upstream-sync)
          : m(msg`T3 Code ${{ version }} is ready to install.`), // Fork add-on(upstream-sync)
      detail: [
        // Fork add-on(upstream-sync)
        ...(pushDetail ? [pushDetail] : []), // Fork add-on(upstream-sync)
        m(msg("Restart now to install the new build? Any running tasks will be interrupted.")), // Fork add-on(upstream-sync)
      ].join("\n\n"), // Fork add-on(upstream-sync)
      buttons: [m(msg("Restart & Install")), m(msg("Later"))], // Fork add-on(upstream-sync)
      defaultId: 0, // Fork add-on(upstream-sync)
      cancelId: 1, // Fork add-on(upstream-sync)
    }) // Fork add-on(upstream-sync)
    .pipe(Effect.result); // Fork add-on(upstream-sync)
  if (Result.isFailure(prompt) || prompt.success.response !== 0) return; // Fork add-on(upstream-sync)

  if (usedDesktopUpdates) {
    // Fork add-on(upstream-sync)
    const installed = yield* updates.install; // Fork add-on(upstream-sync)
    if (installed.accepted) return; // Fork add-on(upstream-sync)
    if (installed.state.message) {
      // Fork add-on(upstream-sync)
      yield* showNoticeDialog(electronDialog, {
        // Fork add-on(upstream-sync)
        type: "info", // Fork add-on(upstream-sync)
        title: m(msg("Install pending")), // Fork add-on(upstream-sync)
        message: m(msg("Restart was deferred.")), // Fork add-on(upstream-sync)
        detail: installed.state.message, // Fork add-on(upstream-sync)
      }); // Fork add-on(upstream-sync)
      return; // Fork add-on(upstream-sync)
    } // Fork add-on(upstream-sync)
  } // Fork add-on(upstream-sync)

  if (Option.isSome(desktopState) && (yield* Ref.get(desktopState.value.quitting))) return; // Fork add-on(upstream-sync)
  if (Option.isSome(desktopState)) {
    // Fork add-on(upstream-sync)
    yield* Ref.set(desktopState.value.quitting, true); // Fork add-on(upstream-sync)
  } // Fork add-on(upstream-sync)

  const updateRestartMarkerPath = // Fork add-on(upstream-sync)
    Option.isSome(environment) && Option.isSome(fileSystem) // Fork add-on(upstream-sync)
      ? environment.value.path.join(
          // Fork add-on(upstream-sync)
          environment.value.baseDir, // Fork add-on(upstream-sync)
          "runtime", // Fork add-on(upstream-sync)
          DESKTOP_UPDATE_RESTART_MARKER_FILE, // Fork add-on(upstream-sync)
        ) // Fork add-on(upstream-sync)
      : null; // Fork add-on(upstream-sync)
  const resetQuittingAndMarker = Effect.gen(function* () {
    // Fork add-on(upstream-sync)
    if (Option.isSome(desktopState)) {
      // Fork add-on(upstream-sync)
      yield* Ref.set(desktopState.value.quitting, false); // Fork add-on(upstream-sync)
    } // Fork add-on(upstream-sync)
    if (updateRestartMarkerPath !== null && Option.isSome(fileSystem)) {
      // Fork add-on(upstream-sync)
      yield* fileSystem.value // Fork add-on(upstream-sync)
        .remove(updateRestartMarkerPath, { force: true }) // Fork add-on(upstream-sync)
        .pipe(Effect.ignore); // Fork add-on(upstream-sync)
    } // Fork add-on(upstream-sync)
  }); // Fork add-on(upstream-sync)

  if (updateRestartMarkerPath !== null && Option.isSome(environment) && Option.isSome(fileSystem)) {
    // Fork add-on(upstream-sync)
    const markerDir = environment.value.path.join(environment.value.baseDir, "runtime"); // Fork add-on(upstream-sync)
    yield* fileSystem.value // Fork add-on(upstream-sync)
      .makeDirectory(markerDir, { recursive: true }) // Fork add-on(upstream-sync)
      .pipe(
        // Fork add-on(upstream-sync)
        Effect.andThen(fileSystem.value.writeFileString(updateRestartMarkerPath, "")), // Fork add-on(upstream-sync)
        Effect.catch(
          (error) =>
            // Fork add-on(upstream-sync)
            logMenuWarning("Could not write the update restart marker.", { errorTag: error._tag }), // Fork add-on(upstream-sync)
        ), // Fork add-on(upstream-sync)
      ); // Fork add-on(upstream-sync)
  } // Fork add-on(upstream-sync)
  if (Option.isSome(backendPool)) {
    // Fork add-on(upstream-sync)
    const instances = yield* backendPool.value.list; // Fork add-on(upstream-sync)
    yield* Effect.forEach(
      // Fork add-on(upstream-sync)
      instances, // Fork add-on(upstream-sync)
      (instance) => instance.stop({ timeout: Duration.seconds(5) }), // Fork add-on(upstream-sync)
      { concurrency: "unbounded" }, // Fork add-on(upstream-sync)
    ).pipe(Effect.ignoreCause); // Fork add-on(upstream-sync)
  } // Fork add-on(upstream-sync)
  const installed = yield* localSourceUpdates // Fork add-on(upstream-sync)
    .withRecoveryLock(localSourceUpdates.install) // Fork add-on(upstream-sync)
    .pipe(
      Effect.onInterrupt(() => resetQuittingAndMarker),
      Effect.result,
    ); // Fork add-on(upstream-sync)
  if (Result.isFailure(installed)) {
    // Fork add-on(upstream-sync)
    yield* resetQuittingAndMarker; // Fork add-on(upstream-sync)
    if (Option.isSome(backendPool)) {
      // Fork add-on(upstream-sync)
      const instances = yield* backendPool.value.list; // Fork add-on(upstream-sync)
      yield* Effect.forEach(instances, (instance) => instance.start, {
        // Fork add-on(upstream-sync)
        concurrency: "unbounded", // Fork add-on(upstream-sync)
        discard: true, // Fork add-on(upstream-sync)
      }).pipe(Effect.ignoreCause); // Fork add-on(upstream-sync)
    } // Fork add-on(upstream-sync)
    yield* showNoticeDialog(electronDialog, {
      // Fork add-on(upstream-sync)
      type: "error", // Fork add-on(upstream-sync)
      title: m(msg("Install failed")), // Fork add-on(upstream-sync)
      message: m(msg("Could not install the built update.")), // Fork add-on(upstream-sync)
      detail: installed.failure.message, // Fork add-on(upstream-sync)
    }); // Fork add-on(upstream-sync)
    return; // Fork add-on(upstream-sync)
  } // Fork add-on(upstream-sync)
  yield* electronApp.quit; // Fork add-on(upstream-sync)
}); // Fork add-on(upstream-sync)

const makeSyncAndBuildMenuItem = Effect.gen(function* () {
  // Fork add-on(upstream-sync)
  const updates = yield* DesktopUpdates.DesktopUpdates; // Fork add-on(upstream-sync)
  const electronApp = yield* ElectronApp.ElectronApp; // Fork add-on(upstream-sync)
  const electronDialog = yield* ElectronDialog.ElectronDialog; // Fork add-on(upstream-sync)
  const localSourceUpdates = yield* Effect.serviceOption(LocalSourceUpdates.LocalSourceUpdates); // Fork add-on(upstream-sync)
  const backendPool = yield* Effect.serviceOption(DesktopBackendPool.DesktopBackendPool); // Fork add-on(upstream-sync)
  const desktopState = yield* Effect.serviceOption(DesktopState.DesktopState); // Fork add-on(upstream-sync)
  const environment = yield* Effect.serviceOption(DesktopEnvironment.DesktopEnvironment); // Fork add-on(upstream-sync)
  const fileSystem = yield* Effect.serviceOption(FileSystem.FileSystem); // Fork add-on(upstream-sync)
  const runFork = Effect.runForkWith(yield* Effect.context<never>()); // Fork add-on(upstream-sync)
  const runningRef = yield* Ref.make(false); // Fork add-on(upstream-sync)

  const handleClick = Effect.fn("desktop.menu.handleSyncAndBuildClick")(function* () {
    // Fork add-on(upstream-sync)
    if (Option.isNone(localSourceUpdates) || !(yield* localSourceUpdates.value.enabled)) {
      // Fork add-on(upstream-sync)
      yield* showNoticeDialog(electronDialog, {
        // Fork add-on(upstream-sync)
        type: "info", // Fork add-on(upstream-sync)
        title: m(SYNC_AND_BUILD_LABEL), // Fork add-on(upstream-sync)
        message: m(msg("Sync & Build is unavailable.")), // Fork add-on(upstream-sync)
        detail: m(
          // Fork add-on(upstream-sync)
          msg(
            // Fork add-on(upstream-sync)
            "Local source updates are only available in packaged macOS builds linked to a source checkout.", // Fork add-on(upstream-sync)
          ), // Fork add-on(upstream-sync)
        ), // Fork add-on(upstream-sync)
      }); // Fork add-on(upstream-sync)
      return; // Fork add-on(upstream-sync)
    } // Fork add-on(upstream-sync)

    const busy = yield* updates.isActionActive; // Fork add-on(upstream-sync)
    const acquired = busy // Fork add-on(upstream-sync)
      ? false // Fork add-on(upstream-sync)
      : yield* Ref.modify(runningRef, (running) => (running ? [false, true] : [true, true])); // Fork add-on(upstream-sync)
    if (!acquired) {
      // Fork add-on(upstream-sync)
      yield* showNoticeDialog(electronDialog, {
        // Fork add-on(upstream-sync)
        type: "info", // Fork add-on(upstream-sync)
        title: m(SYNC_AND_BUILD_LABEL), // Fork add-on(upstream-sync)
        message: m(msg("Sync & Build is already running.")), // Fork add-on(upstream-sync)
        detail: m(
          // Fork add-on(upstream-sync)
          msg("Wait for the active update or build to finish before starting another one."), // Fork add-on(upstream-sync)
        ), // Fork add-on(upstream-sync)
      }); // Fork add-on(upstream-sync)
      return; // Fork add-on(upstream-sync)
    } // Fork add-on(upstream-sync)

    runFork(
      // Fork add-on(upstream-sync)
      runMenuSyncAndBuild(
        // Fork add-on(upstream-sync)
        localSourceUpdates.value, // Fork add-on(upstream-sync)
        updates, // Fork add-on(upstream-sync)
        electronDialog, // Fork add-on(upstream-sync)
        electronApp, // Fork add-on(upstream-sync)
        backendPool, // Fork add-on(upstream-sync)
        desktopState, // Fork add-on(upstream-sync)
        environment, // Fork add-on(upstream-sync)
        fileSystem, // Fork add-on(upstream-sync)
      ).pipe(
        // Fork add-on(upstream-sync)
        Effect.catchCauseIf(
          // Fork add-on(upstream-sync)
          (cause) => !Cause.hasInterruptsOnly(cause), // Fork add-on(upstream-sync)
          (cause) =>
            // Fork add-on(upstream-sync)
            logMenuError("Desktop menu Sync & Build failed unexpectedly.", { cause }).pipe(
              // Fork add-on(upstream-sync)
              Effect.andThen(
                // Fork add-on(upstream-sync)
                showNoticeDialog(electronDialog, {
                  // Fork add-on(upstream-sync)
                  type: "error", // Fork add-on(upstream-sync)
                  title: m(msg("Sync & Build failed")), // Fork add-on(upstream-sync)
                  message: m(msg("Sync & Build stopped unexpectedly.")), // Fork add-on(upstream-sync)
                  detail: Cause.pretty(cause), // Fork add-on(upstream-sync)
                }), // Fork add-on(upstream-sync)
              ), // Fork add-on(upstream-sync)
            ), // Fork add-on(upstream-sync)
        ), // Fork add-on(upstream-sync)
        Effect.ensuring(Ref.set(runningRef, false)), // Fork add-on(upstream-sync)
      ), // Fork add-on(upstream-sync)
    ); // Fork add-on(upstream-sync)

    const repoPath = Option.getOrUndefined(localSourceUpdates.value.repositoryPath); // Fork add-on(upstream-sync)
    yield* showNoticeDialog(electronDialog, {
      // Fork add-on(upstream-sync)
      type: "info", // Fork add-on(upstream-sync)
      title: m(SYNC_AND_BUILD_LABEL), // Fork add-on(upstream-sync)
      message: m(msg("Sync & Build started.")), // Fork add-on(upstream-sync)
      detail: repoPath // Fork add-on(upstream-sync)
        ? m(
            // Fork add-on(upstream-sync)
            msg`Merging upstream and building from ${{ repoPath }}. A dialog will appear when it finishes or fails.`, // Fork add-on(upstream-sync)
          ) // Fork add-on(upstream-sync)
        : m(
            // Fork add-on(upstream-sync)
            msg(
              // Fork add-on(upstream-sync)
              "Merging upstream and building the local source checkout. A dialog will appear when it finishes or fails.", // Fork add-on(upstream-sync)
            ), // Fork add-on(upstream-sync)
          ), // Fork add-on(upstream-sync)
    }); // Fork add-on(upstream-sync)
  }); // Fork add-on(upstream-sync)

  return {
    // Fork add-on(upstream-sync)
    get label() {
      // Fork add-on(upstream-sync)
      return m(SYNC_AND_BUILD_LABEL); // Fork add-on(upstream-sync)
    }, // Fork add-on(upstream-sync)
    click: () => {
      // Fork add-on(upstream-sync)
      runFork(handleClick()); // Fork add-on(upstream-sync)
    }, // Fork add-on(upstream-sync)
  } satisfies Electron.MenuItemConstructorOptions; // Fork add-on(upstream-sync)
}); // Fork add-on(upstream-sync)
// fork-addons:end

/** Native macOS App menu items contributed by fork add-ons. */
export const makeAppMenuItems = Effect.gen(function* () {
  const items: Electron.MenuItemConstructorOptions[] = [];
  yield* Effect.void;
  // fork-addons:begin
  items.push(yield* makeSyncAndBuildMenuItem); // Fork add-on(upstream-sync)
  // fork-addons:end
  return items as ReadonlyArray<Electron.MenuItemConstructorOptions>;
});
