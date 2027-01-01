<div align="center">

<img src="https://raw.githubusercontent.com/travisjneuman/t3code/main/assets/ndev/apple-touch-icon.png" width="96" alt="ndev.t3code app icon" />

# ndev.t3code

**An unofficial fork of [T3 Code](https://github.com/pingdotgg/t3code) that follows the upstream nightly and adds its own features as separable add-ons.**

[![Fork of pingdotgg/t3code](https://img.shields.io/badge/fork_of-pingdotgg%2Ft3code-18181b?style=flat-square&logo=github)](https://github.com/pingdotgg/t3code)
[![Tracks upstream nightly](https://img.shields.io/badge/tracks-upstream_nightly-6d5bd0?style=flat-square)](#relationship-to-upstream)
[![Built for macOS](https://img.shields.io/badge/built_for-macOS-3f3f46?style=flat-square&logo=apple)](#build-install-and-update)
[![MIT license](https://img.shields.io/badge/license-MIT-3f3f46?style=flat-square)](https://github.com/travisjneuman/t3code/blob/main/LICENSE)

[Quickstart](https://github.com/travisjneuman/t3code/blob/main/docs/user/getting-started-fork.md) · [Upstream](#relationship-to-upstream) · [What's added](#whats-added) · [How it's built](#how-the-fork-is-built) · [Every add-on](#every-add-on) · [Build and update](#build-install-and-update) · [Use on your system](#using-this-fork-on-your-own-system-or-fleet) · [What stays upstream's](#what-stays-upstreams) · [Docs](#documentation-map)

</div>

---

ndev.t3code is T3 Code from **[pingdotgg/t3code](https://github.com/pingdotgg/t3code)** plus a set of add-ons, mostly for the desktop app. It is a personal fork, shared as-is. It is not affiliated with, endorsed by, or supported by T3 Tools Inc., Ping, or the T3 Code maintainers.

Everything T3 Code itself does (providers, threads, the composer, remote access, T3 Connect, the mobile app) comes from upstream unchanged, except where this page or [Fork behavior](https://github.com/travisjneuman/t3code/blob/main/docs/user/fork-behavior.md) says otherwise. To learn T3 Code itself, start at the [official project](https://github.com/pingdotgg/t3code).

## Relationship to upstream

**The fork follows upstream all the time.** Its `main` is upstream's code with the add-ons merged in, never a rewrite of it. The fork's desktop app checks for a new upstream nightly a minute after it starts and every 30 minutes after that, and merges it into the checkout's `main`. A sync button merges upstream's `main` directly, including changes that aren't in a nightly yet. In practice the fork takes several upstream merges a day, recorded as `chore(sync): merge upstream nightly …` and `chore(sync): merge upstream main …` commits.

**Changes go one way.** The fork only fetches from upstream. It never pushes to the official repository and never opens pull requests or issues there, and fork changes are not offered upstream. The update code refuses to run when `origin` points at the official repository, so a merge can only be pushed to a fork.

What that means for you:

- **Support.** The T3 Code maintainers don't support this fork, and the fork has no issue tracker. Before reporting a problem to upstream, reproduce it in official T3 Code; never report a fork add-on's behavior there.
- **Docs.** Upstream's documentation in [`docs/`](https://github.com/travisjneuman/t3code/blob/main/docs/README.md) and the root `README.md` are kept identical to upstream and apply to the fork as written. Fork pages are separate files, marked _Fork add-on_. Where the fork changes an upstream feature, [Fork behavior](https://github.com/travisjneuman/t3code/blob/main/docs/user/fork-behavior.md) says how, instead of the upstream guide being edited.
- **Versions.** A fork build carries the version of the upstream nightly it merged. **Settings → About** lists the fork add-ons the connected server was built with as **Fork add-ons**; an official server shows no such row.
- **Lag.** A new upstream feature reaches the fork at the next merge and build. A merge that conflicts with an add-on waits until a repair agent or the owner settles it.

## What's added

| Add-on                                                               | What it does                                                                             |
| -------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| [**Active Now Command Center**](#active-now-command-center)          | `Mod+Shift+A` live cross-host activity, completions, quota headroom, budgets and health  |
| [**Other Agents**](#other-agents)                                    | Follow, continue and hand back sessions you started in other agent apps                  |
| [**Hermes Agent**](#hermes-agent)                                    | Chat with a Hermes Agent running on this or another computer                             |
| [**OpenBot archive**](#openbot-archive)                              | Read-only historical OpenBot usage stats and Other Agents archive over `openbot.db`      |
| [**Agent instructions**](#agent-instructions)                        | Delegation, worker models, quota balancing, presets and agent rules as settings          |
| [**Fleet worker routing**](#fleet-worker-routing)                    | Load-aware auto-dispatch of read-only workers, delegation cache, failover and loop guard |
| [**Storage diet & auto-compaction**](#storage-diet--auto-compaction) | Lossless zstd Cold Archive, tool-image offloading, SQLite auto-compaction and retention  |
| [**Save to notes**](#save-to-notes)                                  | Files a thread into your notes folder or Obsidian vault                                  |
| [**Export a thread**](#export-a-thread)                              | Saves a thread's full record as Markdown or JSON                                         |
| [**Session details**](#session-details)                              | Model, context breakdown, MCP servers and changed files of any session                   |
| [**MCP hub**](#mcp-hub)                                              | Connects MCP agents that can't sign in with OAuth                                        |
| [**Upstream sync**](#upstream-sync)                                  | Deterministic upstream merges, fast Mac source builds and safe app swaps                 |
| [**Compact cards**](#compact-cards)                                  | Outlined sidebar cards in smaller text, about 23% shorter                                |
| [**Smaller changes**](#smaller-changes)                              | Projects across machines, sidebar, providers, usage, efficiency, maintenance and fixes   |

### Active Now Command Center

Press `Mod+Shift+A` (or click **Active now** in the sidebar) for a calm, zero-polling overview of everything running across your connected hosts; press `Mod+Shift+J` to jump straight to the next active or recently finished thread.

- Lists running threads and external agent sessions across every connected machine, plus recent completions needing eyes.
- Displays live provider quota headroom and **API Credit Budgets** (tracking fleet-scanned API spend against credit pools and monthly spend caps).
- Includes the **Fleet Health / Full Monty Telemetry Strip** with live disk/database status and 1-click safe online SQLite compaction.

[Guide →](https://github.com/travisjneuman/t3code/blob/main/docs/user/fork-behavior.md)

### Other Agents

Sessions started outside T3—from a terminal, desktop app, or IDE—are listed under **Other Agents** in the sidebar across **Claude Code**, **Codex**, **Grok**, **Pi**, **Antigravity** (App, IDE, CLI, and Backup with live JSONL transcripts and collapsible subagent nesting), **OpenCode**, **GitHub Copilot CLI**, and archived **OpenBot** conversations.

- Each session is one line: harness icon, title and age. Hover one for its folder, model and machine.
- Running sessions stay on top, even with the list collapsed. Settled automated `t3 MMDDYY HHMMSS` merge-repair runs collapse into a clean **Sync repairs** row while active or open runs stay visible at the top.
- Expanded, it shows the last 3 days' sessions; **Load more** adds 10 more at a time. In an open session, **Load more** brings in earlier messages.
- Follow any session live, receive non-intrusive completion alerts (respecting T3's notification settings and skipping subagents), or find sessions through the command palette, which searches other agents' messages too.
- **Continue in T3** turns a Claude, Codex, Grok, or Pi session into a normal thread with its history; the agent resumes the whole session while keeping the original session usable in its own app.
- **Hand back to** gives the session back to the agent it came from. **Move back to Other Agents** undoes the continue.
- Sessions from the Claude desktop app and the Codex app can be opened in those apps, and any session can be archived in T3 without touching the original app.

[Guide →](https://github.com/travisjneuman/t3code/blob/main/docs/user/other-agents.md)

### Hermes Agent

Talk to a [Hermes Agent](https://github.com/NousResearch/hermes-agent) from T3 over its API, whether it runs here or on another computer. Its chat platforms, cron jobs and CLI keep working.

- Sessions have their own section above Other Agents, named after the agent: your T3 threads and Hermes's own sessions, newest first. Pin the ones you want on top.
- A session started elsewhere opens in full, tool calls and reasoning included, and a cron job's session ends with the report it delivered to Discord or wherever it went.
- Start one from the section's **+**, or pick Hermes Agent in any new thread's model picker.
- Pick any model Hermes can use, per turn, from collapsible provider groups in the usual model picker. Groups and models carry their vendors' names, such as Codex with GPT-6.1-Sol. Providers whose terms rule out use from another app are never offered.
- Archive, unarchive and delete reach Hermes too. Hermes's config, keys and custom endpoints are editable in Settings.

[Guide →](https://github.com/travisjneuman/t3code/blob/main/docs/user/hermes.md)

### OpenBot archive

Read-only access to historical OpenBot usage statistics and conversations stored in `openbot.db` (locally or over SSH), with zero live provider registration, sidebar section, polling, or sending.

- **Usage:** historical OpenBot turns stay counted in **Usage → All time** and cached in `openbot-usage-cache-v1.json`, even after OpenBot is disabled or removed from **Settings → Providers**.
- **Other Agents & Session Search:** past OpenBot conversations stay browsable, searchable, and exportable under **Other Agents** and Command Palette search.

[Guide →](https://github.com/travisjneuman/t3code/blob/main/docs/user/openbot.md)

### Agent instructions

Set how agents work in **Settings → Threads**, in the Agents section, for all projects or one project at a time, without editing `~/.claude` or `~/.codex`.

- **Delegation** turns on orchestrator rules: the thread's agent hands work to workers with `delegate_task` when useful, or always. **Off (work alone)**, as in the Solo preset, makes it work alone, and T3 refuses its workers.
- Pick the **worker model** and separate **review** and **research** models; T3 uses them whenever an agent leaves out a target. **Fixed worker targets** makes T3 reject any other target.
- **Balance workers** spreads untargeted workers over two or more models by how far each subscription is ahead of its quota pace, automatically failing over across provider labs (including separate Antigravity Gemini and 3P quota buckets, plus passive NVIDIA NIM cooldown failover) when a limit ceiling is reached. **Main agent reserve** keeps room for the thread agent's own subscription.
- **Fleet worker routing** and **Tool-loop guard** add opt-in cross-host offload for read-only workers, git-fingerprinted read-only delegation caching, and verbatim repeating tool-loop detection (`advisory` or `interrupt`).
- **Starter workspace snapshot & smart log folding** prepend a cached `<= 10`-line git status/commit snapshot to delegated workers and fold oversized outputs (`> 24k` chars) losslessly into the zstd Cold Archive.
- Cap **parallel workers**, set the **delegation depth**, give each worker its own **worktree**, set a **worker time limit**, and set **review rounds**, **read-only reviewers**, and whether the orchestrator **handles git**. T3 enforces the cap, the depth, worktrees, and time limits.
- **Block native subagents** so agents use only T3 workers; T3 turns Claude's and Codex's own subagents off.
- Choose how agents **verify**, when they **commit and push**, what they **ask** you first, and how they **report**, then **Preview** exactly what agents receive.
- **Presets** (Solo, Orchestrator, Review-heavy, or your own) apply when picked and save back with one click, and the composer picks a preset for a single thread.
- **Additional instructions** and **provider instructions** take any other rules. Agents follow all of it over conflicting `CLAUDE.md` or `AGENTS.md` rules.
- Works with Claude, Codex, Pi, Grok, Cursor, Muse, OpenCode, Kiro, fx, Hermes Agent and agents added from the ACP Registry. Antigravity doesn't receive agent instructions.

[Guide →](https://github.com/travisjneuman/t3code/blob/main/docs/user/agent-instructions.md)

### Fleet worker routing

Opt-in load-aware auto-dispatch for read-only delegated workers (`research`, `review`, `readonly`, etc.) across idle linked fleet hosts holding the same project checkout.

- Configure **Preferred hosts** and **Avoid hosts** in **Settings → Agents** (and trigger manual handoff with **Send to best host** in the thread menu).
- A git-fingerprinted read-only **delegation cache** returns matching read-only results immediately when the workspace git state hasn't changed.
- **Quota-window failover** automatically routes around exhausted provider ceilings, while **Tool-loop guard** catches verbatim period 1–8 repeating tool cycles (`advisory` by default, opt-in safe turn `interrupt`).

[Guide →](https://github.com/travisjneuman/t3code/blob/main/docs/user/agent-instructions.md)

### Storage diet & auto-compaction

Keeps T3's SQLite database and disk footprint lean without losing history or searchability.

- **Lossless zstd Cold Archive:** compresses raw non-inline tool outputs from idle settled and worker threads into content-addressed `zstd` files under `<stateDir>/cold-archive/` (~90% smaller, decompressed transparently on demand).
- **Content-addressed tool-image offloading:** moves served inline base64 tool-output images out of SQLite into `<stateDir>/tool-images/`.
- **Zero-touch SQLite auto-compaction:** uses `auto_vacuum = INCREMENTAL` with bounded background incremental vacuuming, idle full `VACUUM` + FTS5 rebuild when freelist thresholds are crossed, and 1-click compaction in **Settings → Environments → Fleet Health**.
- **Thread retention:** automatically archives settled threads and deletes archived ones after configurable windows, keeping subagent families together and protecting pinned, active, or scheduled work.

[Guide →](https://github.com/travisjneuman/t3code/blob/main/docs/user/fork-behavior.md#settled-and-archived-threads-clean-themselves-up)

### Save to notes

Choose **Save to notes…** in a thread's menu.

- **Summary**: the agent writes a summary note into your notes folder, following that folder's `AGENTS.md` or `CLAUDE.md` rules.
- **Full copy**: saves the thread's prompts and final answers as one Markdown file.

[Guide →](https://github.com/travisjneuman/t3code/blob/main/docs/user/save-and-export-threads.md#save-a-thread-to-your-notes)

### Export a thread

Choose **Export…** in a thread's menu to save everything the server stores for that thread, including every run, message, tool call, file change and plan. Pick a readable Markdown transcript or a complete JSON record.

[Guide →](https://github.com/travisjneuman/t3code/blob/main/docs/user/save-and-export-threads.md#export-a-thread)

### Session details

The thread details card (`mod+shift+b`) shows what the agent's session is doing, like Claude Desktop's session sidebar. It works the same for T3 threads, Hermes sessions (opened or not) and Other Agents sessions.

- **Session**: provider, model, status, permission and sandbox modes, Remote control, version, turns, messages, tool uses, tokens, cost, and usage limits, whatever the agent records.
- **Context**: how full the window is and how far from auto-compact. Claude threads break it down by category, with the MCP tools, memory files, skills and custom agents in context, and a Compact context button; Claude sessions from Claude Desktop or the CLI get an estimated breakdown against the same window Desktop shows.
- **Connectors**: the MCP servers the agent loaded or is configured with, with status and tool counts.
- **Outputs**: files the session changed; in a thread each opens its diff, elsewhere it opens in your editor.
- Every titled section collapses from its heading and stays that way across threads, and a stopped thread keeps its last report across restarts.

[Guide →](https://github.com/travisjneuman/t3code/blob/main/docs/user/session-details.md)

### MCP hub

Upstream connects outside agents to T3's MCP server with OAuth. The fork adds two commands for agents that can't do OAuth: `t3 mcp token` prints a bearer token for agents that accept a URL and a header, and `t3 mcp stdio` bridges stdio-only agents. Tokens get the same access choices and revocation in **Sharing & access** as OAuth sign-ins.

[Guide →](https://github.com/travisjneuman/t3code/blob/main/docs/user/mcp-hub.md)

### Upstream sync

A Mac app you build yourself updates from the checkout it was built from instead of a download feed.

- Every 30 minutes the app merges any new official nightly into the checkout's `main`. **Sync fork with official T3 Code** merges `upstream/main` stamped at the newest nightly on demand.
- Deterministic `.gitattributes` merge drivers and an empty-base `diff3` additive `Fork add-on(...)` auto-resolver settle translation catalogs, manifests, `knip.jsonc`, `routeTree.gen.ts`, and disjoint fork additions in milliseconds before launching any LLM.
- Remaining small conflicts go through a single-turn zero-tool JSON patch pass before full repair agents (configured in **Settings → Maintenance**), followed by a scoped `@effect/tsgo` compiler gate before pushing.
- **Sync & Build** uses single-compile Mac packaging with an APFS copy-on-write (`cp -cR`) `.app` overlay fast-path, and **Restart & Install** performs a non-destructive `Ready`-gated app swap while waiting for sessions running on this machine ([updates run at once](https://github.com/travisjneuman/t3code/blob/main/docs/user/fork-updating.md#updates-run-at-once) has the rest).
- An optional detached macOS `launchd` server (`scripts/tjn-mac-server-launchd.ts`) keeps the local server alive across Mac desktop UI restarts.
- The merge is committed and pushed to your fork (`origin`) so configured hosts can stage the same commit. It never pushes to the official repository; without write access, the local build continues. A failed build leaves the merge in place and the installed app unchanged.

[Guide →](https://github.com/travisjneuman/t3code/blob/main/docs/user/fork-updating.md#update-from-source)

### Compact cards

Thread cards in the sidebar keep their three lines (project, title, branch) one text size smaller, with a thin outline and tighter spacing, so more threads fit on screen: 60 pixels tall instead of 78. Every card names its machine.

### Smaller changes

Each of these is its own add-on, described in [Fork behavior](https://github.com/travisjneuman/t3code/blob/main/docs/user/fork-behavior.md) unless another guide is linked.

**Threads and the sidebar**

- New threads start [without a project](https://github.com/travisjneuman/t3code/blob/main/docs/user/fork-behavior.md#new-threads-start-without-a-project), or in a default project you choose per device in **Settings → Projects**.
- [Subagents nest under their thread](https://github.com/travisjneuman/t3code/blob/main/docs/user/fork-behavior.md#subagents-sit-under-their-thread) in the sidebar and the Lineage panel.
- **Fleet Pulse Strip** (calm 24px 1-click host filter in the sidebar) and **Host Identity Pill** (chat header host switcher with 1-click handoff).
- [Several selected threads get the whole thread menu](https://github.com/travisjneuman/t3code/blob/main/docs/user/fork-behavior.md#selected-threads-get-the-whole-thread-menu).
- [Settled and archived threads clean themselves up](https://github.com/travisjneuman/t3code/blob/main/docs/user/fork-behavior.md#settled-and-archived-threads-clean-themselves-up) after the times you set.
- **Manual worktree deletion warning** clarifies when force-removing a worktree will permanently delete uncommitted, untracked, or ignored files.
- [Thread details sections collapse](https://github.com/travisjneuman/t3code/blob/main/docs/user/fork-behavior.md#thread-details-sections-collapse) and remember it.
- [Status colors mean the same thing everywhere](https://github.com/travisjneuman/t3code/blob/main/docs/user/fork-behavior.md#status-colors-mean-the-same-thing-everywhere).

**Projects and machines**

- [One project on several machines](https://github.com/travisjneuman/t3code/blob/main/docs/user/fork-behavior.md#one-project-on-several-machines): add a machine's existing checkout instead of cloning, find checkouts on other machines, link folder projects into one project, and show a project's icon on every machine.
- [Renamed machines keep their new name](https://github.com/travisjneuman/t3code/blob/main/docs/user/fork-behavior.md#renamed-machines-keep-their-new-name).
- [Pair a phone with any connected machine](https://github.com/travisjneuman/t3code/blob/main/docs/user/fork-behavior.md#pair-a-phone-with-any-connected-machine) from its row menu.
- [Connected fork hosts follow the desktop app's local builds](https://github.com/travisjneuman/t3code/blob/main/docs/user/fork-behavior.md#connected-fork-hosts-follow-the-desktop-apps-local-builds) (with sidecar `fork-build.json` SEA caching), [host services keep one executable path](https://github.com/travisjneuman/t3code/blob/main/docs/user/fork-behavior.md#host-services-keep-one-executable-path) across updates, and a host's **Backups…** item lists the backups it keeps and the version each would restore.
- [Actions a connection can't run are hidden](https://github.com/travisjneuman/t3code/blob/main/docs/user/fork-behavior.md#actions-a-connection-cant-run-are-hidden) when it was paired with limited access.
- [Sessions and links last ten years](https://github.com/travisjneuman/t3code/blob/main/docs/user/fork-behavior.md#sessions-and-links-last-ten-years) by default instead of 30 days, set in **Settings → Maintenance**.
- [Tailscale HTTPS](https://github.com/travisjneuman/t3code/blob/main/docs/user/fork-behavior.md#tailscale-https-needs-https-certificates) says when the tailnet has HTTPS certificates off, and [full-tunnel VPN addresses](https://github.com/travisjneuman/t3code/blob/main/docs/user/fork-behavior.md#full-tunnel-vpn-addresses-arent-offered-as-lan-addresses) aren't offered as LAN addresses.
- **Push-safe Git actions** route pushes for owned repositories through `repo-sync push-safe` when `TJN_REPO_SYNC_RUNNER` is set and block pushes to non-owned repositories.

**Providers, models and secrets**

- [All environments in Settings → Providers](https://github.com/travisjneuman/t3code/blob/main/docs/user/fork-behavior.md#all-environments-in-settings--providers) applies a provider change on every connected machine that has the provider, and [All environments in Settings → Secrets](https://github.com/travisjneuman/t3code/blob/main/docs/user/fork-behavior.md#all-environments-in-settings--secrets) manages secret providers across all connected machines at once.
- [Built-in providers other than Codex (including Claude) can be removed](https://github.com/travisjneuman/t3code/blob/main/docs/user/fork-behavior.md#built-in-providers-can-be-removed-from-the-list) from the list while preserving all historical usage and sessions.
- [Codex can show its hidden models](https://github.com/travisjneuman/t3code/blob/main/docs/user/fork-behavior.md#codex-can-show-hidden-models), [model names match the vendor's](https://github.com/travisjneuman/t3code/blob/main/docs/user/fork-behavior.md#pi-model-names-match-the-vendors), [threads on a retired model move to its successor](https://github.com/travisjneuman/t3code/blob/main/docs/user/fork-behavior.md#retired-models-move-to-their-successor), and **NVIDIA NIM automatic failover** passively cools down `429`/`503`/`504` models and fails over across Pi's live catalog.
- [A wrapper script can name the install it runs](https://github.com/travisjneuman/t3code/blob/main/docs/user/fork-behavior.md#wrapper-scripts-can-name-the-install-they-run), so provider updates reach it.

**Usage, efficiency and maintenance**

- [Usage shows one row per model](https://github.com/travisjneuman/t3code/blob/main/docs/user/fork-behavior.md#usage-shows-one-row-per-model) across harnesses, [weekly and monthly limits get a pace](https://github.com/travisjneuman/t3code/blob/main/docs/user/fork-behavior.md#usage-pace-for-weekly-and-monthly-limits), and Usage adds **Workflow & Efficiency Insights** plus **API Credit Budgets**.
- [Usage covers a year or all time](https://github.com/travisjneuman/t3code/blob/main/docs/user/fork-behavior.md#usage-covers-a-year-or-all-time), and servers keep scanned usage history forever by default instead of 92 days.
- **Zero-GPU Idle Mode** pauses background animations in unfocused, hidden, or battery-powered windows, while **Serve efficiency** eliminates idle wake storms and hot trace spans (`Effect.fnUntraced`), guards retired OpenBot against disk churn, compacts `usage-scan-cache` at 4 MiB, and bounds caches/workers/terminals with LRU caps.
- [Updates run at once](https://github.com/travisjneuman/t3code/blob/main/docs/user/fork-updating.md#updates-run-at-once) through one queue. Only two wait for this machine's work: the app's own restart waits for running sessions, and a provider update closes its idle sessions first and waits only for a turn in progress.

**Fixes to upstream code**

Fifteen fixes that upstream doesn't have, from Windows process CPU stall reporting and `serve-efficiency` to copying while the window is unfocused. Each is a `fix` row in the [add-on table](#every-add-on).

## How the fork is built

Every upstream merge costs less the less the fork touches upstream files, so the fork is shaped like a set of plug-ins rather than a patch set. The goal is that every fork feature is an add-on that can be told apart, counted, and left out, and that a missing add-on leaves upstream's own behavior in its place.

- **Fork-owned files.** Add-on code lives in files that don't exist upstream, so upstream merges never conflict with them.
- **One-line hooks.** Where an add-on must reach into an upstream file, it adds a hook at a stable point: an import, a spread into a list, a mount, one call. Every fork line in an upstream file carries `Fork add-on(<id>)` naming its add-on, so `git grep -n "Fork add-on("` lists the whole footprint.
- **Extension points.** Where several add-ons plug into the same upstream spot, one fork-owned registry takes them all and the upstream file hooks it once. Adding or dropping an add-on there edits the registry, not upstream code.
- **Hook modules.** A large feature inside an upstream adapter or component lives in a fork module beside the file, which keeps one marked hook per touch point.
- **Fallback slots.** Where an add-on replaces a block of upstream UI, the upstream block stays and renders whenever the add-on's slot is empty.
- **The manifest.** [`fork/addons.json`](https://github.com/travisjneuman/t3code/blob/main/fork/addons.json) lists each add-on's files, the upstream files it hooks, the upstream edits that can't carry a marker, the data it adds, and the add-ons it depends on. Dependencies run one way, and `core` depends on none.
- **A sync check.** When an upstream merge drops a marked line without a conflict, the update finds it and has the line restored, or accounted for as moved or obsolete, before the merge is kept.

Measured against `7ff05f556d75`, the upstream merge base. The fork deletes no upstream file; every change is a new file or an edit.

| Measure                                   | Count                                                                                                           |
| ----------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| Add-ons                                   | 67: 1 core, 42 feature, 15 fix, 5 distribution, 4 personal                                                      |
| Fork-owned files                          | 555 (553 registered in `fork/addons.json` plus `fork/` manifest and config)                                     |
| Upstream files the fork changes           | 311                                                                                                             |
| Upstream files with `Fork add-on` markers | 276, with 778 marked lines (extracted into sibling `*Hooks.ts` / `*Hooks.tsx` modules and extension registries) |
| Upstream files that can't hold a marker   | 35: package and web manifests, generated files, translation catalogs and binary icons                           |
| Extension points                          | 29 registries, 24 of them with selectable regions                                                               |
| Fallback slots                            | 2: the Usage model table and the sidebar card's meta line                                                       |
| Fork database migrations                  | 3, in their own ledger after upstream's                                                                         |

To recount, diff `HEAD` against the last upstream commit it merged: `git diff --name-status <upstream commit> HEAD` marks fork-owned files `A` and changed upstream files `M`, and `git grep -n "Fork add-on("` lists every marked line.

### Choosing add-ons

[`fork/addons.config.json`](https://github.com/travisjneuman/t3code/blob/main/fork/addons.config.json) names the add-ons a build compiles in: `"addons": "all"`, the default, or a list of ids. `core` and each chosen add-on's dependencies are always added. `node scripts/fork-addons.ts` applies the choice to the registries and rebuilds this page's add-on table; the selection is compiled in, so every surface needs a rebuild after it changes.

`node scripts/fork-addons-export.ts [<id> ...]` writes `core` and each chosen add-on as one patch against the upstream merge base, numbered in dependency order, for applying to upstream with `git apply`.

### What's finished and what isn't

The plug-in shape was built in phases:

| Phase                                                                                | State                                                |
| ------------------------------------------------------------------------------------ | ---------------------------------------------------- |
| Plug-in refactor: features out of upstream files into fork files                     | Done                                                 |
| 0. Every marker names an add-on id; the manifest lists them                          | Done                                                 |
| 1. One registry per shared extension point                                           | Done                                                 |
| 2. A `core` with no add-on dependencies, an acyclic graph, the fork migration ledger | Done                                                 |
| 3. Fallback slots, and every upstream hunk attributed to an add-on                   | Done                                                 |
| 4. Build-time selection: config, script, `forkAddOns` capability, exporter           | Partly: works for `all`; a subset can't be built yet |
| 5. Governance: a checker that keeps the manifest true                                | Done (`node scripts/fork-addons.ts --verify`)        |

What that leaves:

- **A subset can't be built in the tree.** Every add-on except `core` still has a hook outside a selectable region, so the script refuses a subset, lists the blockers, and the in-tree build stays `all`.
- **Exported patches are unproven and need hand edits.** Four bridge registries (`forkSettingsSchemas.ts`, `ForkChatViewExtensions.tsx`, `forkSettingsPanelsHooks.tsx`, and `forkSettingsSearchHooks.ts`) have no selectable region yet, so a subset's patches still register every add-on there until those entries are removed by hand. The fork migrations registry has none on purpose: every migration stays in every build. No exported subset has yet been applied to a clean upstream and built.
- **Manifest governance is automated.** `node scripts/fork-addons.ts --verify [--base <ref>] [--overlap <range>]` checks manifest ownership, file existence, unknown marker ids, unmarked upstream edits, and upstream fix overlap automatically.

[How the fork is built, in detail →](https://github.com/travisjneuman/t3code/blob/main/docs/internals/fork-add-ons.md)

## Every add-on

Every add-on has an id and a tier:

- **core**: the plumbing the other add-ons plug into: the registries, the fork migration ledger and these docs' front doors.
- **feature**: a user-visible feature, or a change to how an upstream feature behaves.
- **fix**: a small fix to upstream code that upstream doesn't have.
- **distribution**: how the fork is named, built, installed and updated.
- **personal**: the owner's own host tooling and instructions. Skip these when adopting add-ons.

Keeping an add-on means keeping everything in its `dependsOn` in [`fork/addons.json`](https://github.com/travisjneuman/t3code/blob/main/fork/addons.json), transitively. The last column says what upstream T3 Code offers for the same need today. It is meant to be re-read whenever an upstream merge touches an add-on's hooked files, and an add-on is retired once upstream covers it.

<!-- fork-addons:table:begin -->

| Id                            | Tier         | Add-on                                                  | What it does                                                                                                                                                                                                                                                                                                                                                                               | Upstream T3 Code today                                                                                           |
| ----------------------------- | ------------ | ------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------- |
| `core`                        | core         | Fork core                                               | Shared plumbing the add-ons plug into: one registry per extension point (see extensionPoints), desktop-main and web 10-language plug-in fork i18n overlays, centralized fork config, the fork migration ledger, and the fork's docs and agent standards. It depends on no add-on.                                                                                                          | Fork-only by nature.                                                                                             |
| `other-agents`                | feature      | [Other Agents](#other-agents)                           | Follow, continue and hand back sessions started outside T3 across Claude Code, Codex, Grok, Pi, Antigravity (App/IDE/CLI/Backup with live transcripts and subagent nesting), OpenCode, Copilot and archived OpenBot, with collapsible Sync repairs grouping and zero-wake-storm watchers.                                                                                                  | Nothing like it; outside agents is the reverse, another app driving T3 threads.                                  |
| `hermes`                      | feature      | [Hermes Agent](#hermes-agent)                           | A Hermes Agent provider, local or remote, with its own sidebar section.                                                                                                                                                                                                                                                                                                                    | Nothing like it.                                                                                                 |
| `openbot`                     | feature      | [OpenBot archive](#openbot-archive)                     | Read-only historical OpenBot usage stats and Other Agents archive over openbot.db, with zero live provider polling or sending.                                                                                                                                                                                                                                                             | Nothing like it.                                                                                                 |
| `agent-instructions`          | feature      | [Agent instructions](#agent-instructions)               | Delegation, worker models, worker balancing by subscription pace, presets and agent rules as settings, globally or per project.                                                                                                                                                                                                                                                            | Project settings and t3.json, but no delegation rules or worker models.                                          |
| `tool-loop-guard`             | feature      | Tool-loop guard                                         | Detects verbatim period 1-8 repeated tool-call cycles on delegated workers (advisory by default, opt-in safe turn interrupt).                                                                                                                                                                                                                                                              | Retry watch covers failure loops only, not repeating successful read loops.                                      |
| `save-to-notes`               | feature      | [Save to notes](#save-to-notes)                         | Files a thread into a notes folder as a summary or a full copy.                                                                                                                                                                                                                                                                                                                            | Nothing like it.                                                                                                 |
| `thread-export`               | feature      | [Export a thread](#export-a-thread)                     | Saves a thread's full server record as Markdown or JSON.                                                                                                                                                                                                                                                                                                                                   | Copy thread copies a link, not the record.                                                                       |
| `session-details`             | feature      | [Session details](#session-details)                     | Session, context, connectors and outputs of any session in the thread details card.                                                                                                                                                                                                                                                                                                        | Nothing like it.                                                                                                 |
| `compact-cards`               | feature      | [Compact cards](#compact-cards)                         | Outlined, smaller sidebar thread cards that always name their machine.                                                                                                                                                                                                                                                                                                                     | Cards 78 pixels tall at full text size.                                                                          |
| `subagent-tree`               | feature      | Subagent tree                                           | Subagents nest under their thread in the sidebar and the Lineage panel.                                                                                                                                                                                                                                                                                                                    | An Agents view lists subagents; none nest in the sidebar.                                                        |
| `session-search`              | feature      | Session search                                          | Command palette search across T3 threads and other agents' sessions.                                                                                                                                                                                                                                                                                                                       | The palette searches T3 threads and their messages across machines, not other agents' sessions.                  |
| `maintenance-queue`           | feature      | Maintenance queue                                       | Updates run at once through one queue; a provider update closes its idle sessions first, and the app's own restart waits for sessions running on this machine.                                                                                                                                                                                                                             | Update everything and Continue threads after restarts; no idle-session closing for provider updates.             |
| `existing-checkout`           | feature      | Existing checkouts                                      | Add a machine's existing checkout instead of cloning, and find checkouts on other machines.                                                                                                                                                                                                                                                                                                | Add to another machine always clones.                                                                            |
| `project-links`               | feature      | Project links                                           | Link folder projects across machines into one project.                                                                                                                                                                                                                                                                                                                                     | Git projects group across machines by repository; folders do not.                                                |
| `all-projects-scope`          | feature      | All projects settings scope                             | Applying a setting under All projects clears matching per-project overrides while preserving project-owned content (scripts, instructions, MCP servers).                                                                                                                                                                                                                                   | Settings -> Projects does not clear project overrides on All projects edits.                                     |
| `project-icons`               | feature      | Project icons everywhere                                | A checkout with no icon of its own shows the icon chosen for the same project on another machine.                                                                                                                                                                                                                                                                                          | An icon is written to the checkouts connected when it is picked; later ones show a monogram.                     |
| `thread-retention`            | feature      | Thread retention                                        | Settled and archived threads clean themselves up, with lossless zstd Cold Archive for idle settled/worker tool outputs, content-addressed tool-image offloading, and zero-touch dynamic SQLite auto-compaction (auto_vacuum = INCREMENTAL, background incremental vacuum, idle full vacuum and FTS5 rebuild).                                                                              | Auto-settle and worktree cleanup, but no automatic archive or delete of threads.                                 |
| `session-lifetime`            | feature      | Session lifetime                                        | A setting for how many days paired apps and linked environments stay signed in; ten years by default, under Settings → Maintenance.                                                                                                                                                                                                                                                        | Fixed at 30 days.                                                                                                |
| `host-backups`                | feature      | Host backups                                            | A host's Backups… menu item lists the backups the fork's host tooling keeps and the version each would restore.                                                                                                                                                                                                                                                                            | Nothing like it.                                                                                                 |
| `all-environments-providers`  | feature      | All environments in provider settings                   | Settings → Providers on All environments applies each provider change on every connected environment with the same provider, and shows where they differ.                                                                                                                                                                                                                                  | All environments for other server settings, not for Providers.                                                   |
| `all-environments-secrets`    | feature      | All environments in secrets settings                    | Settings -> Secrets on All environments creates, updates, and removes secret providers across every connected machine with per-host status.                                                                                                                                                                                                                                                | Secrets edits one machine at a time.                                                                             |
| `provider-runtime-updates`    | feature      | Provider runtime updates                                | Installs and updates Antigravity managed runtimes during Update everything and from Settings -> Providers, and reads Antigravity usage from userHome fallback.                                                                                                                                                                                                                             | Version advisory covers updating an installed runtime only.                                                      |
| `fleet-sign-in`               | feature      | Claude Code sign-in from Settings on every machine      | Claude Code's in-app sign-in keeps the old login until the new one lands (running threads untouched), Claude Code reports when its login ends, and All environments lists every machine's sign-in with its own Sign in button and Sign in again everywhere.                                                                                                                                | In-app Claude Code sign-in stops running sessions while it runs and does not report when the login ends.         |
| `remote-pairing`              | feature      | Remote pairing                                          | Pair a phone with any connected machine.                                                                                                                                                                                                                                                                                                                                                   | Sharing & access creates pairing links for any connected machine; this is a row-menu shortcut to the same thing. |
| `usage-by-model`              | feature      | Usage by model                                          | Usage shows one row per model across harnesses.                                                                                                                                                                                                                                                                                                                                            | Usage has a model breakdown.                                                                                     |
| `usage-all-time`              | feature      | Usage over a year or all time                           | Usage periods for 1 year and all time, forever retention by default, and zero-loss historical usage for disabled or removed providers (Claude, OpenBot, Grok).                                                                                                                                                                                                                             | Usage shows at most 90 days and keeps 92 days of history by default.                                             |
| `usage-pace`                  | feature      | Usage pace                                              | Pace for weekly and monthly usage windows.                                                                                                                                                                                                                                                                                                                                                 | Subscription limits without a pace.                                                                              |
| `codex-hidden-models`         | feature      | Codex hidden models                                     | A switch that lists the models Codex keeps out of its picker.                                                                                                                                                                                                                                                                                                                              | Models Codex hides stay hidden.                                                                                  |
| `retired-models`              | feature      | Retired models                                          | Threads on a retired model move to its successor.                                                                                                                                                                                                                                                                                                                                          | Nothing like it.                                                                                                 |
| `mcp-hub`                     | feature      | [MCP hub](#mcp-hub)                                     | `t3 mcp token` and `t3 mcp stdio` for agents without OAuth.                                                                                                                                                                                                                                                                                                                                | OAuth only for outside agents; t3 thread for scripts on the host.                                                |
| `multi-select-menu`           | feature      | Multi-select menu                                       | Selected threads get the whole thread menu.                                                                                                                                                                                                                                                                                                                                                | A shorter menu for several selected threads.                                                                     |
| `collapsible-details`         | feature      | Collapsible details                                     | Thread details sections collapse and remember it.                                                                                                                                                                                                                                                                                                                                          | Thread details sections do not collapse.                                                                         |
| `no-project-start`            | feature      | No-project start                                        | New threads start without a project; one No project per machine.                                                                                                                                                                                                                                                                                                                           | Start without a project exists (mod+alt+n); New thread opens the project picker.                                 |
| `default-project`             | feature      | Default project                                         | New thread and its shortcut start in a project you choose in Settings → Projects, on this device.                                                                                                                                                                                                                                                                                          | New thread opens the project picker; no default project on desktop.                                              |
| `status-colors`               | feature      | Status colors                                           | Status colors mean the same thing everywhere.                                                                                                                                                                                                                                                                                                                                              | Some screens color the same status differently, such as an unused pairing link in amber.                         |
| `model-brand-names`           | feature      | Model brand names                                       | Providers and models carry their vendors' names.                                                                                                                                                                                                                                                                                                                                           | Pi groups show ids such as openai-codex, and a model named after its group is shortened.                         |
| `renamed-hosts`               | feature      | Renamed hosts                                           | Machines renamed after pairing keep their new name.                                                                                                                                                                                                                                                                                                                                        | A saved environment keeps the name it had when it was saved.                                                     |
| `tailscale-https`             | feature      | Tailscale HTTPS                                         | Settings → Sharing & access says when the tailnet has HTTPS certificates turned off.                                                                                                                                                                                                                                                                                                       | Only the t3 pair command says that certificates are off.                                                         |
| `removable-providers`         | feature      | Removable providers                                     | Built-in providers other than Codex (including Claude) can be removed from Settings -> Providers while preserving all historical usage and sessions.                                                                                                                                                                                                                                       | Built-in providers cannot be deleted.                                                                            |
| `vpn-lan`                     | fix          | VPN addresses                                           | Full-tunnel VPN addresses are not offered as LAN addresses.                                                                                                                                                                                                                                                                                                                                | Not fixed upstream.                                                                                              |
| `antigravity-helper-warnings` | fix          | Antigravity helper warnings                             | The Antigravity browser helper runs with --no-warnings, so Node's proxy warning no longer fails the install preflight.                                                                                                                                                                                                                                                                     | Not fixed upstream.                                                                                              |
| `bootstrap-retry`             | fix          | Auth bootstrap retry                                    | Retries a settling desktop backend's 500 during auth bootstrap.                                                                                                                                                                                                                                                                                                                            | Not fixed upstream.                                                                                              |
| `clipboard-focus`             | fix          | Clipboard focus                                         | Copying works when the window is unfocused.                                                                                                                                                                                                                                                                                                                                                | Not fixed upstream.                                                                                              |
| `route-crash-escape`          | fix          | Route crash escape                                      | Leave a crashing route instead of being stuck on it.                                                                                                                                                                                                                                                                                                                                       | Not fixed upstream.                                                                                              |
| `codex-child-archive`         | fix          | Codex subagents stay unarchived                         | A finished delegated Codex subagent keeps its parent's state in Codex instead of being archived there.                                                                                                                                                                                                                                                                                     | Upstream archives a delegated child in Codex once its parent has the result.                                     |
| `antigravity-served-model`    | fix          | Antigravity serving variants                            | Usage counts Antigravity's `-s` serving variants, such as gemini-4-neon-s, as their model, so Gemini 4 Neon shows as one row instead of three.                                                                                                                                                                                                                                             | Not fixed upstream.                                                                                              |
| `grok-history-usage`          | fix          | Grok CLI usage                                          | Usage asks to read Grok CLI history whenever a machine has some, and a usage grant alone makes it count.                                                                                                                                                                                                                                                                                   | Not fixed upstream: Grok usage is read only for a retired grok instance that was switched on before retirement.  |
| `grok-zero-usage`             | fix          | Grok zero usage                                         | An omitted Grok percentage still shows as 0% used.                                                                                                                                                                                                                                                                                                                                         | Not fixed upstream.                                                                                              |
| `limit-bar-contrast`          | fix          | Limit bar contrast                                      | Usage limit bars keep a provider accent visible when it is close to the theme background.                                                                                                                                                                                                                                                                                                  | Not fixed upstream.                                                                                              |
| `update-wrappers`             | fix          | Update through wrapper scripts                          | A launcher script that wraps a package-manager install names it with a `t3-update-target:` line, so provider updates reach the install instead of going manual-only.                                                                                                                                                                                                                       | Not fixed upstream.                                                                                              |
| `telemetry-check-failure`     | fix          | Telemetry check failure                                 | A failed telemetry endpoint check shows Check failed instead of Not checked.                                                                                                                                                                                                                                                                                                               | Not fixed upstream.                                                                                              |
| `link-wake-limit`             | fix          | Link wake limit                                         | Linked environment lists wait 10 seconds for a machine, so an idle relayed one isn't shown as not answering.                                                                                                                                                                                                                                                                               | Waits 3 seconds.                                                                                                 |
| `scheduled-tasks-error`       | fix          | Scheduled tasks error                                   | A failed delivery list shows its error without a stuck loading line.                                                                                                                                                                                                                                                                                                                       | Not fixed upstream.                                                                                              |
| `serve-efficiency`            | fix          | Serve efficiency                                        | Eliminates idle wake storms and hot trace spans (Effect.fnUntraced), guards retired OpenBot against disk churn, compacts usage-scan-cache at 4 MiB, adds Zero-GPU Idle Mode, bounded LRU caches, NVIDIA NIM failover, shared Tailscale probes, throttled intervals/persistence, Windows process CPU stall reporting and cached Windows Antigravity launcher probes.                        | Not fixed upstream.                                                                                              |
| `identity`                    | distribution | Identity                                                | App id, profile, link scheme and app name, so the fork installs beside official T3 Code.                                                                                                                                                                                                                                                                                                   | Fork-only by nature.                                                                                             |
| `ndev-icons`                  | distribution | ndev artwork                                            | The fork's app and web icons.                                                                                                                                                                                                                                                                                                                                                              | Fork-only by nature.                                                                                             |
| `keychain-free-secrets`       | distribution | Keychain-free secrets                                   | On macOS, saved connections use a file key, so updates stop asking for the keychain password.                                                                                                                                                                                                                                                                                              | Saved connections use the macOS keychain.                                                                        |
| `upstream-sync`               | distribution | [Upstream sync](#upstream-sync)                         | Merges upstream nightlies and upstream main into the source checkout with deterministic .gitattributes and empty-base diff3 additive Fork add-on auto-resolvers, single-turn zero-tool JSON patch repair, scoped @effect/tsgo compiler gate, single-compile Mac packaging with APFS copy-on-write .app overlay fast-path, and optional detached launchd Mac server. Never pushes upstream. | Fork-only by nature.                                                                                             |
| `host-releases`               | distribution | Host releases                                           | Connected hosts run fork builds with 4x->1x Mac dist-bundle and content-addressed delta asset shipping, sidecar fork-build.json SEA caching, direct zero-unzip local staging, Windows and Linux archiveFrom reuse, zero-migration trial backup skip, clean launcher self-upgrades, release-source guards, HTTPS mirrors and runtime retention.                                             | Servers update from upstream's releases.                                                                         |
| `tjn-fleet`                   | personal     | TJN fleet                                               | Optional multi-host build and backup scripts driven by ~/.config/t3code-hosts.json; off by default for single-machine installs.                                                                                                                                                                                                                                                            | Fork-only by nature.                                                                                             |
| `push-safe-git-actions`       | personal     | Push-safe Git actions                                   | When TJN_REPO_SYNC_RUNNER is set, routes T3 Git pushes for owned repos (configured via T3CODE_PUSH_SAFE_OWNERS) through repo-sync push-safe and blocks non-owned pushes.                                                                                                                                                                                                                   | Fork-only owner workflow.                                                                                        |
| `owner-policy`                | personal     | Owner policy                                            | Owner's agent-instruction overrides in AGENTS.md.                                                                                                                                                                                                                                                                                                                                          | Fork-only by nature.                                                                                             |
| `antigravity-skill-usage`     | personal     | Antigravity skill counts                                | A best-effort daily count of the skills Antigravity opens in T3, kept in local files for the owner's own skill tuning; only skill names are written.                                                                                                                                                                                                                                       | Fork-only by nature.                                                                                             |
| `fleet-worker-routing`        | feature      | [Fleet worker routing](#fleet-worker-routing)           | Opt-in load-aware auto-dispatch of read-only delegated workers to idle linked fleet hosts with preferred/avoid host rules, a git-fingerprinted read-only delegation cache, and automatic quota-window failover.                                                                                                                                                                            | Nothing like it.                                                                                                 |
| `other-agents-alerts`         | feature      | Other Agents completion alerts                          | Non-intrusive toast and OS notification when an external CLI/IDE session finishes or needs input.                                                                                                                                                                                                                                                                                          | Nothing like it.                                                                                                 |
| `command-center`              | feature      | [Active Now Command Center](#active-now-command-center) | Calm zero-polling Mod+Shift+A modal showing active threads and agents across connected hosts, recent completions needing eyes, live provider quota headroom, API Credit Budgets, and Fleet Health / Full Monty Telemetry Strip with 1-click safe DB compaction.                                                                                                                            | Nothing like it.                                                                                                 |

<!-- fork-addons:table:end -->

## Build, install and update

The fork is built and run on macOS. It publishes no desktop releases and no package-manager builds; the package managers in upstream's [install guide](https://github.com/travisjneuman/t3code/blob/main/docs/user/install.md) install official T3 Code. You need [Vite+](https://viteplus.dev/guide/) (`vp`) and at least one installed, signed-in [provider](https://github.com/travisjneuman/t3code/blob/main/docs/user/install.md#providers).

```bash
git clone https://github.com/travisjneuman/t3code.git
cd t3code
node scripts/fork-setup.ts status           # zero-dependency preflight check
PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1 vp i
vp run dist:desktop:dmg:arm64               # on an Intel Mac, use dist:desktop:dmg:x64
```

The app is saved in `release/`. Keep the checkout where it is: the installed app updates from the folder it was built from. For those updates, add the official repository as `upstream` (push-disabled so nothing can ever be pushed upstream), and point `origin` at your own fork if you want merges pushed there:

```bash
git remote add upstream https://github.com/pingdotgg/t3code.git
node scripts/fork-setup.ts guard-upstream
```

New to this fork? Follow the full step-by-step **[5-Minute Quickstart & Customization Guide →](https://github.com/travisjneuman/t3code/blob/main/docs/user/getting-started-fork.md)**.

**Identity.** The app is named **ndev.t3code**, with its own app id, Electron profile, `t3code-tjn` link scheme and [artwork](https://github.com/travisjneuman/t3code/blob/main/assets/ndev/README.md), so it installs beside official T3 Code without sharing its profile or links. Its server keeps data in `~/.t3` like upstream, so threads, settings and providers carry over; run one of the two apps at a time. On macOS, saved connections use a file key instead of the keychain, so updates stop asking for the keychain password.

**Other machines.** A connected Windows or Linux host can run the fork's server, built from its own checkout of the same commit when the Mac app updates. That tooling is optional and stays off without a private host list ([host builds](https://github.com/travisjneuman/t3code/blob/main/docs/operations/fork-host-releases.md)).

The fork has no GitHub workflows of its own: the desktop app does every merge and build, which is why the repository has no releases. The workflows here are upstream's, arrive with each merge unchanged, and GitHub Actions is switched off for this repository.

[Build and update guide →](https://github.com/travisjneuman/t3code/blob/main/docs/user/fork-updating.md)

## Using This Fork on Your Own System or Fleet

> [!TIP]
> **Single-machine installs need zero extra configuration.** Run `node scripts/fork-setup.ts status` to check prerequisites before installing (`vp i`), build, and launch — multi-host fleet tooling stays off by default unless you opt in. See the full [Getting Started with This Fork guide](https://github.com/travisjneuman/t3code/blob/main/docs/user/getting-started-fork.md).

- **Zero-dependency onboarding CLI (`scripts/fork-setup.ts`).** Run `node scripts/fork-setup.ts status` (preflight check), `node scripts/fork-setup.ts guard-upstream` (push-disables `upstream`), or `node scripts/fork-setup.ts init-hosts` (scaffolds your local `~/.config/t3code-hosts.json` from `scripts/tjn-hosts.example.json`) using Node built-ins alone before `vp i`.
- **Single-machine zero-config usage.** Everything works out of the box on one computer without any host inventory file, SSH keys, or personal environment variables.
- **Full upstream provider parity.** Every upstream provider (including Codex, Claude, Grok Build, Grok Bot MCP, xAI voice/read-aloud, Cursor, Muse, OpenCode, Pi, Antigravity, Copilot, and ACP Registry agents) stays available by default. Disable or remove any built-in provider you don't use locally in **Settings → Providers** (`removable-providers`) without losing historical usage or transcripts.
- **Optional external fleet mode.** To coordinate builds, rollouts, or backups across multiple machines, run `node scripts/fork-setup.ts init-hosts` to create `~/.config/t3code-hosts.json` outside the repository. Without that file, fleet scripts stay inert.
- **Repository, macOS `launchd`, & push-safety overrides.** Point release/sync defaults, detached macOS server identity, and push-safety ownership at your own fork via environment variables (all centralized in `packages/shared/src/forkConfig.ts`):
  - `T3CODE_FORK_REPOSITORY=<owner>/<repo>` overrides the fork GitHub repository for sync and release guards (alongside `T3CODE_RELEASE_REPOSITORY` / `T3CODE_RELEASE_BASE_URL` for custom release mirrors).
  - `T3CODE_LAUNCHD_LABEL` and `T3CODE_APP_BUNDLE_PATH` override the optional detached macOS `launchd` service label and `/Applications/*.app` bundle path when rebranding.
  - `T3CODE_PUSH_SAFE_OWNERS=<owner1,owner2>` configures which GitHub owners are permitted when optional `push-safe` git hooks (`TJN_REPO_SYNC_RUNNER`) are enabled.
- **Plug-in 10-language fork i18n overlays (desktop main + web).** Fork-only UI and menu strings live in `apps/web/src/i18n/fork-translations/<locale>.json` and `apps/desktop/src/i18n/fork-translations/<locale>.json` (`en` plus `de`, `es`, `fr`, `ja`, `ko`, `pl`, `pt-BR`, `ru`, `sv`, `zh`) and are merged onto upstream catalogs at runtime by `apps/web/src/i18n/forkI18nOverlay.ts` and `apps/desktop/src/i18n/forkI18nOverlay.ts`, keeping upstream translation catalogs conflict-free.
- **Multi-harness agent contract.** All AI coding agents and harnesses working in this repository follow [`docs/internals/fork-agent-standards.md`](https://github.com/travisjneuman/t3code/blob/main/docs/internals/fork-agent-standards.md) (also wired into `AGENTS.md`, `CLAUDE.md`, `.github/copilot-instructions.md`, and `.cursor/rules/fork-standards.mdc`) for plug-in boundaries, manifest discipline, portability, i18n parity, performance, and upstream safety.

## What stays upstream's

- **The mobile app.** No add-on changes it; use the official app from the App Store or Google Play. It connects to a fork server like any other: the fork's wire additions are optional fields that upstream clients ignore, so it shows upstream's features.
- **The hosted web app** at app.t3.codes is upstream's build, and works with a fork server the same way.
- **Server data.** `~/.t3` and upstream's database migrations are untouched. Fork tables come from the fork's own migration ledger, which runs after upstream's.
- **Upstream docs, translation catalogs, the root README, the marketing site and upstream's artwork** stay as upstream ships them; fork-only strings overlay at runtime from `apps/web/src/i18n/fork-translations/` and `apps/desktop/src/i18n/fork-translations/`.
- **Providers.** Every upstream provider works as upstream documents it. The fork adds Hermes Agent (plus a read-only OpenBot historical archive) and changes only what [Fork behavior](https://github.com/travisjneuman/t3code/blob/main/docs/user/fork-behavior.md) lists.

## Documentation map

Fork pages, plus the two front doors that list every user guide and internals note. Everything else in [`docs/`](https://github.com/travisjneuman/t3code/blob/main/docs/README.md) is upstream T3 Code documentation.

| Need / keywords                                         | Open                                                                                                                                                                                                                                                                                                  |
| ------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 5-minute quickstart, fleet setup, rebranding, FAQ       | [Getting started with this fork](https://github.com/travisjneuman/t3code/blob/main/docs/user/getting-started-fork.md)                                                                                                                                                                                 |
| Every user guide by task                                | [User guides](https://github.com/travisjneuman/t3code/blob/main/docs/user/README.md)                                                                                                                                                                                                                  |
| Every internals note, maintainer runbooks               | [Internals](https://github.com/travisjneuman/t3code/blob/main/docs/internals/README.md)                                                                                                                                                                                                               |
| Upstream features that behave differently here          | [Fork behavior](https://github.com/travisjneuman/t3code/blob/main/docs/user/fork-behavior.md)                                                                                                                                                                                                         |
| Build from source, Sync & Build, repair agents          | [Fork updating](https://github.com/travisjneuman/t3code/blob/main/docs/user/fork-updating.md) · [internals](https://github.com/travisjneuman/t3code/blob/main/docs/internals/local-source-updates.md)                                                                                                 |
| Add-ons, `Fork add-on` hooks, choosing add-ons          | [Fork add-ons](https://github.com/travisjneuman/t3code/blob/main/docs/internals/fork-add-ons.md)                                                                                                                                                                                                      |
| Multi-harness agent engineering standards               | [Fork agent standards](https://github.com/travisjneuman/t3code/blob/main/docs/internals/fork-agent-standards.md)                                                                                                                                                                                      |
| Fork servers on other machines                          | [Fork host builds](https://github.com/travisjneuman/t3code/blob/main/docs/operations/fork-host-releases.md)                                                                                                                                                                                           |
| Other Agents, continue or hand back a session           | [User guide](https://github.com/travisjneuman/t3code/blob/main/docs/user/other-agents.md) · [internals](https://github.com/travisjneuman/t3code/blob/main/docs/internals/external-sessions.md) · [session search](https://github.com/travisjneuman/t3code/blob/main/docs/internals/session-search.md) |
| Hermes Agent, remote agent sessions                     | [User guide](https://github.com/travisjneuman/t3code/blob/main/docs/user/hermes.md) · [internals](https://github.com/travisjneuman/t3code/blob/main/docs/internals/hermes.md)                                                                                                                         |
| OpenBot archive (read-only historical usage & sessions) | [User guide](https://github.com/travisjneuman/t3code/blob/main/docs/user/openbot.md) · [internals](https://github.com/travisjneuman/t3code/blob/main/docs/internals/openbot.md)                                                                                                                       |
| Delegation, worker models, routing, presets             | [Agent instructions](https://github.com/travisjneuman/t3code/blob/main/docs/user/agent-instructions.md)                                                                                                                                                                                               |
| Save to notes, export Markdown or JSON                  | [Save and export threads](https://github.com/travisjneuman/t3code/blob/main/docs/user/save-and-export-threads.md)                                                                                                                                                                                     |
| Session details, context breakdown, MCP servers         | [User guide](https://github.com/travisjneuman/t3code/blob/main/docs/user/session-details.md) · [internals](https://github.com/travisjneuman/t3code/blob/main/docs/internals/session-insights.md)                                                                                                      |
| MCP hub, OAuth, header-only and stdio agents            | [MCP hub guide](https://github.com/travisjneuman/t3code/blob/main/docs/user/mcp-hub.md)                                                                                                                                                                                                               |

---

<div align="center">
<sub>
Add-ons by <a href="https://github.com/travisjneuman">Travis J. Neuman</a>. Not affiliated with T3 Tools Inc. or Ping.
T3 Code is © T3 Tools Inc. and <a href="https://github.com/travisjneuman/t3code/blob/main/LICENSE">MIT licensed</a>.
</sub>
</div>
