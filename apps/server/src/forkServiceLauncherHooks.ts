// Fork add-on(host-releases): thin facade wrapping serviceLauncherHooks.ts so serviceLauncher.ts keeps 1-line call sites.
import type {
  PendingServiceUpdate,
  ServiceLauncherContext,
  ServiceState,
} from "./cloud/serviceProtocol.ts";
import * as BaseHooks from "./serviceLauncherHooks.ts";

export { isServiceUpdateTarget } from "./serviceLauncherHooks.ts";
export const onRecoveryCleanupError = BaseHooks.logAndRethrowRecoveryCleanupFailure;

export function waitBeforeMainRecovery(
  baseDir: string,
  statePath: string,
  output: number | undefined,
  logFile: string | undefined,
  readStateContents: (statePath: string) => Promise<string | undefined>,
): Promise<boolean> {
  return BaseHooks.waitBeforeMainRecovery({
    baseDir,
    statePath,
    output,
    logFile,
    readStateContents,
  });
}

export interface ForkServiceLauncherDeps<Probe> {
  readonly baseDir: string;
  readonly environment: Readonly<NodeJS.ProcessEnv>;
  readonly serviceUnit?: { readonly path: string } | undefined;
  readonly backupSpaceProbe?: Probe | undefined;
  readonly log: (line: string) => void;
  readonly runtimeEntryPath: (version: string) => string;
  readonly getState: () => ServiceState;
  readonly setState: (next: ServiceState) => void;
  readonly readState: () => Promise<ServiceState>;
  readonly stateDirOwned: () => Promise<boolean>;
  readonly onStateDirOwned: () => Promise<void>;
  readonly onResumeAfterUpdate: (state: ServiceState) => Promise<void>;
  readonly backupDatabaseOnce: (
    baseDir: string,
    pending: PendingServiceUpdate,
    signal: AbortSignal,
  ) => Promise<void>;
  readonly databaseBackupBlocker: (
    baseDir: string,
    dbPath: string,
    probe: Probe | undefined,
    signal: AbortSignal,
  ) => Promise<string | undefined>;
  readonly startOnlineDatabaseBackup: (
    baseDir: string,
    pending: PendingServiceUpdate,
    signal: AbortSignal,
    log: (line: string) => void,
    probe: Probe | undefined,
  ) => Promise<(() => Promise<void>) | undefined>;
}

export interface ForkServiceLauncherFacade {
  readonly waitBeforeRunStart: (signal: AbortSignal) => Promise<void>;
  readonly backupDatabase: (pending: PendingServiceUpdate, signal: AbortSignal) => Promise<void>;
  readonly spawnChild: (
    version: string,
    spawnArguments: { readonly command: string; readonly args: ReadonlyArray<string> },
    context: ServiceLauncherContext,
    output: number | undefined,
    appendStdout: boolean,
    appendStderr: boolean,
  ) => ReturnType<BaseHooks.LauncherForkHooks["spawnChild"]>;
  readonly checkBackupBlocker: (
    message: { readonly targetVersion: string; readonly dbPath: string },
    receivedAt: number,
    budgetMs: number,
  ) => Promise<string | undefined>;
  readonly startOnlineBackup: (
    pending: PendingServiceUpdate,
    signal: AbortSignal,
  ) => Promise<(() => Promise<void>) | undefined>;
  readonly handleActiveExit: (
    version: string,
    exitCode: number | null,
    exitSignal: NodeJS.Signals | null,
    stopSignal: AbortSignal,
  ) => Promise<boolean>;
}

const facadeByLauncher = new WeakMap<object, ForkServiceLauncherFacade>();

export function attach<Probe>(
  launcher: object,
  deps: ForkServiceLauncherDeps<Probe>,
): ForkServiceLauncherFacade {
  const base = BaseHooks.attach(launcher, {
    baseDir: deps.baseDir,
    environment: deps.environment,
    serviceUnit: deps.serviceUnit,
    log: deps.log,
    runtimeEntryPath: deps.runtimeEntryPath,
    getState: deps.getState,
    setState: deps.setState,
    readState: deps.readState,
    stateDirOwned: deps.stateDirOwned,
    onStateDirOwned: deps.onStateDirOwned,
    onResumeAfterUpdate: deps.onResumeAfterUpdate,
  });
  const facade: ForkServiceLauncherFacade = {
    waitBeforeRunStart: (signal) => base.waitBeforeRunStart(signal),
    backupDatabase: (pending, signal) =>
      base.backupDatabaseIfNeeded(pending, signal, () =>
        deps.backupDatabaseOnce(deps.baseDir, pending, signal),
      ),
    spawnChild: (version, spawnArguments, context, output, appendStdout, appendStderr) =>
      base.spawnChild(version, spawnArguments, context, { output, appendStdout, appendStderr }),
    checkBackupBlocker: (message, receivedAt, budgetMs) =>
      base.checkBackupBlocker(
        message.targetVersion,
        message.dbPath,
        budgetMs - (performance.now() - receivedAt),
        () =>
          deps.databaseBackupBlocker(
            deps.baseDir,
            message.dbPath,
            deps.backupSpaceProbe,
            AbortSignal.timeout(
              Math.max(0, Math.ceil(budgetMs - (performance.now() - receivedAt))),
            ),
          ),
      ),
    startOnlineBackup: (pending, signal) =>
      base.startOnlineBackupIfNeeded(pending, () =>
        deps
          .startOnlineDatabaseBackup(deps.baseDir, pending, signal, deps.log, deps.backupSpaceProbe)
          .catch(() => undefined),
      ),
    handleActiveExit: (version, exitCode, exitSignal, stopSignal) =>
      base.handleActiveExit(version, exitCode, exitSignal, stopSignal),
  };
  facadeByLauncher.set(launcher, facade);
  return facade;
}

export function of(launcher: object): ForkServiceLauncherFacade {
  const facade = facadeByLauncher.get(launcher);
  if (facade === undefined) {
    throw new Error("Launcher fork hooks were not attached.");
  }
  return facade;
}
