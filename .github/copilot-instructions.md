# Repository Instructions

Follow [`AGENTS.md`](../AGENTS.md) and
[`docs/internals/fork-agent-standards.md`](../docs/internals/fork-agent-standards.md) for all work
in this fork.

Key fork rules:

- **Plug-in first:** Put new fork logic in fork-owned modules and extension points registered in
  `fork/addons.json`. Keep upstream file edits to thin 1–3 line hooks marked `// Fork add-on(<id>)`.
- **Public portability:** Never hardcode personal hostnames, usernames, emails, private paths, or
  fleet topology. Fleet config lives in `~/.config/t3code-hosts.json` (template:
  `scripts/tjn-hosts.example.json`); repo overrides use `T3CODE_FORK_REPOSITORY` and
  `T3CODE_PUSH_SAFE_OWNERS`.
- **Provider & i18n parity:** Keep all upstream providers available (users disable unused ones via
  Settings), wrap fork UI copy in GT (`<T>`, `useGT()`, `msg`) without lint suppressions, and
  store fork translations in `apps/web/src/i18n/fork-translations/<locale>.json`.
- **Performance & safety:** Use `Effect.fnUntraced` in hot inner loops, avoid N+1 SQL and
  unguarded polling, bound all caches, preserve SQLite `auto_vacuum = INCREMENTAL` / cold-archive
  hygiene, never push to or open PRs against upstream (`pingdotgg/t3code`), keep
  `PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1`, and do not add or run unrequested tests, lint, typechecks,
  or builds.
