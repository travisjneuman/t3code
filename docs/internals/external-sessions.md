# External sessions (fork add-on)

The sidebar's "Other Agents" section lists sessions from agents running outside T3 — **Claude
Code**, **Codex**, **Grok**, **Pi**, **Antigravity** (App, IDE, CLI, and Backup), **OpenCode**,
**GitHub Copilot CLI**, and archived **OpenBot** — in a CLI, desktop app, or IDE extension.
Opening one shows the session live, laid out like a T3 thread. An idle Claude, Codex, Grok or Pi
session can be continued in T3, which binds an ordinary thread to that same session.

## Decisions

- **Each source reads its agent's default home (plus documented env overrides where supported).**
  One adapter per store lives in
  [`apps/server/src/external-sessions/`](../../apps/server/src/external-sessions):
  - `claudeSource.ts` (`~/.claude/projects`)
  - `codexSource.ts` (`~/.codex/sessions`)
  - `grokSource.ts` (`~/.grok/sessions`)
  - `piSource.ts` (`~/.pi/agent/sessions`)
  - `antigravitySource.ts` (`~/.gemini/antigravity`, `antigravity-ide`, `antigravity-cli`,
    `antigravity-backup`, plus `ANTIGRAVITY_HOME`, reading `conversation_summaries.db` and live
    JSONL transcripts under `brain/<id>/.system_generated/logs/transcript.jsonl`)
  - `opencodeSource.ts` (`~/.local/share/opencode`, `XDG_DATA_HOME/opencode`, `OPENCODE_DATA_DIR`,
    read-only SQLite + legacy JSON with optional JSONL mirrors under
    `<stateDir>/opencode-transcripts/`)
  - `copilotSource.ts` (`~/.copilot/session-state` and legacy `~/.copilot/sessions`,
    `COPILOT_HOME`, read-only `events.jsonl`)
  - `openbotSource.ts` (read-only historical `openbot.db` with cached index and JSONL mirrors under
    `<stateDir>/openbot-archive-transcripts/`, DB fingerprint guard, 30-minute directory TTL, zero
    live polling; see [OpenBot archive](./openbot.md))
    Continue already matches a transcript to a provider instance by that instance's configured home
    (`CODEX_HOME`, `CLAUDE_CONFIG_DIR`, or `GROK_HOME`), or the host's, so a machine with a custom
    home can continue sessions the list never shows.
- **Read the providers' own session stores; write them only to delete.** Watching a session writes
  nothing to T3's database (OpenCode and OpenBot mirrors live in T3's own state directory and never
  touch the source app's files); only an explicit continue, and the sync of a continued thread,
  write to T3's SQLite store. Delete is the one write to a source store, and it refuses a running
  session and one a T3 thread continues. Codex deletes its own through `thread/delete`; the Claude,
  Grok and Pi sources name their files (`sessionFiles`), which are removed only when strictly under
  a source root, and a Claude session's Claude desktop records go too, or that app would list a
  session with nothing behind it. Antigravity, OpenCode, Copilot CLI, and OpenBot archive have no
  `sessionFiles` and are read-only.
- **Render with the thread timeline, not a second transcript.** The view feeds the messages to
  the standard `MessagesTimeline` as runless timeline entries: user and assistant text become
  message entries, and each tool line becomes a work entry. The header and the docked
  composer-shaped block reuse the chat view's classes and `ComposerSurface`, so switching
  between a thread and a session keeps the same geometry; the block's send slot holds Continue. Markdown, width, folding, scrolling and theming therefore follow upstream
  changes for free. Actions that need a T3 run, such as fork, revert, diffs and citations, get
  no-ops, so they never render.
- **Continue binds the session in place; it never copies or moves it.** The thread's provider
  thread points at the native session with a strong ref, so the next turn resumes that session id
  in its own files and config home, and the user can return to the other app afterwards. The cwd
  is the project root, which is the session's own cwd. Per driver:
  - Claude resumes by session id under the instance's `CLAUDE_CONFIG_DIR`. The provider thread
    also gets a weak conversation head at the transcript's newest main-chain entry, because the
    adapter opens a session that has no T3 turns with `sessionId`, which Claude refuses for an id
    that already exists. The head makes it `resume` at that entry; the adapter clears the head
    after the first completed turn.
  - Codex resumes with `thread/resume`. A shadow home links `sessions/` back to the shared home,
    so new rollout lines land in the same file.
  - Grok resumes through ACP `session/load` under `GROK_HOME` (default `~/.grok`). The provider
    thread id and item identity match what the ACP adapter creates, so its turns update this
    thread.
  - Pi resumes with `switch_session` by session file path, which is Pi's native id; Pi always uses
    `~/.pi/agent`, so any enabled Pi instance can resume it.
