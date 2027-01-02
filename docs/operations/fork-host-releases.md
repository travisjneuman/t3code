# Fork host builds and updates

Fleet builds are optional and stay off when your private host inventory (`~/.config/t3code-hosts.json`
or legacy `~/.config/t3code-fork/hosts.json`) is absent; desktop source updates still work on a
single machine without a fleet. With that private inventory present and local source updates
enabled, **Sync & Build** starts the Mac app build and the configured Windows and Linux hosts'
server staging in parallel for the same commit, before the new Mac app is installed. By default
`build-local` prebuilds the shared `apps/web/dist` and `apps/server/dist` once on the Mac and
ships only changed content-hashed assets so every configured host skips redundant JS compilation
while building its own native server in its own checkout; a Windows or Linux host may optionally
opt in with `archiveFrom` to receive a verified build archive from another configured host of the
same OS over host-to-host SFTP. Ordinary repository pushes, pulls, commits, startup and reconnects
do not start a build. No hosted build, GitHub release, or tag is part of this workflow, and no
host-to-host archive transfer occurs unless `archiveFrom` is explicitly configured. Every push goes
to the fork's `origin`; nothing here pushes to or opens pull requests against upstream
`pingdotgg/t3code`.

Two add-ons share this flow. `host-releases` (distribution) is the part in the app: the desktop
publisher that starts and watches host builds, the web auto-update that activates them, the fork's
release source and HTTPS mirror checks, server release facts and runtime retention. `tjn-fleet`
(personal) is the optional fleet orchestration scripts it runs: `scripts/tjn-hosts.ts`,
`scripts/lib/tjn-hosts/` and `scripts/tjn-build-host-archive.ts`. Without a host inventory the
publisher stays off and single-machine usage needs none of these scripts.

## Guided onboarding & private host configuration

Start on any machine with the zero-dependency onboarding CLI (`scripts/fork-setup.ts`, using only
Node built-ins so it works before `vp i`):

```sh
node scripts/fork-setup.ts status          # inspect Node, vp, git remotes, Playwright flag, fleet config, launchd
node scripts/fork-setup.ts guard-upstream  # lock 'upstream' remote push URL to no_push
node scripts/fork-setup.ts init-hosts      # create ~/.config/t3code-hosts.json from scripts/tjn-hosts.example.json
```

Keep the inventory outside the repository at `~/.config/t3code-hosts.json` (the legacy path
`~/.config/t3code-fork/hosts.json` remains supported). Never commit host identities, SSH aliases,
connection details, credentials, or local paths.

### `hosts.json` schema

Each entry under `hosts` needs its SSH alias, operating system, canonical checkout, T3 home,
separate build cache, Node argv prefix, environment, login-shell setting, and service definition.
Use absolute paths and keep each host cache separate from its checkout and T3 home (for example,
orchestrating `linux-workstation`, `dev-server`, and `windows-workstation` from a primary
`mac-studio`):

```json
{
  "version": 1,
  "repository": "your-owner/t3code",
  "hosts": {
    "linux-workstation": {
      "ssh": "linux-workstation",
      "os": "linux",
      "checkout": "/home/you/t3code",
      "t3Home": "/home/you/.t3",
      "cacheDir": "/home/you/.cache/t3code-build",
      "node": ["node"],
      "env": { "PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD": "1" },
      "loginShell": true,
      "service": {
        "kind": "systemd",
        "unit": "t3code-server.service",
        "file": "/home/you/.config/systemd/user/t3code-server.service"
      }
    },
    "dev-server": {
      "ssh": "dev-server",
      "os": "linux",
      "checkout": "/home/you/t3code",
      "t3Home": "/home/you/.t3",
      "cacheDir": "/home/you/.cache/t3code-build",
      "node": ["node"],
      "env": { "PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD": "1" },
      "loginShell": true,
      "archiveFrom": {
        "host": "linux-workstation",
        "sshFromSource": "dev-server",
        "nativeManifests": ["<audited-64-hex-sha256>"]
      },
      "requireArchive": true,
      "service": {
        "kind": "systemd",
        "unit": "t3code-server.service",
        "file": "/home/you/.config/systemd/user/t3code-server.service"
      }
    }
  }
}
```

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

