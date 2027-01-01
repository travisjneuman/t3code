# Fork Architecture Map

Companion topology index for the fork. Upstream architecture constraints remain untouched in
[`01_architecture.md`](01_architecture.md); add-on rules live in
[`fork-add-ons.md`](fork-add-ons.md) and [`fork-agent-standards.md`](fork-agent-standards.md).

## Surfaces and Packages

| Layer          | Paths                                | Responsibility                                                                                                                                    |
| -------------- | ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| Server         | `apps/server/src/`                   | Node WebSocket RPC server, Effect services (`orchestration-v2`, `persistence`, `auth`, `mcp`), SQLite store (`statev2.sqlite`), provider adapters |
| Web            | `apps/web/src/`                      | React + TanStack Router SPA served locally by `t3` or wrapped by Electron                                                                         |
| Desktop        | `apps/desktop/src/`                  | Electron main/preload shell, local server runner, IPC bridge, native window lifecycle                                                             |
| Mobile         | `apps/mobile/`, `apps/mobile-nitro/` | React Native clients (untouched by fork add-ons; wire fields remain optional)                                                                     |
| Contracts      | `packages/contracts/src/`            | Effect Schemas for RPCs, capabilities, settings, and client permission guards                                                                     |
| Client Runtime | `packages/client-runtime/src/`       | Shared non-rendering client state, RPC clients, and connection/environment runtime                                                                |
| Shared         | `packages/shared/src/`               | Subpath-exported cross-surface utilities (no barrel exports)                                                                                      |
| Providers      | `packages/provider-*`                | Upstream drivers plus fork providers (`provider-hermes`, read-only `provider-openbot`)                                                            |

## Core Runtime Flow

1. **Environment ownership:** commands execute on the environment that owns the workspace. Never
   redirect settings writes across hosts; client preferences stay local.
2. **Durable intent:** `orchestration-v2/EventSink.ts` commits events, projections, receipts, and
   outbox atomically before notifying clients; `EffectWorker.ts` preserves per-thread lane order.
3. **Auth and guards:** client mutations use `createEnvironmentRpcCommand`, declare scopes in
   `CLIENT_GUARDED_RPC_SCOPES` / `forkClientRpcScopes.ts`, gate UI with `permissionAtom`, and
   enforce access in `RpcAuthorization.ts` / `forkRpcScopes.ts`.

## Fork Plug-In Architecture

- **Manifest:** `fork/addons.json` registers every fork-owned file, upstream hook, and extension
  point. Upstream edits stay 1–3 line calls tagged `// Fork add-on(<id>)`.
- **Extension registries:** `forkExports.ts`, `forkRpcs.ts`, `forkRpcHandlers.ts`,
  `forkServerLayers.ts`, `forkRuntimeLayers.ts`, `forkRootHosts.tsx`, `forkSlots.ts`,
  `ForkSidebarExtensions.tsx`, `ForkChatViewExtensions.tsx`, and `apps/desktop/src/fork/*`.
- **Storage isolation:** fork SQLite tables migrate only through `persistence/ForkMigrations.ts`
  (`fork_sql_migrations`), never editing upstream's migration list.
- **Portability:** single-machine operation works with zero fleet config; optional fleet topology
  lives out-of-repo in `~/.config/t3code-hosts.json` (template `scripts/tjn-hosts.example.json`).