- **Continued history is "native", not "v1_import".** With `v1_import`, the first turn would also
  hand the whole history over as a legacy context handoff, on top of a provider session that
  already holds it. If the native resume fails, the adapter's fresh-session fallback still sends
  these runless items in its summary handoff, so nothing is lost. The fork's handoff checks read
  an `import:` thread as `v1_import` (see Constraints), so a provider switch, a fork or a side chat
  of a continued thread still carries the imported and synced history. The onboarding project
  import keeps `v1_import` and skips a continued thread as modified.
- **Continue is a single-session import, and only while the session is not running.** It writes
  the project (bootstrapped or reused), an active thread, its messages and the provider thread.
  For Claude and Codex it also writes the importer's runtime row and imported-transcript record.
  The thread id is `import:<instance>:<session>`, so a second continue, or a later project import,
  returns the same thread instead of duplicating it. For Claude and Codex the thread starts at the
  session's last reasoning effort, read from its store; Grok and Pi keep the session's own. Claude
  and Codex history comes from the
  importer's parser, Grok and Pi history from this add-on's own parsers (user and assistant text
  only). Two writers on one native session would interleave its transcript, so the server refuses
  while the session is running. Logic lives in
  [`continueExternalSession.ts`](../../apps/server/src/external-sessions/continueExternalSession.ts),
  which imports only exported pieces of upstream code.
- **Antigravity reads live transcripts and nests subagents, but stays watch-only.**
  [`antigravitySource.ts`](../../apps/server/src/external-sessions/antigravitySource.ts) reads
  `conversation_summaries.db` across App, IDE, CLI, Backup, and `ANTIGRAVITY_HOME`, streams live
  JSONL transcripts from `brain/<id>/.system_generated/logs/transcript.jsonl`, populates
  `parentId` from `parent_conversation_id` / `nesting_depth` so subagents nest collapsibly beneath
  their parent in the sidebar (`groupExternalSessions`), and filters out empty 0-step draft tabs.
  To keep reloads O(1), `reloadRoot` checks a stat fingerprint of `conversation_summaries.db` plus
  its `-wal` (`statDatabaseFingerprint`), ignores `-shm` writes (which SQLite readers can touch and
  trigger self-reloads on), and diffs per-entry fingerprints so only added, changed, or removed
  sessions re-summarize. T3 still runs Antigravity with a private per-instance `GEMINI_HOME`, so
  Antigravity sessions show the `separate-store` reason and remain watch-only.
- **Continued threads sync both ways.** T3's turns land in the native transcript because the
  provider resumes the session in place, so the other app sees them when it reloads or resumes.
  For the other direction,
  [`externalSessionSync.ts`](../../apps/server/src/external-sessions/externalSessionSync.ts) follows
  each continued thread's transcript for the server's lifetime and copies what the other app
  appends into the thread:
  - **Attribution is by time, not markers.** No store marks every line with its writer, so an entry
    is T3's when it falls inside a T3 run or provider turn window (a few seconds of slack each
    side), or, for Codex, when its turn id is one of T3's provider turns. Everything else came from
    the other app. Users alternate between apps, so the windows rarely overlap the other app's
    work; when they do, that work is taken as T3's and not copied.
  - **Passes wait for T3.** While the thread has an active run, a pass only retries later. It never
    reads T3's own output mid-turn, and a cursor never moves past lines it could not attribute.
  - **Copied messages sort after the run they followed.** Runless items normally sit in the band
    before every run. The sync allocates each item's position in the band of the latest run that
    started before it, before writing the event. The sink's own allocation keeps an existing
    position, so no upstream change is needed. Ids derive from the line's byte offset, so a crash
    between write and cursor save re-upserts the same items.
  - **A stale T3 process is let go.** After copying, the thread's idle provider sessions are
    detached through `provider-session.detach`, so the next T3 turn resumes the session from disk.
    Claude also gets its conversation head moved to the newest main-chain entry. Detach is skipped
    while the provider thread has pending background work.
  - **T3 does not release its session after every turn.** An idle T3 process writes nothing, the
    detach above covers the staleness, and releasing after each turn would cost a respawn on every
    turn.
  - **The cursor lives outside the database.** `<state dir>/external-sessions-sync.json` holds the
    byte offset per thread, always at a line start (for Grok, at the start of a reply that may
    still grow), plus Codex's open turn id. Threads continued before the sync existed catch up from
    the size continue recorded (Claude, Codex) or start at the current end (Grok, Pi).
  - **Watching costs nothing while idle.** One non-recursive watch per transcript directory, a
    short debounce, a size check before any read, and reads of appended bytes only, bounded per
    pass. A periodic size check covers a missed watch event.
  - **"Running elsewhere" is a warning, not a lock.** `externalSessions.subscribeRunningElsewhere`
    sends the set of continued threads whose transcript gained an entry from the other app in the
    last minute, or that hold an open Codex turn the other app started. The whole set goes out on
    subscribe and again only when it changes. The web composer shows a warning banner on those
    threads through `RunningElsewhereBanner.tsx`. Sending stays allowed. Only `import:` threads
    open the stream.