A Windows or Linux host entry may optionally opt in to reusing another configured host's build of
the exact same OS and exact same commit by adding `archiveFrom` (and optionally
`requireArchive: true` on the host entry itself):

- `archiveFrom.host`: name of another configured host of the same OS (`win32` or `linux`) in
  `hosts.json` that builds its own archive (cannot be self, and the source host cannot itself set
  `archiveFrom` or `requireArchive: true`).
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

### CLI commands (`scripts/tjn-hosts.ts`)

```sh
node scripts/tjn-hosts.ts build-local --expect-sha <full-sha> [--result-file <path>]
node scripts/tjn-hosts.ts stage-host <host> --expect-sha <full-sha>
node scripts/tjn-hosts.ts status
node scripts/tjn-hosts.ts doctor [<host>|--all] [--sessions] [--resources] [--db-breakdown] [--post-monty [--soak-seconds <n>] [--json]]
node scripts/tjn-hosts.ts auth-sync [<host>|--all] [--dry-run] [--skip-validate] [--sync-reusable-oauth] [--json]
node scripts/tjn-hosts.ts activate-idle [<host>|--all] [--expect-sha <full-sha>] [--dry-run]
node scripts/tjn-hosts.ts full-monty [--dry-run] [--resume] [--skip-services] [--skip-auth-sync] [--activate-idle] [--soak-seconds <n>] [--write-receipt] [--summary "<text>"]
node scripts/tjn-hosts.ts compact <host>|--all --confirm-idle [--if-bloated] [--dry-run]
node scripts/tjn-hosts.ts prune <host>|--all --confirm-idle [--dry-run]
node scripts/tjn-hosts.ts rollback <host> [--to version] --confirm-idle [--dry-run]
node scripts/tjn-hosts.ts service-install <host>|--all --confirm-idle [--dry-run]
node scripts/tjn-hosts.ts services-update [--with-clis|--no-clis] [--full-aiup]
node scripts/tjn-hosts.ts cli-update [<host>|--all] [--dry-run] [--full-aiup]
node scripts/tjn-hosts.ts receipt [--summary "<text>"] [--write]
node scripts/tjn-hosts.ts nvidia-status [--local]
```

- `full-monty`: orchestrates an end-to-end fleet rollout and post-rollout verification (supports
  `--dry-run`, `--resume`, `--skip-services`, `--skip-auth-sync`, `--activate-idle`,
  `--soak-seconds <n>`, `--write-receipt`, and `--summary`).
- `doctor`: inspects host health across selected hosts (plus the local Mac when `--all` or no host
  is given); `--resources` reports CPU cores, load/CPU%, T3 RSS, host RAM, `statev2.sqlite` + WAL
  size, Linux btrfs extents, cold-archive size, and active agent processes (highlighting DB > 4 GB,
  extents > 200k, or free RAM < 2 GB); `--db-breakdown` inspects table sizes; `--post-monty` (with
  optional `--soak-seconds <n>` and `--json`) runs post-rollout health, version/auth/CLI parity,
  migration ledger, crash-bundle, and soak checks.
- `auth-sync [<host>|--all] [--dry-run] [--skip-validate] [--sync-reusable-oauth] [--json]`:
  runs a 3-tier ToS-safe fleet authentication sync and health audit (detailed below).
- `activate-idle [<host>|--all] [--expect-sha <full-sha>] [--dry-run]`: activates staged server
  builds only on idle hosts with fail-closed busy-host detection (detailed below).
