# Fork host builds and updates

Fleet builds are optional and stay off when `~/.config/t3code-fork/hosts.json` is absent; desktop
source updates still work without a fleet. With that private inventory present and local source
updates enabled, **Sync & Build** starts the Mac app build and the configured Windows and Linux
hosts' server staging in parallel for the same commit, before the new Mac app is installed. By
default every configured host builds its own native server in its own checkout; a Windows host may
optionally opt in with `archiveFrom` to receive a verified build archive from another configured
Windows host over host-to-host SFTP. Ordinary repository pushes, pulls, commits, startup and
reconnects do not start a build. No hosted build, GitHub release, or tag is part of this workflow,
and no archive transfer occurs unless `archiveFrom` is explicitly configured. Every push goes to the
fork's `origin`; nothing here pushes to or opens pull requests against upstream `pingdotgg/t3code`.

Two add-ons share this flow. `host-releases` (distribution) is the part in the app: the desktop
publisher that starts and watches host builds, the web auto-update that activates them, the fork's
release source and HTTPS mirror checks, server release facts and runtime retention. `tjn-fleet`
(personal) is the owner's scripts it runs: `scripts/tjn-hosts.ts`, `scripts/lib/tjn-hosts/` and
`scripts/tjn-build-host-archive.ts`. Without a host inventory the publisher stays off, and the
scripts are of no use to anyone else.

## Private host configuration

Keep the inventory outside the repository at `~/.config/t3code-fork/hosts.json`. Never commit host
identities, connection details, credentials, or local paths. Each entry under `hosts` needs its SSH
alias, operating system, canonical checkout, T3 home, separate build cache, Node argv prefix,
environment, login-shell setting, and service definition. Use absolute paths and keep each host cache
separate from its checkout and T3 home.

The version 1 inventory accepts an optional top-level `repository` string in GitHub `owner/name`
form. If omitted, the coordinator resolves it once from the Mac checkout's `origin` fetch URL.
HTTPS, `git@github.com:owner/name.git`, and `ssh://git@github.com/owner/name.git` origins are supported.
The Mac checkout's origin fetch and push URLs must both identify that repository; each host's origin
must identify it too. Legacy release downloads and service release-base matching use the same
resolved repository. The expected upstream remains `pingdotgg/t3code`.

The desktop app checks for the inventory once at startup; restart it after creating or removing
the file.

Older inventories may still contain `buildHosts` or `stageFrom`. The local build flow ignores both:
by default every configured host builds its own native server in its own checkout. Remove those
legacy fields from the private inventory when convenient; the command does not require a config
migration.

A Windows host entry may optionally opt in to reusing another configured Windows host's build of
the exact same commit by adding `archiveFrom` (and optionally `requireArchive: true` on the host
entry itself):

- `archiveFrom.host`: name of another configured Windows host in `hosts.json` that builds its own
  archive (cannot be self, and the source host cannot itself set `archiveFrom` or
  `requireArchive: true`).
- `archiveFrom.sshFromSource`: plain SSH host alias that the source host uses to reach the receiving
  host over SFTP (no shell syntax or options).
- `archiveFrom.nativeManifests`: array of audited lowercase 64-hex SHA-256 digests of the bundled
  native binaries approved for the receiving host's CPU.
- `requireArchive` (optional boolean on the host entry, rejected inside `archiveFrom`; only `true`
  requires `archiveFrom`): when `true`, disables local fallback builds on that host so any missing,
  refused, unapproved, or failed archive fails closed.

## User-triggered build