- **Zero-wake-storm watchers and untraced hot loops.** The registry is an `RcRef`. The first list
  or session subscriber starts the file watchers and initial discovery, which covers the last 14
  days (or every Codex thread still in `~/.codex/sessions`). To eliminate idle wake storms and
  trace-log bloat:
  - Periodic `livenessLoop` and `writesHeldOpen` polling park on sliding wake queues when zero UI
    subscribers are attached and zero sessions are running, waking immediately on file events or
    new subscribers.
  - `watchRoot` checks whether an optional store root exists before watching and skips rediscovery
    churn on missing roots until they appear.
  - Long-lived `watchRoot` loops and hot per-session `summarize` / `summarizePath` helpers use
    `Effect.fnUntraced` so idle watchers hold no perpetual open spans and batch scans never flood
    `server.trace.ndjson`.
  - Bursts of writes, such as a streamed reply, are batched into one re-read, and a watcher the OS
    drops restarts after a 30-second pause.
- **Sidebar grouping and completion alerts.**
  - [`ExternalSessionsSidebarSection.tsx`](../../apps/web/src/external-sessions/ExternalSessionsSidebarSection.tsx)
    nests child sessions under their listed parent (`groupExternalSessions`) and collapses settled
    automated `t3 MMDDYY HHMMSS` Pi merge-repair runs into a single **Sync repairs** group while
    keeping active or open repair runs visible at the top.
  - [`ExternalSessionAlertsHost.tsx`](../../apps/web/src/external-sessions/ExternalSessionAlertsHost.tsx)
    (`other-agents-alerts`) subscribes directly to the atom registry without re-rendering and emits
    a toast + OS notification when a running session settles, honoring T3's notification settings
    and suppressing alerts for subagent sessions.
- **Codex rollouts are also polled.** Codex Desktop keeps every loaded thread's rollout open while
  it appends, and macOS FSEvents report a write to an open file only when it closes. The watcher
  alone left a running Codex thread idle for as long as the app stayed open. Sources flagged
  `writesHeldOpen` have their listed files' mtimes checked every few seconds while the list is
  watched, and a change goes through the same re-read.
- **Older sessions open on demand.** A session subscribe for a key the registry lacks, such as an
  older [session search](./session-search.md) result, walks that one store once over search's
  90-day window
  ([`sessionHistory.ts`](../../apps/server/src/external-sessions/sessionHistory.ts)) and keeps
  only files named after the session id. The match is registered like a discovered session, so
  the existing watchers keep it current and it can be continued. The list still covers 14 days.
- **The live list carries only recent sessions; older rows are paged on request.** Each change
  re-sends the live list, so it holds only the sessions updated in the last few days, capped in
  count: a prefix of the full order. Discovery still covers 14 days.
  `ExternalSessionListResult.total` counts every
  listable session, so `total > sessions.length` marks a cut host. `externalSessions.listOlder` is
  a read-only request outside the live subscription. Its `{updatedAt, key}` cursor pages over the
  last published order: newest first, ties by key, at whole milliseconds so a cursor read back from
  the wire sorts where its session does. The client merges every host newest first and shows a row
  only when no cut host could still have an unread session ahead of it (each cut host's unread rows
  are older than its last loaded one), reading the next page from whichever host holds a wanted row
  back. The first page also keeps the live rows it continued from, so a row aging out of the live
  list never falls into a gap. Loaded pages are client-only and static, and are dropped when their
  host's cut ends.
