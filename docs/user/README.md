---
slug: index
---

# T3 Code user guide

1. [Install T3 Code](./install.md) on the computer with your code. Sign in to one [coding agent](./install.md#providers) with your own subscription or API key.
2. Open a folder and choose [New thread](./thread-sidebar.md#start-a-thread). For parallel work in a Git repo, choose **New worktree** to give each thread its own branch and files.
3. Check the [permission mode](./permission-modes.md) before sending your request.

To work from a [phone or browser](./remote-access.md), keep that computer awake. Each computer running your agents is an **environment**.

Pages marked _fork add-on_ document features only ndev.t3code has. <!-- Fork add-on(core) -->

![Desktop, web, and phone clients connect to the T3 Code server on your host, which drives the coding agents installed there; agents talk directly to your provider](./images/how-it-works.svg)

## Documentation index

### Getting started

- [Install, sign in and import conversations](./install.md)
- [FAQ and licenses](./faq.md)
- [Build and update ndev.t3code](./fork-updating.md) — _Fork add-on_; build from source and update. <!-- Fork add-on(upstream-sync) -->
- [Where ndev.t3code differs](./fork-behavior.md) — _Fork add-on_; what differs from upstream, where to report problems, and small add-ons without their own page. <!-- Fork add-on(core) -->

### Everyday workflow

- [Start, move, group or snooze threads](./thread-sidebar.md)
- [Messages, attachments, activity log and rewind](./composer.md)
- [Permission modes](./permission-modes.md)
- [Git, diffs, pull requests and issues](./source-control.md)
- [Session details](./session-details.md) — _Fork add-on_; a thread's model, context, MCP servers and changed files. <!-- Fork add-on(session-details) -->
- [Save and export threads](./save-and-export-threads.md) — _Fork add-on_; export a thread as Markdown or JSON, or save it to notes. <!-- Fork add-on(thread-export,save-to-notes) -->
- [Subagents and delegation](./subagents.md)
- [Terminal](./terminal.md)

### Workspace tools & media

- [Browser, profiles and recordings](./browser.md)
- [Devices](./devices.md)
- [Visual replies and MCP apps](./html-renders.md)
- [SnapShots](./snap-shot.md)
- [Voice input](./voice-input.md)
- [Prompt links](./prompt-links.md)

### Projects, automation & customization

- [Project settings, cleanup and scheduled tasks](./project-settings.md)
- [Project configuration (`t3.json`) and actions](./t3-json.md)
- [Projects with several repositories](./multi-repo-projects.md)
- [Workflows](./workflows.md)
- [Text generation models](./text-generation.md)
- [MCP servers and skills](./tools.md)
- [Appearance and themes](./appearance.md)
- [Custom frontends on desktop](./custom-frontends.md)
- [Shortcuts and keyboard focus](./keybindings.md)

### Providers

- [Codex](./providers-codex.md)
- [Claude](./providers-claude.md)
- [Grok Build](./providers-grok.md)
- [Antigravity](./providers-antigravity.md)
- [OpenCode](./providers-opencode.md)
- [Kiro](./providers-kiro.md)
- [Pi](./providers-pi.md)
- [Muse Code](./providers-muse.md)
- [fx](./providers-fx.md)
- [GitHub Copilot](./providers-copilot.md)
- [ACP providers](./providers-acp.md)
- [Hermes Agent](./hermes.md) — _Fork add-on_; chat with a Hermes Agent over its API. <!-- Fork add-on(hermes) -->
- [OpenBot](./openbot.md) — _Fork add-on_; read-only historical OpenBot usage and archive sessions in Other Agents. <!-- Fork add-on(openbot) -->

### Remote, mobile & integrations

- [Remote access, guest links, mobile alerts and moving threads](./remote-access.md)
- [T3 Connect troubleshooting](./t3-connect-troubleshooting.md)
- [Home Screen widgets](./home-screen-widgets.md)
- [Connect outside agents over MCP](./outside-agents.md)
- [MCP hub](./mcp-hub.md) — _Fork add-on_; connect OAuth, header-only, and stdio agents with revocable access. <!-- Fork add-on(mcp-hub) -->
- [Sessions from other agents](./other-agents.md) — _Fork add-on_; follow and continue outside sessions. <!-- Fork add-on(other-agents) -->
- [Agent instructions](./agent-instructions.md) — _Fork add-on_; delegation, worker models and agent rules as settings. <!-- Fork add-on(agent-instructions) -->
- [Secrets and headless 1Password](./secrets.md)

### Operations, monitoring & admin

- [Running T3 Code in the background](./background-service.md)
- [Updates and V1 recovery](./updating.md)
- [Usage, pricing and limits](./usage.md)
- [Diagnostics, power and issue triage](./diagnostics.md)
- [CLI reference (`t3`)](./cli.md)
- [Privacy, telemetry and crash reports](./telemetry.md)
- [Managed policy](./managed-policy.md)
