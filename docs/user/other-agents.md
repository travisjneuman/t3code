# Sessions from other agents

**Other Agents**, below your threads in the sidebar, lists sessions you started outside T3 and
used in the last 14 days across **Claude Code**, **Codex**, **Grok**, **Pi**, **Antigravity**
(App, IDE, CLI, and Backup), **OpenCode**, **GitHub Copilot CLI**, and archived **OpenBot**
conversations—whether started in a terminal, a desktop app, or an IDE. Codex threads stay listed
until you archive them in Codex. Open one to follow it live. Older sessions are still found by
search. Sessions running right now come first and stay in view even when you collapse the list;
the header counts them as active, beside the number of sessions the list holds in all, including
those Load more has not shown yet. Each session takes one line; hover it for its folder, model
and machine. Antigravity subagents nest collapsibly beneath their parent conversation. Below the
running ones are the sessions active in the last 3 days from every machine, newest first; **Load
more** adds the next 10. A session you opened but never typed into (including empty 0-step
Antigravity drafts) drops out. Automated merge-repair sessions that [**Sync &
Build**](fork-updating.md) runs under `t3 MMDDYY HHMMSS` group into a collapsible **Sync repairs**
row once settled, while active or open repair runs stay visible at the top. Sessions T3 started
itself, including subagents of T3 threads and anything run inside T3's own data, worktree or No
project folders, are not listed here; they show as T3 threads instead. While you type in the
sidebar's **Search** box, the list gives way to the search results.

