# OpenBot archive

_Fork add-on (`openbot`)._ Read-only access to historical OpenBot usage statistics and
conversations stored in `openbot.db`, locally or over SSH. Usage: [user guide](../user/openbot.md).

The live OpenBot provider has been retired: `@t3tools/provider-openbot` registers no driver in
`builtInDrivers.ts`, renders no OpenBot sidebar section, sends no messages through OpenBot's Local
scripts API, and runs zero live background polling. Its footprint in upstream files is limited to
usage integration, provider/model metadata, and docs, all marked `Fork add-on(openbot)` and listed
in [`fork/addons.json`](../../fork/addons.json).

## Package layout

[`packages/provider-openbot/src/server/`](../../packages/provider-openbot/src/server) holds three
read-only server modules:

- [`host.ts`](../../packages/provider-openbot/src/server/host.ts): opens `openbot.db` with
  `node:sqlite` (`{ readOnly: true }`, `PRAGMA busy_timeout = 100`) locally, or runs the same
  read-only SQLite queries on a remote machine over SSH (`ControlMaster=auto`, `ControlPersist=60`,
  except Windows). Also exports `resolveOpenBotLocations`, which discovers archive locations from
  active or disabled OpenBot provider settings (honoring explicit `usageAccess === "denied"`),
  persisted usage-cache locations, `~/.t3/userdata/settings.json` fallback,
  `T3_OPENBOT_SSH_HOST` / `T3_OPENBOT_CONFIG_DIR` environment variables, or an existing local
  `openbot.db`.
- [`db.ts`](../../packages/provider-openbot/src/server/db.ts): read-only SQL queries and row
  mappers (`readDirectory`, `readHistory`, `readMessagesForThreads`, `rowEntries`) that turn
  OpenBot's `projection_agents`, `projection_threads`, and `projection_thread_messages` tables into
  T3 message, reasoning, tool, and notice entries.
- [`usage.ts`](../../packages/provider-openbot/src/server/usage.ts): `openBotUsageReader`, which
  reads `agent_usage_records` incrementally by `rowid` and persists records into
  `<stateDir>/openbot-usage-cache-v1.json`.

## Usage archive and zero-churn cache guard

`openBotUsageReader` sets `readsDisabledInstances: true` so `UsageService` (via
`usageServiceHooks.ts`) continues counting historical OpenBot usage even when OpenBot is disabled
or removed from **Settings → Providers**. A zero or missing `estimated_cost_usd` falls back to
shared pricing.

To avoid redundant multi-megabyte JSON reads/writes and SQLite opens on retired archives:

- `openbot-usage-cache-v1.json` is loaded once per `stateDir` into an in-memory map, and window
  queries are memoized by `(recordsVersion, windowStartMs)` without re-parsing the disk cache on
  subsequent scans.
- For local databases, each source stores a `SourceFileFingerprint` (`path`, `size`, `mtimeMs`,
  plus `-wal` `size` and `mtimeMs` when present). When the fingerprint matches — or when a retired
  local `openbot.db` is no longer on disk while cached records exist — `readRecords` short-circuits
  without opening SQLite or rewriting `openbot-usage-cache-v1.json`.
- `scanSource` never polls: it queries `openbot.db` only on explicit refresh, first uncached load,
  or a widened retention window, with a 10-minute backoff (`FAILURE_RETRY_MS`) on failures.
- When new rows are read, `persistDiskCache` writes atomically via a temp file + rename and skips
  disk writes when nothing mutated.

## Other Agents and Session Search archive

[`openbotSource.ts`](../../apps/server/src/external-sessions/openbotSource.ts) exposes historical
OpenBot conversations read-only inside **Other Agents** and Command Palette **Session Search** so
past chats stay browsable and exportable without a live OpenBot runtime:

- Uses `openbot.db` read-only via `OpenBotDb` and `OpenBotHost`, with the same local `openbot.db` /
  `-wal` fingerprint guard, a 30-minute directory cache TTL, a 10-minute failure backoff, and zero
  live polling.
- Persists a read-only directory index (`index.json`) and JSONL transcript mirrors under
  `<stateDir>/openbot-archive-transcripts/` so archived conversations remain readable and full-text
  searchable even when the original `openbot.db` host is offline.
- Depends on `other-agents` (`ExternalSessions`) for rendering and search integration.