- `compact <host>|--all --confirm-idle [--if-bloated] [--dry-run]`: checks free disk >= 2x DB size,
  stops the host's T3 service cleanly, runs offline SQLite `VACUUM` + WAL truncate + `PRAGMA
  optimize`, restarts the service, and prints exact Before → After DB sizes and extent counts. Pass
  `--if-bloated` with `--all` (or a single host) to skip healthy hosts automatically and compact
  only hosts with DB >= 2 GB or >= 200k Linux btrfs extents.
- `services-update` / `cli-update`: updates configured `hosts.json` services (such as Hermes)
  concurrently with PATH-installed coding-agent CLIs (`agy`, `codex`, `pi`, `claude`) across every
  configured host and the local Mac; pass `--full-aiup` to also converge `agent-browser`,
  `agent-desktop`, `opencode`, and `aiup`. Uses a CIM/WMI (`Win32_Process`) idle gate on Windows
  and a wrapper-aware shadowed-PATH conflict detector across all hosts.
- `nvidia-status [--local]`: compares the free public NVIDIA NIM model catalog against local and
  configured fleet `~/.pi/agent/models-store.json` catalogs, flagging additions, retirements, and
  Tier 1/2 rankings.
- `receipt [--summary "<text>"] [--write]`: generates or writes a fleet rollout receipt.

### 3-tier fleet `auth-sync`

`node scripts/tjn-hosts.ts auth-sync` (also integrated into `full-monty` and verified by
`doctor --post-monty`) keeps provider credentials and non-secret configs aligned across hosts
without risking token revocation or secret exposure:

- **Tier 1 (auto-sync, safe fail-closed remote writes):** validates each local Pi API key via
  `$0` read-only metadata endpoints (skipping invalid/401/403 keys; bypass preflight with
  `--skip-validate`), compares hosts using ephemeral HMAC-SHA256 digests so only drifted or missing
  keys are sent over stdin (never placed in argv, logs, or receipts), writes remote files
  atomically (`0600` temp file + rename, failing closed on parse/write errors), and syncs
  non-secret configs (`~/.pi/agent/models.json`, `~/.pi/agent/settings.json` enabled models &
  telemetry-off, and `~/.config/opencode/opencode.json`). Configurable provider lanes let you
  exclude restricted providers from auto-sync.
- **Tier 2 (zero-clone per-host OAuth health radar):** audits OAuth lanes across all configured
  hosts without ever cloning single-use rotating refresh tokens (preventing RFC 6819 token-family
  revocation), emitting exact per-host native re-auth commands when a lane is missing or expiring.
  Pass `--sync-reusable-oauth` only to opt into syncing explicitly reusable non-rotating OAuth
  lanes.
- **Tier 3 (verify-only machine-bound CLIs):** checks auth presence for machine-bound CLIs (such as
  Cloudflare `cf` / `wrangler`) without copying OS-keyring encrypted blobs.

### Idle-safe staged activation (`activate-idle`)

`node scripts/tjn-hosts.ts activate-idle` (or `full-monty --activate-idle`) activates a staged
server build across idle hosts without interrupting active runs:

- Inspects each host's `runtime/service-state.json`, staged `runtime/versions/*+<sha12>`, and
  read-only SQLite `orchestration_v2_projection_runs` table for `running`, `queued`, `pending`, or
  `waiting` runs.
- **Fail-closed busy-host detection:** any host with active runs—or where run state cannot be
  verified cleanly—is deferred (`DEFERRED-BUSY`) rather than restarted.
- On confirmed-idle hosts, stages the pending update atomically, restarts the systemd user service
  or Windows Scheduled Task, and polls HTTP `:3773` + `service-state.json` until `status ===
  "committed"`.

### Mac-compiled `dist-bundle` prebuild, delta shipping & Dock icon fidelity

To avoid compiling the same platform-independent web and server JavaScript bundles separately on
every host (4x → 1x), `build-local` checks for Mac-compiled `apps/web/dist` and `apps/server/dist`
matching `--expect-sha` and **automatically prebuilds them once on the Mac** when the checkout is
clean at `--expect-sha` and dist is absent (disable with `T3CODE_SHIP_DIST=0`). On macOS desktop
packaging (`scripts/lib/fork-desktop-artifact.ts`), builds also omit upstream's `Assets.car` (and
`CFBundleIconName`) unless a custom `assets/ndev/Assets.car` is provided, ensuring macOS displays
the custom `ndev` Dock icon cleanly across both full builds and APFS copy-on-write overlays:

1. **Content-addressed delta manifest (`dist-manifest`).** The coordinator queries each primary
   build host with the `dist-manifest` remote action to collect the content-hashed files already in
   that host's `apps/web/dist/assets/`. It computes the intersection of unchanged hashed assets
   present at matching sizes across all primary build hosts, writes `.t3-delta-assets.json`, and
   packs only the delta tarball (with `GZIP=-1`) to ship over SSH/SFTP.
2. **Fail-closed rehydration (`verifyDeltaAssets`).** On each primary build host,
   `scripts/tjn-build-host-archive.ts --reuse-dist <dir>` verifies `.t3-dist-sha` and runs
   `verifyDeltaAssets` to confirm every omitted hashed asset exists locally as a regular file at
   its exact expected byte size before syncing `web-dist` and `server-dist` (preserving verified
   assets and using reflink/hardlink/copy). Any mismatch or missing asset fails closed to a normal
   local `vp run --filter t3 build`.
3. **Direct zero-unzip local staging (`--staged-dir-out` + `installStagedDir`).** Primary build
   hosts pass `--staged-dir-out` into `scripts/tjn-build-host-archive.ts` and
   `scripts/build-cli-archive.ts`, producing the assembled runtime directory directly under the
   version cache alongside the archive. `remote.ts`'s `installStagedDir` verifies and atomically
   publishes that directory into `runtime/versions/<target>` without decompressing the archive back
   onto the build host.
4. **Fast compression, timing telemetry, and build caches.** Archives use level-1 compression by
   default (`pigz -1 -n` or `gzip -1 -n` on Linux, `zip:compression-level=1` on Windows,
   `gzip:compression-level=1` on macOS; set `T3CODE_MAX_COMPRESSION=1` for default compression).
   Each host build emits a `[build-timing]` breakdown (`install`, `dist`, `monitor`, `build-exe`,
   `archive`, `hash`, `total`) and reuses four caches: `node_modules/.t3-install-hash` (skipping
   redundant `vp i`), `native/resource-monitor/target/.t3-monitor-hash` (Cargo git tree-hash cache
   skipping unchanged Rust rebuilds), `apps/server/dist-exe/.t3-exe-hash` (sidecar `fork-build.json`
   SEA binary cache—carrying `T3CODE_FORK_BUILD` and version in the staged `fork-build.json` sidecar
   decouples the compiled SEA executable from commit-SHA churn across builds; disable with
   `T3CODE_BUILD_EXE_CACHE=0`), and `stageRuntimeExternals`'s content-hash cache under
   `~/.cache/t3code-build/cli-externals/<platform>-<arch>-<hash16>/` (disable with
   `T3CODE_CLI_EXTERNALS_CACHE=0`).
5. **SSH transport.** Coordinator payloads stream directly over SSH stdin
   (`node --input-type=module-typescript - <base64-payload>`) over multiplexed SSH ControlMaster
   connections, and Windows service updaters whose command is already PowerShell invoke PowerShell
   directly without an outer PowerShell wrapper.

Before a remote build, the coordinator checks that the expected SHA is the current pushed
`origin/main`, the Mac checkout is on `main`, and the host build tools it sends match that commit.
Each host that builds locally checks its canonical checkout, fetches the fork, fast-forwards to the
exact SHA, and builds its own server at lower priority. A host stages the result in its local
`runtime/versions/<nightly>+<sha-prefix>` directory. The full SHA is written as installed provenance
(`.fork-source-sha`). The archive and per-run build cache are removed after each attempt. Compiler
caches inside the checkout may remain ignored so a later build can reuse them.

### Opt-in Windows and Linux archive reuse (`archiveFrom` / `requireArchive`)

When a Windows or Linux host configures `archiveFrom`, the source host of the same OS builds and
stages the exact commit first; before removing its build cache, it checks portability and transfers
the archive to the receiver over SFTP into `<cacheDir>/deliver-<target>`. Both sides enforce
safeguards:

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
- **Approved native binary manifest:** before publishing, the receiver hashes every bundled native
  binary other than `t3`/`t3.exe` and `t3-resource-monitor`/`t3-resource-monitor.exe` (`.node`,
  `.dll`, and `.exe` on Windows; `.node`, `.so`/`.so.<ver>`, and `spawn-helper` on Linux) and
  computes the sorted manifest's SHA-256 digest. Nothing is trusted automatically: unless that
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

- **Targeted receiver staging (`stage-host`):** to stage one Windows or Linux `archiveFrom` receiver
  that has `requireArchive: true` without running a fleet-wide `build-local`, touching other hosts,
  restarting or activating any service, or modifying desktop receipts
  (`host-fleet-build-result.json` / `host-services-result.json`), run:

  ```sh
  node scripts/tjn-hosts.ts stage-host <host> --expect-sha <full-sha>
  ```

  - **Scope & locks:** refuses any host that is not a Windows or Linux `archiveFrom` receiver with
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
`after` naming an earlier entry, and a `command` argv that runs on that host. Alongside every host
build run, the same detached shell calls:

```sh
node scripts/tjn-hosts.ts services-update [--with-clis|--no-clis] [--full-aiup]
```

Configured service entries (such as Hermes) run in parallel with fleet-wide CLI updates across all
configured hosts and the local Mac; an entry with `after` runs only once that entry is updated or
current, and is held otherwise. Each updater owns its idle check, lock and restart, and prints one
JSON line last, `{state, from, to, detail}` with state `updated`, `current`, `held` or `failed`.
CLI updates use a CIM/WMI (`Win32_Process`) idle gate on Windows, check for wrapper-aware
shadowed-PATH conflicts, emit a fleet CLI parity matrix, and accept `--full-aiup` to include
`agent-browser`, `agent-desktop`, `opencode`, and `aiup`. The summary is written to
`host-services-result.json` next to the fleet build result and the output to `host-services.log` in
the app's state directory. It never changes the host build's status. Exit 0 means every service and
CLI is updated or current, 3 that one held, 1 that one failed. Keep the updaters themselves and
their host details out of this repository.

## Builder details

The remote builder is invoked by the coordinator, not as a separate release process:

```sh
node scripts/tjn-build-host-archive.ts --version <nightly> --expect-sha <full-sha> --out <host-cache> [--reuse-dist <dir>] [--staged-dir-out <dir>]
```

It requires a clean checkout at the requested SHA, installs dependencies (skipping `vp i` when
`node_modules/.t3-install-hash` matches), stamps package versions, builds or reuses precompiled
web/server `dist` (`--reuse-dist` with `verifyDeltaAssets`), builds the native resource monitor
(skipping Cargo when `.t3-monitor-hash` matches `HEAD:native/resource-monitor`), builds the server
executable, scans compiler and Cargo configuration for CPU flags past `x86-64-v2` plus `AVX`,
emits `[build-timing]` telemetry, and packages a temporary local archive (plus a direct staged
runtime directory when `--staged-dir-out` is passed). It does not run the archive smoke script.
Output must stay outside the checkout; temporary builder scratch is kept under the supplied output
directory rather than the system temp directory. The archive exists only long enough for the same
host to stage it (or for `installStagedDir` to publish `--staged-dir-out` directly) and, when
another same-OS host opted in via `archiveFrom` and portability checks pass, to deliver it over
SFTP before the build cache is removed (or, during a `requireArchive: true` Retry redelivery or
targeted `stage-host` `build-for-delivery`, inside an ephemeral `redeliver-<target>-<uuid>` or
`build-for-delivery-<target>-<uuid>` scratch directory solely for SFTP delivery without
reinstalling the source, removed right after).

## Service launcher hooks (`apps/server/src/serviceLauncherHooks.ts`)

Fork host launchers wire three safeguards through `apps/server/src/serviceLauncherHooks.ts`:

- **Zero-migration trial DB backup skip:** before starting a queued trial update,
  `probeTargetSkipsDatabaseBackup` runs the staged target's `__service-preflight --database-path
  <db> --launcher-protocol <protocol> --reject-pending-migrations` (15-second timeout). When both
  migration ledgers already match the target build, the launcher skips the pre-update database copy;
  any error, timeout, or pending migration fails safe and takes the normal backup.
- **Lock-verified handoff wait (`HOME_OWNED_EXIT_CODE = 78`):** when a server exits with code `78`
  (home owned) or starts while `server-owner.sqlite` holds an active exclusive lock and a fresh
  `runtime/desktop-update-in-progress` marker (60-second TTL) is present, the launcher polls gently
  until the lock clears or the TTL expires instead of exiting or racing. This keeps update handoffs
  clean and unblocks automatic launcher self-upgrades and old-runtime pruning.
- **Crash-loop diagnostic bundles:** after 2 or more unexpected active exits within 60 seconds, the
  launcher writes a redacted diagnostic bundle (last 120 log lines with tokens/keys/cookies
  stripped) under `<t3Home>/userdata/crash-bundles`, keeping the 10 most recent bundles.

## Detached macOS `launchd` server (opt-in)

On macOS, `scripts/tjn-mac-server-launchd.ts` manages an optional detached `launchd` LaunchAgent
(`dev.neuman.t3code.server`) so the Mac's local T3 server runs independently of the Electron UI:

```sh
node scripts/tjn-mac-server-launchd.ts status
node scripts/tjn-mac-server-launchd.ts install [--dry-run]
node scripts/tjn-mac-server-launchd.ts upgrade-if-idle [--force]
node scripts/tjn-mac-server-launchd.ts pair
node scripts/tjn-mac-server-launchd.ts uninstall [--dry-run]
```

- `install` clones `/Applications/ndev.t3code.app` via APFS copy-on-write (`cp -cR`) into
  `~/.t3/runtime/mac-server-snapshot/ndev.t3code.app` (falling back to `~/.t3/runtime/current/t3`
  if the app bundle is absent), writes `~/Library/LaunchAgents/dev.neuman.t3code.server.plist`
  respecting `serverExposureMode` (`127.0.0.1` vs `0.0.0.0` on port `3773`), and bootstraps the
  agent via `launchctl`.
- Turning off **Local environment** (`localEnvironmentEnabled: false`) in Desktop Settings and
  pairing Desktop via `pair` lets Mac UI updates swap and restart in ~2 seconds with zero local
  session loss.
- `upgrade-if-idle` refreshes the APFS snapshot from `/Applications/ndev.t3code.app` and kickstarts
  the LaunchAgent once no local runs are active (or immediately with `--force`).
- `uninstall` boots out the LaunchAgent and removes its plist cleanly.
- Set `T3CODE_LAUNCHD_LABEL` to override the LaunchAgent label (default:
  `dev.neuman.t3code.server`) and `T3CODE_APP_BUNDLE_PATH` to override the macOS `.app` bundle path
  (default: `/Applications/ndev.t3code.app`).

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

The fork has no GitHub workflows of its own. The desktop app does every upstream merge and every
build.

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