- **Empty launches drop out.** A source marks a session with no real user prompt `empty` (Grok and
  Claude launches nobody typed into, Codex runs with only injected context). The list shows it
  while it is open or written within the hour, then hides it; a prompt brings it back with its
  title.
- **The transcript stream follows bytes, not files.** A session stream opens with the newest
  messages from a bounded tail of the transcript, then reads only the bytes appended after that.
  Messages are upserted by id, so a streamed reply grows in place. Each event is bounded on the
  wire, in messages and bytes per frame. A burst larger than a snapshot becomes a replacement
  snapshot marked `truncated`, so nothing is dropped without the client knowing.
- **Earlier messages are a request, not a bigger stream.** The view's Load more calls
  `externalSessions.readEarlier` with the oldest message it shows. The server reads back from the
  transcript's end in growing windows, up to a cap, until it has a page before that message, so
  the live stream stays small however long the session is. The message is found by id, or else by
  time, role and text start, because some stores number messages from where a read starts and
  give the same message another id in a longer read. Paging never reads back past the cap, so a
  very long transcript's oldest messages are not reachable from the view.
- **T3's own sessions are excluded.** The first two items below are `ownedSessionIds`, which
  session search reads too. That covers:
  - the native id of every provider thread on a live T3 thread, which covers threads T3 started
    and continued sessions; the exclusion is refreshed right after a continue, so the session
    leaves the list at once
  - ids in any provider runtime resume cursor, which covers imported sessions
  - cwds under the T3 home or worktrees (scratch threads)
  - Codex rollouts whose originator is T3
  - Codex subagent rollouts, which belong to their parent
- **Archive is T3 state only.** Archived keys live in
  `<state dir>/external-sessions-archive.json` (not SQLite, so upstream keeps its migration
  numbering), and the list leaves them out; the agent's own app keeps the session, so it can still
  be found there. A T3-archived session that writes again after its `archivedAt` while running is
  unarchived by the list's republish, so a session in use is never hidden. Archive used to call
  Codex's `thread/archive` too; entries from then carry `nativeArchived`, and unarchiving them
  still calls `thread/unarchive` through the enabled, unmanaged Codex instance whose shared home is
  `~/.codex`, with a failure returned as a warning. Each entry keeps its title, cwd and driver
  because those Codex rollouts left `sessions/`, where the list no longer finds them.
- **Claude desktop's archive is mirrored read-only.**
  [`claudeDesktopArchive.ts`](../../apps/server/src/external-sessions/claudeDesktopArchive.ts)
  keeps only `cliSessionId`, `isArchived`, and allowlisted metadata from the Claude app's
  `claude-code-sessions/*/*/local_*.json` records; account and bridge ids are dropped on parse.
  Those sessions leave the list and reach Settings › Archive with `archivedIn: "claudeDesktop"` and
  no Unarchive, because T3 never edits Claude's records; it only removes them when the session is
  deleted. The scan rides the list's republish (rate limited, only while the list is watched,
  re-reading only files whose mtime/size changed, with its in-memory file cache bounded to
  `MAX_CACHED_FILES = 4_000` entries) and covers only sessions the registry knows, since their
  titles come from the transcripts. A session whose transcript says `entrypoint: "claude-desktop"`
  but has no record there is left out: it was deleted in Claude, or it is a background `claude`
  run (a `/doctor` check, a probe) that inherited the desktop app's environment. Search still finds
  it. Without any records, nothing is filtered.
- **"Open in <app>" uses each app's own link, on the server's machine.**
  [`openInOrigin.ts`](../../apps/server/src/external-sessions/openInOrigin.ts) opens
  `claude://code/continue?session=local_<id>` for Claude desktop and `codex://threads/<id>` for the
  Codex app through `ExternalLauncher.launchBrowser`. Claude's link takes its own `local_<id>`, the
  record's file name, which the archive scan maps from `cliSessionId` for unarchived records; its
  handler ignores archived ones and needs deep links on and a signed-in app. `claude://resume`
  would import a CLI session as a new one, so it is not used. Ids are checked against what each
  handler accepts before they go in a URL. Terminal and IDE sessions have no link. The launcher
  runs on the server, so the web client offers "Open in" only when the environment resolves to
  local execution (`externalSessionOriginIsLocalAtom` in
  [`atoms.ts`](../../apps/web/src/external-sessions/atoms.ts), through upstream's
  `resolveRemoteOpenState`); for a remote host the app would open on that machine, out of the
  user's sight.