When a running external session finishes, T3 shows a non-intrusive toast and OS notification
(following T3's notification settings and skipping subagent sessions).

A session's view opens with its latest 200 messages, up to about 4 MB. **Load more** at the top adds
the 200 before those, as often as you press it. In a very long session it stops before the
oldest messages. **Continue in T3** copies the first prompt and the latest 200 messages into the
thread; the agent itself still resumes the whole session. The browser, terminal, files and diff
panels need a T3 thread, so continue the session in T3 for those.

**Toggle thread details** (`mod+shift+b`, or the button in the session's header) opens the same
details card a thread has: the session's model and settings, the machine and folder it runs in,
how much of its context window it has used, and the files it changed, with lines added and
removed. When a session has too many changes to keep, or its transcript can't be read in time, the
card notes that earlier changes were not read.

## Where T3 looks

Each machine's T3 server reads the default session folders of the account it runs as, on that
machine:

- **Claude Code:** `~/.claude/projects`
- **Codex:** `~/.codex/sessions`
- **Grok:** `~/.grok/sessions`
- **Pi:** `~/.pi/agent/sessions`
- **Antigravity:** `~/.gemini/antigravity` (App), `~/.gemini/antigravity-ide` (IDE),
  `~/.gemini/antigravity-cli` (CLI), `~/.gemini/antigravity-backup` (Backup), plus
  `ANTIGRAVITY_HOME` when set, including live JSONL transcripts under
  `brain/<id>/.system_generated/logs/transcript.jsonl`
- **OpenCode:** `~/.local/share/opencode` (or `XDG_DATA_HOME/opencode` / `OPENCODE_DATA_DIR`),
  read-only from SQLite and legacy JSON storage
- **GitHub Copilot CLI:** `~/.copilot/session-state` and legacy `~/.copilot/sessions` (or
  `COPILOT_HOME`), read-only
- **OpenBot archive:** read-only historical conversations from `openbot.db` (locally or over SSH;
  see [OpenBot archive](openbot.md))

Sessions kept anywhere else are not listed:

- a Claude, Codex, Grok, or Pi home moved with `CLAUDE_CONFIG_DIR`, `CODEX_HOME`, `GROK_HOME` or
  Pi's directory variables, or a provider instance in T3 with its own home folder;
- another user account on the machine, or a Linux home inside WSL on a Windows machine;
- sessions Codex has archived, which it moves out of `sessions`;
- agents without an adapter, such as Cursor, Gemini CLI, Kiro, and Muse Code. [Usage](usage.md)
  counts several of them; this list does not show them.

## Continue a session in T3

To keep working on a Claude, Codex, Grok or Pi session in T3, stop it in the other app, then
choose **Continue in T3**. The session becomes a regular thread in its folder's project, with its
history, and leaves the Other Agents list. It stays where it is: T3 resumes the same session, so
you can go back to the other app later and pick it up there. What you send from the other app
afterwards shows up in the T3 thread too. Send from one app at a time: while the other app is
working in the session, the thread warns you above the composer. Antigravity, OpenCode, Copilot
CLI, and archived OpenBot sessions are watch-only: they can be followed, searched, and inspected,
but not continued in T3.

A continued thread shows a small import icon in the sidebar, and its hover card says which agent
it came from. You can switch it to another agent with the model picker; the new agent gets the
thread's history, including what happened before T3. Its own turns stay in T3, though: the
original session only records turns its own agent ran. Before going back to the other app,
right-click the thread and choose **Hand back to** the original agent. T3 sends a short "Handing
back" message on the model and reasoning level the session was continued with, the agent is told
what the other agents did, and that turn is saved in the original session. The item shows only
while the thread is set to a different agent, and it is not on mobile yet.

Continued a session by mistake, or done with it in T3? Right-click the thread and choose **Move
back to Other Agents**. Nothing is sent: the thread is archived and the session is listed under
Other Agents again. Choosing **Continue in T3** on it later brings the same thread back. Archiving
a continued thread any other way does the same.

## Archive a session

Right-click a session to continue it, copy its session ID or folder path, open its folder,
archive it, or [delete it](#delete-a-session). Archiving only takes the session off T3's list: it stays where it is in the agent's
own app. A running session can't be archived until it stops, and an archived session that runs
again comes back to the list on its own. Archived sessions are listed in **Settings → Archive**,
where **Unarchive** brings them back. Right-click the **Other Agents** header and choose **Show
archived sessions** to go there.

To act on many at once, Cmd-click (Ctrl-click on Windows and Linux) sessions to pick them, or
Shift-click to pick every session between the last one you clicked and this one, then right-click
one of them. The menu has the single session's actions, each over the sessions it applies to:
**Continue in T3** (running sessions are skipped, and the first one opens), **Open in** each
session's own app, **Copy session IDs** and **Copy folder paths** (one per line), **Open folders**
and **Open folders in** an editor (each folder once), **Archive** and **Delete** (running
sessions are skipped). **Clear selection** in the menu, or Escape, ends the selection.

## Delete a session

**Delete** in a session's right-click menu, or in **Settings → Archive** for an archived one,
removes the session from the agent itself, so it is gone from that agent's own app too, such as
Claude desktop or the Codex app. T3 asks first, and it cannot be undone. A running session can't
be deleted until it stops, and neither can a session you continued in T3. Deleting that T3 thread
removes it from T3 only: the session stays in the agent's own app, and it can't be continued in T3
again. To list it under Other Agents again, use **Move back to Other Agents** instead. Antigravity keeps all its sessions in one database, so delete those in Antigravity. If Claude
desktop is open, it may keep showing a deleted session until you restart it.

Claude sessions you archive in the Claude desktop app leave the list too and show in **Settings →
Archive** marked as archived in Claude desktop. Unarchive those in Claude; they come back here
within a few seconds. Sessions you delete in the Claude desktop app leave the list as well.

## Open a session in its own app

Sessions from the Claude desktop app or the Codex app open in that app on the same session: click
**Claude Desktop** or **Codex Desktop** under the session, or right-click the row and choose
**Open in**. This is offered only for sessions on the computer you are using, such as the desktop
app's own machine; a session on another machine shows where it came from but can't be opened from
here. Claude needs deep links turned on and you signed in. That is also where you stop a running
session; T3 can't stop a session another app is running. Sessions from a terminal or an IDE have no such link.

## Search other agents' sessions

On web and desktop, the sidebar's **Search** box searches threads across connected environments,
like the command palette (`Cmd/Ctrl+K`). Both also list matching sessions under **Other
Agents**: Claude Code, Codex, Grok, Pi, Antigravity (transcripts and titles), OpenCode, Copilot
CLI, and archived OpenBot sessions whose messages or titles match the query (covering the last 90
days for file-based stores). Sessions that continue in T3 show up as threads instead. With very
large session histories, the newest sessions are searched first; **Partial** means older ones
weren't reached, and the palette labels the group **Other Agents (partial)**.
