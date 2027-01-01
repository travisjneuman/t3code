# Getting Started with the Fork

This guide takes you from a fresh single-machine setup in five minutes to optional multi-host fleet
orchestration, a detached macOS `launchd` server, and rebranding or extending your own fork.

For how fork behavior differs from official [T3 Code](https://github.com/pingdotgg/t3code), see
[Where ndev.t3code differs from T3 Code](./fork-behavior.md). For day-to-day upstream sync and
desktop updates, see [Build and update ndev.t3code](./fork-updating.md).

---

## 1. Single-Machine Quickstart (5 Minutes, Zero Fleet Config)

The fork works out of the box on a single machine with **no fleet inventory or remote hosts**.

### Prerequisites

- **Node.js** matching `engines.node` in [`package.json`](../../package.json)
- **[Vite+](https://viteplus.dev/guide/)** (`vp`)
- **Git**

### Clone and guard `upstream`

Clone the repository, inspect your local fork setup, and lock the `upstream` remote to `no_push` so
commits are never pushed accidentally to `pingdotgg/t3code`:

```bash
git clone https://github.com/travisjneuman/t3code.git
cd t3code

node scripts/fork-setup.ts status
node scripts/fork-setup.ts guard-upstream
```

`fork-setup.ts status` verifies your remotes, active fork identity, upstream push-guard, and
whether an optional host fleet config is present.

### Install dependencies and run locally

Set `PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1` so dependency installation never downloads standalone
Playwright browser binaries:

```bash
PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1 vp i
vp run dev
```

`vp run dev` launches the local server and web client together.

### Build a local desktop app or installer (optional)

```bash
# macOS (Apple Silicon)
vp run dist:desktop:dmg:arm64

# macOS (Intel)
vp run dist:desktop:dmg:x64

# Linux (AppImage, x64)
vp run dist:desktop:linux

# Windows (NSIS installer)
vp run dist:desktop:win:x64     # or dist:desktop:win:arm64
```

Packaged installers are written to `release/`. Keep the checkout in place after installing on macOS
so in-app **Sync & Build** updates can build directly from it.

The fork uses its own desktop app identity, so it installs alongside official T3 Code while sharing
the `~/.t3` data directory (threads, settings, and provider auth carry over—run one desktop app at
a time).

---

## 2. Providers & Local Customization

Every upstream provider stays enabled and available by default—nothing is stripped or blocked in
fork code:

- **Upstream providers:** Codex, Claude, Grok Build, Cursor, GitHub Copilot, OpenCode, Pi, Muse,
  Kiro, Fx, and Antigravity (plus ACP Registry agents in **Settings → Providers → Add provider**).
- **Optional fork provider:** **Hermes Agent** ([Hermes guide](./hermes.md)).

### Hide or disable providers you don't use (`removable-providers`)

You can tailor the provider list per machine without touching code:

1. Open **Settings → Providers**.
2. Remove or disable any provider you do not use locally.
3. Existing session history and usage records on disk remain untouched.
4. Re-add a hidden provider at any time under **Settings → Providers → Add provider**.

---

## 3. Optional Multi-Host Fleet Mode (Bring Your Own Machines)

Multi-host orchestration is completely optional and stays dormant when no host inventory exists.

### Initialize your private host inventory

Create an external host inventory outside the repository from the tracked template so personal SSH
aliases, hostnames, and local paths are never committed:

```bash
node scripts/fork-setup.ts init-hosts
```

This initializes `~/.config/t3code-hosts.json` from `scripts/tjn-hosts.example.json` (existing
inventories at `~/.config/t3code-fork/hosts.json` remain supported as well). Fill in each machine's
SSH alias, OS (`linux` or `win32`), checkout path, T3 home directory, separate build cache, Node
prefix, and service definition.

### Core fleet commands

All fleet orchestration runs through `scripts/tjn-hosts.ts`:

```bash
# Check host health, runtime versions, and service status across your fleet
node scripts/tjn-hosts.ts doctor

# Inspect CPU, RAM, T3 server RSS, SQLite + WAL size, Linux btrfs extents, and active agents
node scripts/tjn-hosts.ts doctor --resources

# Build and stage the exact pushed commit on every configured host
node scripts/tjn-hosts.ts build-local --expect-sha <full-sha>

# Upgrade host service launchers when SERVICE_LAUNCHER_PROTOCOL changes (preview with --dry-run first)
node scripts/tjn-hosts.ts service-install --all --dry-run
node scripts/tjn-hosts.ts service-install --all --confirm-idle

# Run post-rollout health, parity, and soak verification
node scripts/tjn-hosts.ts doctor --post-monty --soak-seconds 15

# Run an end-to-end fleet rollout and verification pass
node scripts/tjn-hosts.ts full-monty --dry-run
node scripts/tjn-hosts.ts full-monty --soak-seconds 15
```

### Build once per OS with `archiveFrom` sibling delivery

By default, every configured host compiles its own native server (reusing compiled web/server
`dist` deltas and sidecar `fork-build.json` SEA caches to avoid redundant work). If you have
lighter Linux or Windows machines of the same OS and CPU architecture, configure `archiveFrom` on
the receiving host entry:

- The source host builds once, checks compiler/Cargo flags for CPU portability, and transfers the
  archive over host-to-host SFTP.
- The receiving host verifies the SHA-256 checksum, launcher protocol, and approved
  `archiveFrom.nativeManifests` digest before staging.
- Add `requireArchive: true` on the receiving host entry to fail closed instead of falling back to
  a local build on that machine.

See [Fork host builds and updates](../operations/fork-host-releases.md) for the full fleet
reference.

---

## 4. Optional Detached macOS `launchd` Server

By default, the macOS desktop app runs an embedded local server, so UI restarts wait for active
local agent runs to finish. Running the local server as a detached `launchd` LaunchAgent decouples
the server from Electron so Mac UI updates swap and restart in ~1–2 seconds with **zero local
session loss**.

```bash
# Inspect LaunchAgent state, APFS snapshot version, HTTP :3773 health, and desktop settings
node scripts/tjn-mac-server-launchd.ts status

# Stage an APFS copy-on-write snapshot, write the LaunchAgent plist, and load it (supports --dry-run)
node scripts/tjn-mac-server-launchd.ts install

# Mint a 1-click pairing URL to connect Desktop to the detached server
node scripts/tjn-mac-server-launchd.ts pair

# Refresh the APFS snapshot after a desktop update and restart once local runs are idle
node scripts/tjn-mac-server-launchd.ts upgrade-if-idle

# Remove the LaunchAgent if returning to the embedded local server
node scripts/tjn-mac-server-launchd.ts uninstall
```

After running `install`, open **T3 Desktop → Settings**, turn **Local environment** off
(`localEnvironmentEnabled: false`), and pair with the URL printed by `pair`.

### Customizing the LaunchAgent label and app bundle

If you rebrand or install the desktop bundle under a different name or path, override the defaults
via environment variables:

- `T3CODE_LAUNCHD_LABEL` — custom `launchd` LaunchAgent label (default: `dev.neuman.t3code.server`)
- `T3CODE_APP_BUNDLE_PATH` — custom macOS `.app` bundle path (default: `/Applications/ndev.t3code.app`)

---

## 5. Rebranding & Extending Your Own Fork

The fork is structured as a plug-in layer on top of upstream T3 Code so rebranding, selecting
features, and pulling upstream updates stay low-friction.

### Single-file fork identity

- **[`packages/shared/src/forkConfig.ts`](../../packages/shared/src/forkConfig.ts)** — centralized
  fork GitHub repository (`DEFAULT_FORK_REPOSITORY`) and push-safe owner (`DEFAULT_FORK_OWNER`).
  Override at runtime without editing source via:
  - `T3CODE_FORK_REPOSITORY=your-org/your-t3code`
  - `T3CODE_PUSH_SAFE_OWNERS=your-org` (comma-separated list of allowed GitHub owners)
- **[`packages/shared/src/branding.ts`](../../packages/shared/src/branding.ts)** — product display
  name (`PRODUCT_NAME`).

### Selecting add-ons

Every fork feature, fix, and distribution add-on is declared in [`fork/addons.json`](../../fork/addons.json).
To choose which add-ons compile into your build:

1. Edit [`fork/addons.config.json`](../../fork/addons.config.json) (`"all"` or an array of add-on
   IDs; `core` and transitive `dependsOn` are added automatically).
2. Apply your selection and regenerate extension-point regions:

   ```bash
   node scripts/fork-addons.ts
   ```

3. Rebuild the app. Use `node scripts/fork-addons.ts --verify` whenever you add or edit fork files
   to verify manifest ownership and inline `Fork add-on(<id>)` markers.

See [Fork add-ons](../internals/fork-add-ons.md) for the full add-on and extension-point architecture.

### Plug-in 10-language i18n overlays

Fork-only UI strings live in separate translation overlays across all 10 non-English locales
(`de`, `es`, `fr`, `ja`, `ko`, `pl`, `pt-BR`, `ru`, `sv`, `zh`, plus `en`) with **zero edits to
upstream `translations/*.json`**:

- **Web client:** [`apps/web/gt.fork.config.json`](../../apps/web/gt.fork.config.json) →
  `apps/web/src/i18n/fork-translations/<locale>.json`
- **Desktop main process:** [`apps/desktop/gt.fork.config.json`](../../apps/desktop/gt.fork.config.json) →
  `apps/desktop/src/i18n/fork-translations/<locale>.json`

Wrap fork UI copy in GT (`<T>`, `useGT()`, `msg`) and place translations in the matching
`fork-translations/` overlay so upstream translation merges never conflict.

### Using any AI coding agent cleanly

Every major AI coding agent and harness reads the same repository standards automatically:

- [`AGENTS.md`](../../AGENTS.md) (shared agent instructions)
- [`CLAUDE.md`](../../CLAUDE.md) (imports `@AGENTS.md`)
- [`.github/copilot-instructions.md`](../../.github/copilot-instructions.md) (GitHub Copilot)
- [`.cursor/rules/fork-standards.mdc`](../../.cursor/rules/fork-standards.mdc) (Cursor)
- [`docs/internals/fork-agent-standards.md`](../internals/fork-agent-standards.md) (authoritative
  fork engineering contract)

---

## 6. Quick Troubleshooting FAQ

### Port `3773` is busy or the server exits with a home lock error

Only one T3 server process may own a given data directory (`~/.t3`, guarded by
`server-owner.sqlite`; a conflicting server exits with code `78`).

- If official T3 Code, the fork desktop app, or the detached `launchd` server is already running,
  either stop the other instance or connect to it with `t3 pair` (or
  `node scripts/tjn-mac-server-launchd.ts pair`).
- For an isolated local development server that won't collide with your installed app, run with a
  dedicated home directory: `vp run dev --home-dir .t3`.

### SQLite database (`statev2.sqlite`) is growing large

Live servers use `auto_vacuum = INCREMENTAL`, passive WAL checkpoints, and lossless `zstd`
cold-archive compaction automatically. To inspect sizes or run a safe offline compaction on a
configured host (which verifies free disk ≥ 2× DB size, stops the service cleanly, runs `VACUUM` +
WAL truncate + `PRAGMA optimize`, and restarts):

```bash
node scripts/tjn-hosts.ts doctor --resources
node scripts/tjn-hosts.ts doctor --db-breakdown
node scripts/tjn-hosts.ts compact <host> --dry-run
node scripts/tjn-hosts.ts compact <host> --confirm-idle
```

### Upstream merge conflicts

Routine conflicts in translation catalogs, `package.json`, `knip.jsonc`, and `routeTree.gen.ts` are
resolved deterministically by the `.gitattributes` merge driver (`scripts/git-merge-driver.ts`). If
a manual conflict remains:

- Keep fork changes isolated to fork-owned files and thin 1–3 line `// Fork add-on(<id>)` hooks so
  re-applying a hook after an upstream refactor is straightforward.
- To back out cleanly and retry later, run `git merge --abort`.
- See [Build and update ndev.t3code](./fork-updating.md#repair-agents) for automated repair-agent
  configuration.

### Windows SSH & `tar` tips

- Use Windows OpenSSH (`sshd`) with key-based authentication and absolute paths in your host
  inventory. Configure `nodePrefix` and `env` in your host entry so non-interactive SSH sessions
  find Node.js and `vp` cleanly.
- On Windows hosts, ensure Windows' built-in `bsdtar` (`C:\Windows\System32\tar.exe`) takes
  precedence over Git Bash's GNU `tar` when building or extracting zip archives
  (`zip:compression-level=1`).
- Never pass cross-compilation `--target` flags during native Windows server builds; let each
  Windows host compile natively (or receive a verified archive via `archiveFrom`).