- **T3 does not stop sessions other apps run.** The other app owns the process and offers no
  stop call; signalling a process found by matching its arguments would be killing by pattern and
  could leave that app's session state broken. Stopping happens in the app, one click away through
  "Open in".
- **Stay mergeable with upstream.** All logic lives in the add-on folders: server
  `external-sessions/`, web `apps/web/src/external-sessions/` plus one route, and contracts
  `externalSessions.ts`. The contract exports the RPC tuple (`ExternalSessionsRpcs`), the scope
  map, and the subscription method type, so a new RPC never touches an upstream file. The RPC
  group, scopes, handlers, runtime layer, Settings › Archive panel, composer banner and menu icons
  go through the `core` fork registries ([fork add-ons](./fork-add-ons.md)). Upstream files gain
  only hooks marked `Fork add-on(other-agents)`: the sidebar mount and the "continued from" line
  on a thread row, the command palette line that appends [session search](./session-search.md)'s
  Other Agents group, the client subscription tag union, the `ChatView` banner stack, an export
  in `providerInstances.ts`, and the handoff checks in `ContextHandoffService.ts` and
  `Orchestrator.ts`. The route tree is regenerated from the fork route, unmarked.
  [`fork/addons.json`](../../fork/addons.json) lists them. Left out, the sidebar has no Other
  Agents section and imported threads hand off as upstream does.

## Constraints

- Store formats are private to each agent and can change. An adapter skips any line it can't parse
  instead of failing the stream.
- Antigravity sessions without a `brain/<id>/.system_generated/logs/transcript.jsonl` file are
  listed with metadata/title only.
- Secrets never cross the wire:
  - Adapters send only titles, cwd, model, user and assistant text, and a one-line summary of
    each tool call.
  - They never send reasoning, system prompts, or account fields such as Claude's bridge-session
    records.
  - They never read the `.key` files in the Claude registry or Codex `auth.json`.
- "Running" means the agent reports a turn in progress (Claude's session registry, whose live
  `~/.claude/sessions/<pid>.json` entry decides it when `kill(pid, 0)` finds the process, Codex
  `task_started` without a matching completion) or the transcript changed in the last minute. One
  Codex turn can write megabytes of tool output after its `task_started`, so a rollout's first
  read looks back well past its tail for it, and later writes read only the appended bytes. A
  turn whose end was never written stops counting after an hour of quiet. A
  session left open but quiet in another app reads as idle, so continue can't refuse it. The
  composer block asks the user to stop it there first.
- Continue reads the whole transcript up to a size cap. A larger one is read as its head and a
  long tail, which still covers the first prompt and the newest messages that history keeps. The
  agent resumes the full session from its own store.
- Synced messages are runless. Reverting or rolling back a T3 run does not hide them. A rewind in
  the other app shows up as more messages after the old ones.
  Message text is clipped at the same length as in the live view.
- If the other app and T3 write the same session at the same time, the other app's entries inside
  T3's window are not copied, and a detach can race a turn the user sends right then.
- A continued thread is "native" so its own provider resumes without replaying history, but
  upstream reads runless items as handoff context only for `v1_import` threads. In
  `Orchestrator.ts` and `ContextHandoffService.ts`, `handoffHistoryOrigin`
  ([`importedHistory.ts`](../../apps/server/src/external-sessions/importedHistory.ts)) also counts
  `import:` threads, so a switch to another provider, a fork and a side chat digest carry the
  imported and synced history; the first same-provider turn still skips it, because
  `shouldPrepareLegacyImportHandoff` keeps requiring `v1_import`.
- Turns run by another provider never reach the original session. When the thread switches back,
  the usual handoff delta goes into the resumed session, so the other app sees it from then on.
  "Hand back" (`handBack.ts`) is that switch as one message. It reads the original model
  selection from the thread's `thread.created` event, not the current one, and the origin
  instance from the `import:<instance>:<session>` thread id, so upstream onboarding imports get it
  too.
- "Move back to Other Agents" (`release` in `handBack.ts`) is the reverse of Continue: it archives
  the thread, and ownership skips archived `import:` threads in both the runtime rows and the
  provider-thread query, so the session is listed again. Thread ids are deterministic, so
  Continue on that session finds the archived thread and unarchives it instead of creating one.
  Deleting is not the way out: a deleted `import:` thread blocks Continue for that session.
- Mobile does not render this section or the running warning yet. The RPCs are
  environment-scoped, so they can be added later from the same contracts.
