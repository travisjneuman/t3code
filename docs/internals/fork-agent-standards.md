# Fork Agent Engineering Standards

Authoritative engineering contract for every AI coding agent, harness, and model working in this
fork (including Antigravity, Claude Code, Codex, Cursor, GitHub Copilot, Pi, OpenCode, and Hermes).
Follow this document alongside [`AGENTS.md`](../../AGENTS.md) and
[`docs/internals/fork-add-ons.md`](./fork-add-ons.md).

## 1. Plug-in / Add-on First Architecture

- Put all new fork logic, state, services, and UI in fork-owned modules and declarative extension
  points registered in [`fork/addons.json`](../../fork/addons.json).
- Limit edits to upstream files to thin 1–3 line hook calls at stable integration points (an
  import, registry/layer spread, fallback slot check, or single hook/helper call), tagged inline
  with `// Fork add-on(<id>)`.
- Never inline multi-line fork business logic, helper functions, or UI components inside upstream
  files. Extract substantial logic into sibling `*Hooks.ts` modules, `core` registries, or
  [`forkSlots.ts`](../../apps/web/src/forkSlots.ts) fallback slots.
- Keep `core` free of direct feature imports (use extension-point registries instead) and keep
  `dependsOn` acyclic.
- Prefix non-route helper files placed under `apps/web/src/routes/` with `-` (for example,
  `-forkRootRouteHooks.tsx`) so TanStack Router's file-based route generator ignores them instead of
  registering them as routes.

## 2. Manifest Discipline

- Register every new fork-owned file (`files` or `tests`) and every modified upstream file
  (`hooks`, `unmarkedUpstreamEdits`, or `upstreamDeletions`) under its add-on in
  [`fork/addons.json`](../../fork/addons.json) in the same change.
- Follow all conventions in [`docs/internals/fork-add-ons.md`](./fork-add-ons.md):
  - Every fork-owned file outside `fork/` belongs to exactly one add-on.
  - Database schema changes belong in [`ForkMigrations.ts`](../../apps/server/src/persistence/ForkMigrations.ts)
    (`fork_sql_migrations`), touching only fork-owned tables—never upstream's migration list.
  - New fork RPC methods declare matching scopes in both
    [`forkRpcScopes.ts`](../../apps/server/src/auth/forkRpcScopes.ts) and (for mutations)
    [`forkClientRpcScopes.ts`](../../packages/contracts/src/forkClientRpcScopes.ts).
  - Never hand-edit the generated add-on table in `.github/README.md`; update `fork/addons.json`
    and let `node scripts/fork-addons.ts` manage the table.

## 3. Public Fork Portability

- Never hardcode personal hostnames, usernames, emails, private LAN IPs, private local paths, or
  personal fleet topology in tracked source code, scripts, or documentation.
- Single-machine setups must work out of the box with zero fleet configuration.
- Externalize optional multi-host fleet definitions to `~/.config/t3code-hosts.json` (template:
  `scripts/tjn-hosts.example.json`; initialize with `node scripts/fork-setup.ts init-hosts`).
- Externalize repository, push-safety, and macOS LaunchAgent identity overrides to environment
  variables: `T3CODE_FORK_REPOSITORY`, `T3CODE_PUSH_SAFE_OWNERS`, `T3CODE_LAUNCHD_LABEL`, and
  `T3CODE_APP_BUNDLE_PATH` (plus `T3CODE_RELEASE_REPOSITORY` / `T3CODE_RELEASE_BASE_URL` for
  release mirrors).

## 4. Upstream Provider Parity

- Never delete, block, or hard-disable upstream providers (such as Grok, Cursor, Claude, Codex,
  Copilot, OpenCode, or Pi) in fork code.
- Keep all upstream providers available by default and let each user disable or remove unused
  providers locally in **Settings → Providers** via `removable-providers`.

## 5. Plug-in i18n Parity

- Wrap all fork-owned user-visible UI copy in GT (`<T>`, `useGT()`, `msg`).
- Never add `oxlint-disable t3code/no-untranslated-copy` (or equivalent suppression comments) to
  fork UI files.
- Store fork-only translations across all 10 non-English locales in the dedicated plug-in overlay
  catalogs rather than editing upstream `translations/*.json`:
  - **Web:** configured in [`apps/web/gt.fork.config.json`](../../apps/web/gt.fork.config.json) →
    `apps/web/src/i18n/fork-translations/<locale>.json`
  - **Desktop main:** configured in
    [`apps/desktop/gt.fork.config.json`](../../apps/desktop/gt.fork.config.json) →
    `apps/desktop/src/i18n/fork-translations/<locale>.json`

## 6. Performance, SQLite & Trace Discipline

- Use `Effect.fnUntraced` in hot inner loops instead of allocating tracing spans per iteration or
  record.
- Avoid N+1 SQL queries; batch lookups and keep queries indexed.
- Bound every in-memory cache with both a TTL and a maximum entry/byte cap (or LRU eviction).
- Avoid unguarded polling timers: park or pause pollers when windows/servers are idle or hidden,
  and deduplicate concurrent in-flight probes.
- Preserve SQLite storage hygiene: keep `auto_vacuum = INCREMENTAL`, bounded
  `PRAGMA incremental_vacuum` passes, passive WAL checkpoints while active work is running, and
  lossless `zstd` cold-archive compaction.

## 7. Upstream & Git Safety

- Never push to, open pull requests against, or target upstream (`pingdotgg/t3code`).
- Keep upstream documentation untouched (`README.md`, upstream sections of `AGENTS.md`,
  `CONTRIBUTING.md`, and upstream pages under `docs/`). Document fork behavior and internals in
  fork-owned docs (`docs/user/fork-behavior.md`, `docs/internals/fork-*.md`).
- Keep `PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1` in effect; never download Playwright browsers or
  invoke Playwright, Puppeteer, Selenium, or WebDriver directly.
- Respect the zero-unrequested-testing policy: do not add or run tests, lint, typechecks, check
  scripts, validation builds, deployment dry-runs, or extra browser verification unless the
  maintainer explicitly requests them for a specific scope.
