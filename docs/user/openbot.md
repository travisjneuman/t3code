# OpenBot

_Fork add-on._ Chat with your OpenBot agents from T3 Code and follow every
conversation they hold. T3 reads OpenBot's own database and sends through OpenBot's **Local
scripts** API, so OpenBot keeps running as it is, with its schedules, side threads and its own app.

## Set it up

1. In OpenBot, turn on **Local scripts** for each agent you want to message from T3.
2. In T3, open **Settings → Providers**, add **OpenBot**, and turn it on. Add it on one server
   only, usually the desktop app you use every day.
3. If OpenBot runs on another machine, set **SSH host** to that machine, as you would type it after
   `ssh`. The T3 server must reach it with a key and no password prompt, and the machine needs
   node 22.13 or newer. T3 reads OpenBot's conversations and sends messages there, so OpenBot's
   Local scripts API never has to leave that machine. Leave it blank when OpenBot runs on the same
   machine as the T3 server.
4. Leave **OpenBot folder** blank to use OpenBot's default folder on OpenBot's machine
   (`~/Library/Application Support/OpenBot` on macOS, `%APPDATA%\OpenBot` on Windows,
   `~/.config/OpenBot` on Linux). Set it when OpenBot keeps its data somewhere else, for example a
   Docker install whose data folder is mounted at another path.

The provider shows **Authenticated** once it has read OpenBot's agents. OpenBot writes a new Local scripts
token each time it starts; T3 reads it on OpenBot's machine for every request and never copies it,
stores it or sends it to a client.

The **Usage** page shows the tokens and cost OpenBot records for each turn, by model. It keeps
counting them after you turn the provider off, as long as T3 can still read `openbot.db` (OpenBot
itself need not be running).

## Find and open conversations

Each OpenBot provider has its own section in the sidebar, above **Other Agents**. It is titled with
the provider's name from **Settings → Providers**, or **OpenBot · <SSH host>** when OpenBot runs on
another machine and its name is left as "OpenBot". It lists each agent's main conversation as
**Name - Role**, newest first, with the role shortened to its initials (Chief Technology Officer is
CTO, Chief of Staff is CoS; hover a row for the full role). The agent's side threads are nested
under it like subagents. A side thread shows when it is running; click the count beside the agent
to show them all. Collapsed, the section still shows the conversations that are running.

- Click a conversation to open it in T3 with its history, tool calls and reasoning included. It
  opens in the Scratch project, since OpenBot works in its own folders. Clicking it again later
  brings in whatever OpenBot added since.
- An agent is listed once it has a conversation or a side thread in OpenBot. A conversation with
  no messages isn't listed, even after you open it, until you or OpenBot write in it.
- Click **+** beside the section title to message your Chief of Staff: the agent whose role is
  Chief of Staff, or else the first agent T3 can message. If no agent has Local scripts on, T3 says
  there is no OpenBot agent to message.
- In an OpenBot thread, the **OpenBot agent** picker left of the model picker switches to another
  agent's main conversation and takes what you typed along. Agents marked **(Local scripts off)**
  can't be picked.
- Right-click for **Open in T3** (**Open** once it is a T3 thread), **Copy conversation ID**, and,
  once opened, **Archive thread** and **Delete thread**. These act on the T3 thread only; the
  conversation stays in OpenBot, and opening it again brings back an archived thread. Neither works
  while a T3 turn is running in it.
- Right-click the section header to **Refresh**. The section also refreshes when T3 comes back to
  the front.

## What you can send

T3 sends only to an agent's **main conversation**, and only when that agent has Local scripts on.
Side threads and agents without Local scripts show an eye icon: you can read them in T3 but not
message them. T3 never starts a second chat with an agent, so its history and context stay in one
place, and agents still message each other inside OpenBot, as they always do.

- A new thread can use OpenBot too: pick OpenBot in its model picker, and sending opens the Chief
  of Staff's main conversation with your message in it. A thread already running on another
  provider can't switch to OpenBot.
- T3 can't start or message side threads, because OpenBot's Local scripts API only posts to an
  agent's main conversation, and OpenBot's team access signs members in through openbot.run, so it
  can't stay on your own network. Start side threads in OpenBot, or ask an agent in its main
  conversation to bring another agent in. OpenBot isn't offered for Compare agents or a scheduled task, which each start a new
  thread.
- Messages are text only. Attachments are refused.
- The model picker lists the provider and model pairs OpenBot already uses for an agent or a
  running session. Picking one moves the agent there from your next message, in OpenBot too and for
  all of its conversations, since OpenBot sets the model per agent. OpenBot refuses a model it has
  not listed, and a change of provider while the agent is working; T3 then shows OpenBot's reason
  and does not send. Models are named as everywhere else in T3, such as Claude Opus 5.5.
- The model picker's **Reasoning** sets the agent's reasoning effort the same way, for all of its
  conversations from your next message. It starts at the effort the agents on that model use. If
  a model doesn't offer the level you pick, OpenBot says which levels it does and T3 does not send.
- Access, computer use and notifications can only be changed in OpenBot, so OpenBot chats have no
  permissions control.
- OpenBot chats have no **Agents preset** control either. The agent you message delegates to other
  agents under OpenBot's own rules, and T3 sends OpenBot only what you type.
- A turn can't be stopped or steered from T3, because OpenBot offers no way to do that from
  outside. Stop it in OpenBot if you need to.
- In the sidebar, a conversation OpenBot is working on outside T3 shows a spinner labelled
  **Running in OpenBot**. That state comes
  from the last refresh, so it can lag behind OpenBot.
- If you message the same agent from OpenBot's app while a T3 turn is running, those messages may
  show up in T3's turn.
