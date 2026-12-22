# Hermes Agent

_Fork add-on._ Chat with a [Hermes Agent](https://github.com/NousResearch/hermes-agent) from T3
Code. Hermes keeps running where it is, on this computer or another one, and T3 talks to its API
server over HTTP. Everything else Hermes is connected to, such as chat platforms, cron jobs and
its CLI, keeps working as before.

## Set it up

1. On the Hermes machine, turn on Hermes's API server and its web dashboard, and make both
   reachable from the computer running T3, for example over a tailnet. Give the API server a key
   (`API_SERVER_KEY`) and the dashboard a username and password.
2. In T3, open **Settings → Providers**, add **Hermes Agent**, and fill in the API URL and key.
   The dashboard URL, username and password are optional; they unlock [T3 tools](#t3-tools) and
   the [Hermes settings](#hermes-settings) below. **Agent name** names the sidebar section and the
   composer's Hermes chip; left blank, both say Hermes.
3. Turn the provider on. The keys and password are stored as secrets on the T3 host and never
   sent back to a client.

## Start and find sessions

Hermes sessions live in their own section of the sidebar, named after the agent, above **Other
Agents**, and never inside a project. It lists the T3 threads you started with Hermes together
with the sessions Hermes holds from anywhere else, newest first, from the last three days.
**Load more** goes further back and **Show less** returns to the last three days. Pin a session
to keep it at the top whatever its age. Subagents a session started with Hermes's `delegate_task`
appear indented under it. Collapsed, the section still shows the sessions that are running.
Right-click the section header to **Refresh** it or **Show archived sessions**.

- Click **+** on the section header to start a new session, or pick **Hermes Agent** in any new
  thread's model picker. Either way the thread moves into the Hermes section. Hermes works in its
  own workspace on its own machine, never in a T3 project's folder, so with Hermes picked the new
  thread asks what the agent should work on and names that machine instead of offering a project.
  **Run on** shows that machine too and can't be changed while Hermes is picked; pick another
  provider to choose a machine again.
- Click a session Hermes started elsewhere to continue it in T3 with its history. Its next turn
  goes on in the same Hermes session.
- Right-click a session for **Open** (or **Continue in T3** if it isn't a T3 thread yet),
  **Details**, **Pin** or **Unpin**, **Copy session ID**, **Archive** and **Delete**. **Details**
  shows a session's [details card](#session-details) without bringing it into T3.
- Cmd/Ctrl-click or Shift-click selects several. The menu's actions then apply to every selected
  session they fit, with a count, and a mix of pinned and unpinned ones offers both. **Open** and
  **Details** stay one session at a time, while **Continue in T3** brings in every selected
  session that isn't a T3 thread yet; **Clear selection** ends the selection.

**Archive** archives the session in Hermes too. Archived sessions are listed in **Settings →
Archive**, where **Unarchive** brings them back. **Delete** removes the session from Hermes and
its T3 thread after one confirmation, including the earlier parts of a conversation Hermes
compressed into new sessions. A session that is still running can't be archived or
deleted until it stops.

A session from elsewhere shows in full: its messages, reasoning, and every tool call with its
result, as a turn run from T3 would. Clicking it again brings in whatever Hermes added since, such
as a later run or a reply sent from a chat platform. For a cron job's session, the report the job
delivered (to Discord, for example) also appears at the end, marked with where it went. Nothing is
sent anywhere by this; the chat platform keeps showing exactly what it did.

## Session details

The [thread details card](session-details.md) (`mod+shift+b`) reads a Hermes thread's details from Hermes, whether or
not the thread is running: where the session came from, its message, tool and API call counts,
token totals, cost, and when it was last active or ended. **Machine** is the computer Hermes runs
on. Context is estimated from the stored messages and marked **Estimated**; it leaves out
Hermes's system prompt and tool definitions, so the real use is higher. The window size is shown
only when the session uses the model Hermes is configured with. **Connectors** lists the MCP
servers in Hermes's config. Hermes doesn't report whether they connected, so an enabled server
shows **Enabled** until the session calls one of its tools: then it shows **Connected**, or amber
with the error when its latest call failed. In place of the folder, branch and git controls, the
card says the thread runs on Hermes's machine, in Hermes's own workspace. **Outputs** lists the
files Hermes's edit tools changed; choose one to open it in your editor.

The **Usage** page counts each Hermes session's tokens and cost on the day it was last active,
under its first model.

## Models

With Hermes selected, the composer shows the usual model chip, labelled with the agent's name and
the picked model, or **Default** while Hermes's own model is used. Open it and choose the Hermes
tab: **Default** sits at the top, named after the model Hermes itself is configured with (for
example "Default · GPT-6.1-Sol"), and below it every signed-in Hermes provider has its own group.
Click a provider (or press Enter on it) to expand it; opening one closes the others. The group
holding the current model opens on its own. Searching looks through every provider at once, and
starred models stay at the top of their group. Reasoning and fast-mode traits appear for the picked
model, and for Default when Hermes reports what its configured model supports. The model you pick is
sent with every turn, so you can change it at any time. It applies only to that turn: it never
changes Hermes's config, so its chat platforms, cron jobs and CLI keep using Hermes's default.

Groups and models carry the names their vendors use: **Codex** with **GPT-6.1-Sol**, **Grok**
with **Grok 4.20 Reasoning**, **OpenRouter**, **Kilo**. Hermes can list more models than T3's own
Codex provider, because it lists everything your ChatGPT account can use, including models OpenAI
keeps out of the Codex picker. To see those in the Codex provider too, see
[hidden Codex models](fork-behavior.md#codex-can-show-hidden-models).

Hermes lists some account-only models, such as **GPT-6-Astra**, only while its own Codex sign-in
is fresh. When T3's Codex provider is signed in to the same ChatGPT account, the Hermes **Codex**
group also lists every model T3's Codex sees, so those models stay offered and the list follows
your account as it changes.

T3 checks that Hermes is reachable at every provider health check, but re-reads its model list only
about every 30 minutes. A model or provider you just added, removed or signed in to on Hermes, or a
new default model, can take that long to show in the picker, and longer while T3's
[background checks](diagnostics.md) are paused, off or set further apart. To see it right away,
select **Refresh provider status** in **Settings → Providers** (web and desktop) or **Refresh
providers** in the environment's settings (mobile). **Refresh** on the Hermes sidebar section
reloads only sessions. Reopening the picker normally uses the cached list. If your Hermes
version doesn't support the lighter check, T3 re-reads the models at every health check instead.

**Settings → Providers → Hermes Agent → Models** groups the models by Hermes provider. Expand a
provider to hide single models, or turn off its switch to hide the whole provider. Hiding only
changes what T3 offers; Hermes, its chat platforms and its other clients still see every
provider.

Some providers are never offered through Hermes because their terms don't allow their models to
be used from another app: Anthropic always, and Google when signed in through Gemini CLI or
Antigravity rather than an API key. They are listed under **Unavailable** in the Models section,
together with providers Hermes isn't signed in to; hover one for the reason. Kilo's gateway shows
only its free models, which need no key.

## Hermes settings

The Hermes Agent card in **Settings → Providers** also has these sections. Each needs the
dashboard filled in, and until it is they say so. On a remote connection without provider
management access they say that instead.

- **Hermes config**: every Hermes setting, by category, with search. This is Hermes's global
  config, so changes also apply to its chat platforms, cron jobs and CLI. Hidden values show as
  `••••••`: leave one as is to keep the stored value, or replace it completely. Editing text
  around it makes the save fail and asks you to enter that value again.
- **Hermes keys**: set, replace or remove Hermes's environment keys. Values are write-only: T3
  only shows whether a key is set.
- **Custom endpoints**: add an OpenAI-compatible endpoint, make one the default, or remove it.

## T3 tools

With **T3 tools** on, Hermes can list your T3 projects and threads, start T3 coworker threads
(Codex, Claude, Grok and the rest) in any of them, wait for them, read them, message them and stop
them. Each coworker is its own
thread in its project, and Hermes links to it in its reply. A coworker that runs on Hermes itself
lands in the Scratch project, like every Hermes thread. Hermes can call only these project and
thread tools; T3 refuses any other T3 tool even if Hermes's own config is changed to include it.

To turn it on, fill in the dashboard (T3 sets the tools up through it), open **Settings →
Providers → Hermes Agent → T3 tools**, check **T3 address Hermes uses** and flip the switch. The
address is T3's own `/mcp` address, such as `https://<mac>.ts.net/mcp`, and must be reachable from
Hermes's machine. The desktop app fills in its Tailscale address when it has one; otherwise the
field may start with the address you opened T3 at. A VPN with a
strict kill switch on Hermes's machine can block the connections Hermes starts over Tailscale, even
while connections coming in still work. If T3's tools can't be reached from Hermes, try an address
it can reach outside Tailscale, such as this computer's LAN address and T3's port
(`http://<lan-address>:3773/mcp`). To change the address, turn the switch off, edit it, and turn it
back on.

- Only Hermes's API server, which T3 uses, gets the tools. T3 pins every other platform, including
  Discord, cron and the CLI, to no MCP servers while the switch is on, and puts their settings
  back when you turn it off.
- Turning the switch on or off restarts the Hermes gateway, so chat platforms such as Discord drop
  for a moment. If Hermes refuses the restart, the switch still applies: Hermes picks up the change
  on its own shortly.
- The tools work only while a Hermes thread in T3 is running a turn, and only one at a time: with
  two Hermes threads running at once, T3 can't tell which one is calling and refuses.
- Saving a platform in Hermes's own `hermes tools` picker drops its "no MCP" pin, so that platform
  would see T3's tools again. Turn the switch off and on to pin it again.
- The computer running T3 has to be awake and reachable from Hermes.

## Limits

- Images (PNG, JPEG, GIF, WebP) are sent with the message, up to about 7 MB of images per
  message. Large PNG and JPEG images are scaled down to 2000 pixels on their long side first, so
  the limit mostly matters for several images at once. A message over it isn't sent, and its error
  says so. Other files aren't sent; the message names them instead.
- Hermes may not be able to look at an image from an earlier message again. Attach it again to
  ask about it later.
- An image can't be added to a run that is already working. Send it after the run finishes, or
  queue the message.
- T3's own text jobs, such as thread titles and commit messages, don't use Hermes, so they don't
  fill Hermes's session history.
- The mobile app has no Hermes section, settings or details card yet.