The desktop's **Sync & Build** commits and pushes the upstream merge, then starts the local Mac build and
remote host coordinator in parallel for the same full commit SHA
([local source updates](../internals/local-source-updates.md#merge-push-then-build)). Only a push
that succeeded starts host builds. If the Mac build needs a fix commit, its push queues one more host
run for that commit, started when the current run ends. The queued commit is saved with the run's
record, because the Mac app usually relaunches to install itself before that run ends. Starting the
app only observes a run that an earlier **Sync & Build** left, and the commit it queued; it never
starts one of its own. The coordinator runs detached from the app, so quitting
the app does not stop it; its log and exit code are kept in the app's state directory, and a run
with no exit code after six hours is no longer counted as running:

```sh
node scripts/tjn-hosts.ts build-local --expect-sha <full-sha> --result-file "$HOME/Library/Application Support/t3code-fork/host-fleet-build-result.json"
node scripts/tjn-hosts.ts status
```

`node scripts/tjn-hosts.ts` with no arguments prints the full usage. Exit codes: 0 success, 1
command or I/O failure, 2 usage, 3 preflight refusal or a locked host, 4 the fleet build may be
partial (read each host's output before continuing).

The old `release` command fails closed with instructions to update the desktop and retry the host
build. During the one-time bootstrap, an older desktop's explicit **Update** installs the new desktop,
while its legacy host-build fallback fails closed. After that update, use **Retry** on the failed host
build to build the same already-pushed commit. The old startup fallback must never build the fleet.
`stage` and `--build-host` are retired. Do not run `build-local` as a response to an ordinary
repository sync or push.

Before a remote build, the coordinator checks that the expected SHA is the current pushed
`origin/main`, the Mac checkout is on `main`, and the host build tools it sends match that commit.
Each host that builds locally checks its canonical checkout, fetches the fork, fast-forwards to the
exact SHA, and builds its own server at lower priority. A host stages the result in its local
`runtime/versions/<nightly>+<sha-prefix>` directory. The full SHA is written as installed provenance
(`.fork-source-sha`). The archive and per-run build cache are removed after each attempt. Compiler
caches inside the checkout may remain ignored so a later build can reuse them.

### Opt-in Windows archive reuse (`archiveFrom` / `requireArchive`)

When a Windows host configures `archiveFrom`, the source Windows host builds and stages the exact
commit first; before removing its build cache, it checks portability and transfers the archive to
the receiver over SFTP into `<cacheDir>/deliver-<target>`. Both sides enforce safeguards:

- **Source CPU portability scan:** `scripts/tjn-build-host-archive.ts` scans compiler and Cargo flag
  environment variables (`RUSTFLAGS` family, `CL`, `_CL_`, `CFLAGS`, `CXXFLAGS`, `CPPFLAGS`) and
  Cargo config files (`~/.cargo` and `.cargo` ancestors) for instructions past `x86-64-v2` plus
  `AVX` (`XSAVE`). Any finding (or an unreadable Cargo config) marks `portableCpu: false` in the
  build receipt: the source host still stages its own build, but cross-host delivery is refused.
- **Launcher protocol match:** the coordinator reads `SERVICE_LAUNCHER_PROTOCOL` at the requested
  commit SHA and the source confirms its checkout matches that protocol before delivering (an
  unreadable protocol disables delivery).
- **Non-destructive SFTP delivery:** delivery creates `deliver-<target>` with `mkdir` first so a
  preexisting folder fails untouched rather than overwriting it. If `put` fails after creating that
  folder, the source removes only the partial archive and empty folder it created and reports cache
  state. Delivery refusals or transfer failures never fail or undo the source host's own staged
  runtime.
- **Receiver verification and bounded cleanup:** the receiver acquires its `build-and-stage.lock`,
  confirms no update is pending and the target is newer than active (or already staged/active at the
  exact SHA), requires `deliver-<target>` to be a real directory holding only the single expected
  archive file, verifies the archive SHA-256 against the source build receipt, rejects unsafe tar
  paths or links, and extracts inside cache before publishing to `runtime/versions/<target>`.
- **Approved native binary manifest:** before publishing, the receiver hashes every bundled `.node`,
  `.dll`, and `.exe` other than `t3.exe` and `resource-monitor/<platform>/t3-resource-monitor.exe`
  and computes the sorted manifest's SHA-256 digest. Nothing is trusted automatically: unless that
  digest is listed in `archiveFrom.nativeManifests`, installation is refused and the error prints
  the digest and file list for manual CPU audit. Bounded cleanup removes `deliver-<target>` only
  when it contains nothing outside that commit's expected archive (and `extracted/` once extraction
  has started).
- **Fallback vs. `requireArchive: true`:** by default (`requireArchive` omitted or `false`), any
  delivery refusal, transfer error, or verification refusal leaves the receiver unchanged and falls
  back to a local build in series after the source build ends (removing only that commit's
  `deliver-<target>` folder first). With `requireArchive: true`, both the coordinator and remote
  `build-and-stage` refuse local builds; a first failed transfer never retries automatically, and
  any missing, refused, unapproved, or failed archive fails closed with exit 4 and writes no
  success result file.
- **Retry redelivery for `requireArchive: true`:** on a later user-triggered **Retry** of the same
  commit after the source already staged or activated that exact SHA, each `requireArchive: true`
  receiver runs `check-staged` first. If the receiver already staged or activated the exact SHA, it
  succeeds without rebuilding on the source. If the receiver is `not-staged`, has no leftover
  `deliver-<target>` folder, and the commit has a valid `SERVICE_LAUNCHER_PROTOCOL`, the
  coordinator coalesces all eligible `requireArchive: true` receivers per source into one planned,
  locked `redeliver-archive` step on that source host. `redeliver-archive` acquires
  `build-and-stage.lock`, re-verifies via `stagePreflight` that the source is already staged or
  active at that exact SHA with no pending update, rebuilds from the clean pinned checkout into an
  ephemeral `redeliver-<target>-<uuid>` scratch directory under `cacheDir`, runs `deliverArchive`
  (preserving CPU portability, launcher protocol match, and non-destructive SFTP checks) without
  installing or modifying existing runtimes or discarding leftovers, and removes only its own
  ephemeral scratch directory. Each eligible receiver then runs `stage-archive` with the full
  checksum, `nativeManifest`, protocol, and source-SHA checks. If a leftover `deliver-<target>`
  folder exists, `check-staged` fails, the protocol is unreadable/invalid, or redelivery/staging
  fails or is refused, the receiver fails closed without building locally and without changing the
  source's installed runtime or discarding leftovers.

- **Targeted receiver staging (`stage-host`):** to stage one Windows `archiveFrom` receiver that
  has `requireArchive: true` without running a fleet-wide `build-local`, touching other hosts,
  restarting or activating any service, or modifying desktop receipts
  (`host-fleet-build-result.json` / `host-services-result.json`), run:

  ```sh
  node scripts/tjn-hosts.ts stage-host <host> --expect-sha <full-sha>
  ```

  - **Scope & locks:** refuses any host that is not a Windows `archiveFrom` receiver with
    `requireArchive: true`. Locks only the receiver and its `archiveFrom.host` source via the
    Mac-side `host-runs` lock/journal (`beginRun`); no other configured host is locked or contacted.
  - **Preflight & provenance:** runs `localBuildPreflight` (requiring `<full-sha>` to be the current
    pushed `origin/main`, the Mac checkout to be on `main`, shipped host scripts/shared files to
    match `<full-sha>`, and the merged upstream lightweight nightly tag to match `upstream`) and
    validates `SERVICE_LAUNCHER_PROTOCOL` at `<full-sha>` (failing closed if unreadable/invalid).
    The source builds from its clean pinned checkout at `<full-sha>` with
    `T3CODE_FORK_BUILD=<sha-12>` and CPU portability/protocol checks; the target verifies the exact
    receipt archive name, SHA-256 checksum, launcher protocol, and approved
    `archiveFrom.nativeManifests` digest, then writes `.fork-source-sha` (`<full-sha>`) and
    `.install-complete` into `runtime/versions/<nightly>+<sha-12>` — the same provenance `build-local`
    writes so later update activation or `service-install` confirms the exact commit.
  - **Execution:** runs `check-staged` on the target first (skipping cleanly when the exact commit
    is already staged or active, and refusing any leftover `<cacheDir>/deliver-<target>` folder
    without deleting it). When the target is `not-staged` with no leftover cache, calls
    `build-for-delivery` on the source host to build into an ephemeral
    `build-for-delivery-<target>-<uuid>` scratch directory solely for SFTP delivery
    to that single target (leaving the source host's installed runtimes, service state, and
    leftovers untouched), validates the exact delivery receipt and surfaces any `cleanupWarning` on
    stderr and in the final JSON line, then runs `stage-archive` on the target with no local
    fallback.
  - **Holds & failure modes:** fails closed without local fallback or activation if `<host>` is not
    an eligible strict Windows receiver, either Mac-side or host-side lock is held, `origin/main` or
    shipped files differ from `<full-sha>`, `SERVICE_LAUNCHER_PROTOCOL` is missing/invalid, the
    source or target has a pending update or the target has a newer active version, a leftover
    `deliver-<target>` folder exists, the source refuses delivery (CPU flags or launcher protocol
    mismatch), SFTP fails, the receipt/checksum/protocol disagrees, or `stage-archive` rejects an
    unapproved native binary manifest (printing the digest and binary list for manual CPU audit).
    Staged is not active; activation remains separate via the idle-aware Update flow or
    `service-install` when a launcher protocol change requires it.

The coordinator attempts every configured host even if another host is unavailable. It names hosts
that are offline or fail to build or stage. Any such failure exits unsuccessfully and leaves no success
result file, even if other hosts completed. **Retry** builds the checkout's current commit, normally
the pushed origin/main, so a failed commit that origin/main has since moved past is not repeated
(the coordinator refuses any SHA but the pushed head). Because a source host deletes its archive once
staged, on a **Retry** of the same commit after the source already staged or activated it, a
non-strict `archiveFrom` host falls back to building locally, whereas a `requireArchive: true` host
runs `check-staged` and either succeeds if already staged/active at that exact SHA, triggers the
coalesced source `redeliver-archive` flow above when missing the target with no leftover
`deliver-<target>` folder and a valid launcher protocol, or fails closed with recovery guidance
(for example, removing only an idle leftover `deliver-<target>` folder on the receiver or resolving
a refusal before retrying, without modifying the source's installed runtime). Hosts still activate
only once the Mac app runs that target. Only once every configured host has staged the target does
the coordinator write `host-fleet-build-result.json`, with the full `commit` SHA and
`targetVersion`. The desktop accepts it only when the commit matches the saved build request and
the target version ends with `+` and that commit's 12-character prefix.

Staged is not active. The hosts switch only once this Mac app itself runs that target, after
**Restart & Install** on the Mac, so a build that breaks the Mac never reaches the hosts. "Runs the
target" means this app's own connected server reports the target's nightly version and either the
same fork build or, for a build **Sync & Build** repaired with a fix commit, the desktop updater reports it is
up to date. The app then queues each connected host whose server updates itself as a boot service
in the existing update queue, which restarts its server at once. Hosts whose server belongs to a
desktop app or is respawned from npm are never queued, since that would relaunch someone's app or
install from npm. Each host is queued once per target, remembered across relaunches, so a failed or
cancelled activation is not queued again. Until then the hosts keep their current build; **Update
everything** still updates them by hand. A failed host build shows one error toast with the log
path and **Retry**. A failed or cancelled host activation does not trigger another
build; retry that host's activation through **Settings → Environments**. Press the desktop's overall
**Sync & Build** again only when you want a new source commit built.

The Mac app's own source build remains in `LocalSourceUpdates`; the host coordinator never builds the
Mac app. Each host's server is built with `T3CODE_FORK_BUILD` set to the commit's 12-character prefix,
as the Mac's is, so every machine reports which commit it runs. The app and every configured
remote host use the same SHA-based runtime identity, so an app update always targets the exact
source commit that was pushed.

## Service updaters

The private inventory may also list other services the fleet runs, under a top-level `services`
array. Each entry has a unique `name`, a configured `host` (or `null` for the Mac itself), an optional
`after` naming an earlier entry, and a `command` argv that runs on that host. After every host
build attempt, the same detached run calls:

```sh
node scripts/tjn-hosts.ts services-update
```

Entries run in parallel; one with `after` runs only once that entry is updated or current, and is
held otherwise. Each updater owns its idle check, lock and restart, and prints one JSON line last,
`{state, from, to, detail}` with state `updated`, `current`, `held` or `failed`. The summary is
written to `host-services-result.json` next to the fleet build result and the output to
`host-services.log` in the app's state directory. It never changes the host build's status. Exit 0
means every service is updated or current, 3 that one held, 1 that one failed. Keep the updaters
themselves and their host details out of this repository.

## Builder details

The remote builder is invoked by the coordinator, not as a separate release process:

```sh
node scripts/tjn-build-host-archive.ts --version <nightly> --expect-sha <full-sha> --out <host-cache>
```

It requires a clean checkout at the requested SHA, installs dependencies, stamps package versions,
builds the server, client and native resource monitor, scans compiler and Cargo configuration for
CPU flags past `x86-64-v2` plus `AVX`, and packages a temporary local archive. It does not run the
archive smoke script. Output must stay outside the checkout; temporary builder scratch is kept under
the supplied output directory rather than the system temp directory. The archive exists only long
enough for the same host to install it into its local runtime directory and, when another Windows
host opted in via `archiveFrom` and portability checks pass, to deliver it over SFTP before the
build cache is removed (or, during a `requireArchive: true` Retry redelivery or targeted
`stage-host` `build-for-delivery`, inside an ephemeral `redeliver-<target>-<uuid>` or
`build-for-delivery-<target>-<uuid>` scratch directory solely for SFTP delivery
without reinstalling the source, removed right after).

## Release source and mirrors

Hosts that update from a published release rather than a local build resolve the release
repository from the validated `T3CODE_RELEASE_REPOSITORY=owner/name` first; otherwise they derive it
from `T3CODE_RELEASE_BASE_URL` only when that is `https://github.com/<owner>/<name>/releases/download`,
falling back to the fork's own repository. Downloads default to
`https://github.com/<resolved>/releases/download`; `T3CODE_RELEASE_BASE_URL` remains the download
override, including custom HTTPS mirrors, and the two variables must not name different
repositories. `cliReleaseSourceOf` reflects the resolved repository and download base in the
descriptor's `releaseSource`, used only for display and gating; a server installs from its own base.
A mobile app built from this repository still defaults to the fork's repository even when the
host uses another source; the published mobile app is upstream's. Bulk update
gating is in `apps/web/src/host-release/hostReleaseSource.ts`, and the single-update warning reads
the live config at click time (`hostReleaseGuard.ts`), so every `ServerUpdateAction` caller gets it
without new props. The HTTPS mirror check is the one function `cliReleaseBaseUrlProblem` in
`packages/shared/src/cliReleaseGuards.ts`, called by `t3 update`, self-update, boot-service install
and the SSH runner's release mirror; release downloads are capped at 768 MB, counted as they stream
whenever the declared length can't bound the body.

A boot service running a locally built fork host build (12-hex `FORK_BUILD` on `nightly` or
`stable`) against the default unpublished `travisjneuman/t3code` repository skips the hourly
background GitHub release lookup (`shouldSkipForkBackgroundCheck` in
`packages/shared/src/cliReleaseGuards.ts`). Manual updates, retries, staged host-build activation,
managed update mirrors, explicit managed `limits.updates` policies, and desktop/local flows are
unaffected. Override caveat: setting either `T3CODE_RELEASE_REPOSITORY` or
`T3CODE_RELEASE_BASE_URL` (including a legacy GitHub base URL or explicitly naming
`travisjneuman/t3code`) re-enables the hourly check; pointing `T3CODE_RELEASE_BASE_URL` alone at a
non-GitHub HTTPS mirror without `T3CODE_RELEASE_REPOSITORY` or a managed mirror policy still
queries the default unpublished `travisjneuman/t3code` GitHub releases index for version discovery.

The repository still carries two GitHub workflows from before local builds,
`.github/workflows/tjn-upstream-sync.yml` (a scheduled text merge of `upstream/main`) and
`tjn-macos-nightly-release.yml` (a scheduled hosted Mac release). Neither is part of this flow: the
desktop app does every upstream merge and every build. Their conditions allow this repository, or
another fork that sets `T3CODE_FORK_UPSTREAM_SYNC` or `T3CODE_FORK_NIGHTLY_RELEASE` to `true`, so
both stay disabled in this repository's Actions settings. The sync workflow pushes only to the
fork, but has no lockfile rebuild and no marker check, so it is not a substitute for the desktop's
merge.

## Status, cleanup, and rollback

`status` reports host runtimes and service state, host-run locks and journals, and any legacy fork
release metadata. Each run holds a per-host lock and a phase journal under
`~/Library/Application Support/t3code-fork/host-runs`. A run stopped by a shutdown, logout or kill
keeps its locks and records the signal. The next `build-local` (or **Retry**) or `stage-host`
reclaims them by itself: each host re-checks its own state, and a host-side lock keeps a rerun from
deleting the cache of a build that an orphaned run left going. A lock counts as live only while its PID still runs
since the current boot, so a restart never leaves a reused PID holding it. An interrupted `prune` or
`rollback` still refuses until its journal has been read, because a service may be stopped.

Hosts activate staged builds through the existing update queue. After a successful
commit, the runtime manager removes older runtime versions according to its commit/retention rules.
After rollback, the failed candidate runtime is removed separately from successful-commit pruning.
During a pending update, the active runtime and the temporary T3 database recovery copy remain
available until the update reaches a terminal result; the recovery copy is removed after commit or
rollback, and cleanup failures are logged. This temporary T3 update-specific allowance is not a
general backup rule. The build command itself creates no previous-release backup or archive. Since an
older runtime may not remain after a successful commit, manual rollback is not guaranteed; fix forward
when no compatible installed runtime is available.

The existing `prune` and `rollback` maintenance commands still require an idle confirmation and use
conservative database-migration checks. Rollback may be refused when there is no verified migration
receipt, compatible recovery point, or older installed runtime; fix forward rather than guessing.
Normal builds do not fetch old releases. A local host build creates no GitHub release receipt, so
release-based rollback metadata is not generated by this workflow.

## Launcher protocol changes

A remote update replaces only the server that the service launcher runs, not the launcher itself.
When upstream raises `SERVICE_LAUNCHER_PROTOCOL` (`apps/server/src/cloud/serviceProtocol.ts`), the
staged build's preflight refuses that update on every host: the new server cannot run under the old
launcher. The fleet build still stages normally; only activation is blocked. Upstream's fix is a
local `t3 service install`, which refuses Windows and, for fork builds, would point at a release
upstream never published.

After `build-local` has staged the pushed `origin/main` everywhere, move the services onto the new
launcher with:

```sh
node scripts/tjn-hosts.ts service-install --all --dry-run
node scripts/tjn-hosts.ts service-install --all --confirm-idle
```

The target is the build staged for the pushed `origin/main`, and its protocol is read from that
commit. Every staged build's `__service-preflight` validates compatibility against **both**
database migration ledgers: upstream's `effect_sql_migrations` (respecting documented pre-V2 `< 55`
and V2 preview reconciliation rules) and the fork's `fork_sql_migrations`. A valid prefix is
allowed, while unknown, newer, duplicate, mismatched, or skipped migrations in either ledger are
rejected.

Before stopping anything or mutating `runtime/current` or `service-state.json`, `service-install`
(in both `--dry-run` preflight and the live per-host step) runs the staged build's own read-only
preflight against the host's database with `--reject-pending-migrations`. Because
`service-install` activates directly without taking a database backup or running a rollbackable
trial, it refuses any host with an existing database (`statev2.sqlite`, or a V1 `state.sqlite`
awaiting import) when the target build would run **any** pending upstream migration, pending fork
migration, or V2 preview migration reconciliation. Truly fresh installs (no existing database) and
equal updates (both ledgers already at the target's heads with no V2 preview reconciliation) pass
normally. Queued remote trials (including launchers reporting `waitsForMigrations`), the Mac
desktop source updater (which creates its own `source-update-recovery` copy before migrating), and
the documented local `t3 update` route do not pass `--reject-pending-migrations` and keep their
normal behavior. There is no bypass flag on `service-install`, and `service-install` takes no
backup.

When preflight passes, the host stops the service, fills `runtime/current` with the staged build,
writes `service-state.json` with the new protocol and active version, starts the service, and
confirms the new version within 60 seconds. The service file is unchanged and must already run
`runtime/current`. A host already on that build and protocol is skipped. The run stops at the first
failing host and leaves later hosts untouched. No backup is taken; the old runtime is pruned by the
new launcher as usual, so fix forward.

### Combined launcher protocol change and database migration (manual paired recovery)

If a host only has pending migrations and its current launcher protocol still accepts the new
server, activate through the normal Update queue instead (the service launcher backs up the
database before starting the trial and rolls back on failure).

When a single rollout **both** raises `SERVICE_LAUNCHER_PROTOCOL` (so the old launcher rejects a
queued remote trial) **and** introduces pending upstream migrations, fork migrations, or V2
preview reconciliation over an existing database, neither the Update queue nor `tjn-hosts
service-install` will activate it directly:

- **Preferred when separable:** roll out and activate a commit at the older launcher protocol first
  through the backup-protected Update queue so both migration ledgers advance cleanly, then stage
  and run `service-install` for the protocol-only commit once both ledgers match.
- **Manual paired recovery on the host (when protocol and migration must land together)**
  1. Obtain approval for the recovery copies and service interruption. Confirm the host is
     idle, stop the service and launcher, and verify both have exited. Preserve the exact prior
     runtime, launcher, service configuration and `runtime/service-state.json` in private storage
     outside the launcher's pruning paths. Stop here if the prior build cannot be recovered.
  2. Take a **fresh, consistent manual copy** of the live database (`<t3Home>/userdata/statev2.sqlite`,
     or `state.sqlite` before a first V2 import) **together with** any adjacent `-wal` and `-shm`
     files (or create a fresh SQLite `.backup` after stopping the service) into a separate safe
     folder outside `userdata`. **Do not trust a stale copy** from an earlier update, backup, or
     aborted attempt: any writes the old service made after that copy was taken would be lost if
     you later restored it.
  3. Confirm the staged build at `runtime/versions/<target>` has the expected `.fork-source-sha`
     and passes read-only compatibility preflight against that database (`<staged-t3>
     __service-preflight --database-path <t3Home>/userdata/statev2.sqlite --launcher-protocol
     <protocol>` without `--reject-pending-migrations`).
  4. Use the approved local update procedure for this host and its actual `<t3Home>`. For a
     compatible published release or mirror the local command is `t3 update --yes --base-dir
     <t3Home>`. For a staged fleet build, keep the existing service definition, populate
     `runtime/current` **from** `runtime/versions/<target>`, atomically publish the new protocol
     and active version in `runtime/service-state.json`, then start the existing service or task.
     Hold if the host has no reviewed way to make this switch.
  5. Verify the running build, launcher protocol, service health and both migration heads
     before resuming traffic. Keep recovery materials until their approved cleanup point.
  6. On failure, stop the launcher and server. Account for new writes before rolling back.
     Isolate the failed database and its sidecars together, including newly created
     `statev2.sqlite*` files after a first import. Restore the original database under its
     original name (`state.sqlite` for V1, `statev2.sqlite` for V2) with only its own matching
     sidecars, or the standalone SQLite backup without sidecars. Restore the paired previous
     runtime, launcher, service configuration and state file before restarting.
