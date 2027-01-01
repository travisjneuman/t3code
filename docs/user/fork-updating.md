# Build and update ndev.t3code

> New to the fork? Start with [Getting started with the fork](./getting-started-fork.md) for a
> 5-minute single-machine quickstart, provider customization, optional multi-host fleet setup, and
> rebranding steps.

ndev.t3code is an unofficial fork of [T3 Code](https://github.com/pingdotgg/t3code) with extra
add-ons. Everything else works as the T3 Code guides describe, starting with
[Install T3 Code](./install.md). This page covers what differs: getting the fork's desktop app and
keeping it current with upstream. [Where ndev.t3code differs](./fork-behavior.md) covers the rest.

## Build the desktop app

You need macOS, [Vite+](https://viteplus.dev/guide/) (`vp`), and at least one installed,
signed-in [provider](./install.md#providers).

```bash
git clone https://github.com/travisjneuman/t3code.git
cd t3code
vp i
vp run dist:desktop:dmg:arm64   # on an Intel Mac, use dist:desktop:dmg:x64
```

The app is saved in `release/`. Keep the checkout where it is after installing: the app remembers
the folder it was built from and updates from it.

The fork's desktop app has its own app identity, so it installs beside the official T3 Code app.
Its server keeps its data in `~/.t3`, the same place as the official app, so your threads,
settings, and providers carry over. Because they share that data, run one of the two at a time.

The fork publishes no desktop releases or package-manager builds. The package managers in the T3
Code install guide install official T3 Code.

## Update from source

A packaged macOS build updates from its source checkout when that folder still exists and is a git
work tree. To use a different checkout, set `T3CODE_SOURCE_REPOSITORY_PATH` to its path in the
environment the app starts from.

The checkout needs two remotes:

- `upstream`, pointing at the official repository:

  ```bash
  git remote add upstream https://github.com/pingdotgg/t3code.git
  ```

- `origin`, pointing at your copy of the fork. It must not be the official repository.

Run `node scripts/fork-setup.ts status` to verify your checkout remotes and fork settings, and
`node scripts/fork-setup.ts guard-upstream` to configure `upstream` with its push URL locked to
`no_push`.

When a new upstream T3 Code nightly is out, the update button and **Settings → About** offer
**Sync & Build** and name that nightly's version. **Sync & Build** merges everything on upstream's
`main` into the checkout's `main`, including changes that aren't in a nightly yet, keeps the fork's
additions, verifies and compiles the build once on this Mac before pushing, and packages the app
reusing that compiled output. When Electron and native dependencies are unchanged since the
installed build, packaging takes an APFS copy-on-write `.app` overlay fast-path (`cp -cR`) instead
of a full Electron rebuild. Then **Restart & Install** swaps the new build into place, keeping the
prior app bundle in the state folder until the updated app boots cleanly to `Ready`, and removes
temporary build files.

If you prefer Mac UI updates to restart in ~2 seconds without waiting on or interrupting local
agent runs, you can optionally run the local server as a detached macOS `launchd` LaunchAgent via
`scripts/tjn-mac-server-launchd.ts` and turn off **Local environment** in Desktop Settings
([detached macOS server](../operations/fork-host-releases.md#detached-macos-launchd-server-opt-in)).

On a source build, pressing the update button runs the whole release without a confirmation
dialog: it rechecks provider updates, then merges and builds the app, builds and updates the
connected fork hosts, and updates providers on every connected machine. The app restarts on the
new build once no agent turn is running on this Mac.

When the checkout has commits the installed app wasn't built from but no newer nightly is out, the
update button says so, and **Sync & Build** builds them at the current nightly's version.

The merge is committed and a push is attempted before building, so configured fork hosts can build
the same commit alongside this Mac. If the build fails, the merge stays in place and the installed
app is unchanged; the app attempts to stash tracked repair edits as
`local source update: unbuilt fixes`. Build fixes are committed only after a successful build. If
merging fails, the app attempts to abort the merge. Follow any cleanup instructions in the error
message and keep any files it reports as left in the checkout before retrying.

Sync and update refuse to start while the checkout has uncommitted changes, is not on `main`, or is
in the middle of another merge.

### Checks before installing

Upstream sometimes renames an export, changes a JSX prop, or removes a symbol that fork code still
uses. Because Vite bundles without typechecking, that can pass bundling and fail only at runtime.
Before building, **Sync & Build** runs a scoped `@effect/tsgo` compiler gate across fork and
modified upstream TypeScript files (falling back to a dangling-name scan only if `tsgo` is
unavailable) and hands any diagnostics to the repair agent to fix before bundling. Packaging also
verifies emitted server CLI bundles for forbidden external ESM imports so single-executable fleet
host builds do not break.

A finished build is installed only while the checkout is still at the commit it was built from. If
a commit lands after the build, such as a fix or another sync, the update check offers a new build
instead, and **Restart & Install** refuses the old one and asks you to update again.

**Restart & Install** performs a non-destructive swap: if replacing the bundle fails, the install
helper restores the prior app immediately, and on a successful swap it preserves the previous `.app`
at `previous-app.bundle` inside the state folder until the new build boots cleanly past startup and
reaches `Ready` (or clears on startup in detached local-server mode).

Connected fork hosts are updated only after this Mac app runs the new build, so a build that breaks
the Mac never reaches them. See
[Connected fork hosts](./fork-behavior.md#connected-fork-hosts-follow-the-desktop-apps-local-builds).

### Database copy before a migration

Some updates change the format of the database that holds your threads. Before installing one of
those, **Restart & Install** saves a copy of the database in `source-update-recovery` inside the
app's state folder (`~/.t3/userdata` by default). Updates that don't change the format make no copy.
Neither does an app that connects only to other machines, with its local environment turned off.

The app deletes the copy by itself once the new version has updated the database and started
successfully. Until then it stays, and the app never restores it for you. If the new version doesn't
start, keep that folder: it is your data from just before the update.

If an update says the folder **is left from an earlier update**, that earlier update was never
finished, for example because the new app couldn't be moved into place. Nothing was installed and
your database wasn't changed. Move `source-update-recovery` out of the state folder, keep it until
you're sure you don't need it, then press **Restart & Install** again. The app won't reuse or
replace an old copy, since you may have worked in the app after it was made.

If the app is closed while it is copying, the current app and database stay as they were. The
unfinished copy, `source-update-recovery.staging`, is deleted the next time an update needs a copy.

The installed app makes the copy, not the new one. The first update to a version with this feature
is still installed by the older app, so that one update makes no copy.

### Repair agents

Most routine merge conflicts never need an LLM at all. A custom `.gitattributes` merge driver
(`scripts/git-merge-driver.ts`) deterministically resolves i18n translation catalogs,
`package.json`, `knip.jsonc`, and `routeTree.gen.ts` during `git merge`, and an empty-base `diff3`
additive `Fork add-on` resolver keeps both upstream and fork additions in place whenever the merge
base is empty and delimiters are balanced.

When small conflicts still remain (up to 3 files and 6 hunks) and Pi is the leading repair agent,
the updater first attempts a fast single-turn, zero-tool structured JSON patch before escalating to
the full interactive tool-loop repair agent.

Conflicts and build breaks that still need interactive repair go to a repair agent.
**Settings → Maintenance → Source update repairs → Repair agents** lists the agents to try, in
order. Each row picks Pi or Claude Code, a model from that provider's current list, and an effort,
the same way the Agents model settings do; the arrows change the order. The default is Pi on an
Anthropic model with its API key, then Claude Code on its own sign-in, then Pi on an OpenAI model:

```text
pi anthropic/claude-opus-5-5 medium
claude claude-opus-5-5 high
pi openai/gpt-6.2-sol medium
```

The desktop app reads the list saved on its own machine. Pi uses the API keys it has stored
(`pi auth login <provider> --api-key`), so its runs spend API credit; Claude Code uses its own
sign-in. An agent that isn't installed, isn't signed in, or has run out of credit is skipped for
the next line, so keep at least one that is ready where the app can find it. If an agent hits a
project-level billing or spending-cap `429`, remaining models on that same provider are
short-circuited immediately instead of retrying it. The sync button names the agent that is
working, and the sync result lists each agent that was skipped and why; "not signed in; run
`claude auth login`" means Claude Code's sign-in has expired.

Claude Code's own sign-in expires now and then. On a Mac, a one-year token keeps repairs working
in the meantime: run `claude setup-token`, then save the token in your login Keychain (the
command asks for it, so it stays out of your shell history):

```bash
security add-generic-password -U -a "$USER" -s t3code-repair-claude-token -w
```

Repairs read it each time they run Claude Code, so a new token takes effect without a restart.
If the token stops working (revoked or expired), the repair tries Claude Code again on its own
sign-in before moving to the next agent. When that retry works, the sync result says Claude Code
ran on its own sign-in because the token was rejected; the token run is listed as skipped only if
the retry fails too.
Remove it with `security delete-generic-password -s t3code-repair-claude-token`, and revoke the
token itself in your Claude account's Claude Code settings. Pi's repair sessions
are saved like any other Pi session, named `t3 repair` and the step, so they show under Other
Agents and in Usage.

### Background sync

The app also checks for a new nightly a minute after it starts and every 30 minutes after that.
When one is out, it merges that nightly into `main` without building, and the update button then
offers **Sync & Build** for it. The background check uses no repair agent: if upstream's changes
conflict with the fork's in a way it can't settle by itself, it skips that nightly until a newer
one is out or you press the merge button.

The merge button beside the update button (**Sync fork with official T3 Code**) merges everything
on upstream's `main` branch, including changes that aren't in a nightly yet, without building. It
uses the repair agents for conflicts. **Sync & Build** does the same merge first, so you don't need
to press the merge button before updating.

### Pushing the merge

After a merge, the app pushes `main` to `origin`. If the push fails, for example because you can't
write to it, the update reports the skipped push; the local merge stays in place and the build can
continue on this Mac alone, since connected hosts build only a commit that reached `origin`. It
never pushes to `upstream`.

Builds for connected hosts are optional and off without a private host inventory at
`~/.config/t3code-fork/hosts.json`. Its optional top-level `"repository": "owner/name"` setting
defaults to the checkout's `origin`
([setup](../operations/fork-host-releases.md)).

The repository also carries two older GitHub workflows, a scheduled upstream merge and a hosted
nightly Mac release. They are turned off on this repository and aren't needed: the desktop app does
every merge and build, and the workflow's merge skips the lockfile rebuild and add-on checks the
app runs ([details](../operations/fork-host-releases.md#release-source-and-mirrors)).

## Release feed

When source updates are off, for example on another platform or after the checkout was moved, the
app updates from GitHub Releases only if its build named a repository, as `owner/name`, in
`T3CODE_DESKTOP_UPDATE_REPOSITORY` or `GITHUB_REPOSITORY`. A local build without either has no
release feed; update it by pulling and building again.

For release-based server updates, set `T3CODE_RELEASE_REPOSITORY=owner/name` or
`T3CODE_RELEASE_BASE_URL` on the host; see
[Where servers download releases from](./fork-behavior.md#where-servers-download-releases-from).

## Updates run at once

A T3 server update and a provider update on another machine start as soon as they are asked for,
whatever that machine's sessions are doing. Threads a restart interrupts resume by themselves when
[Continue threads after restarts](updating.md#before-you-update) is on, which is the default.

Two updates still wait, both for work running on this machine right now:

- The app's own restart into a new version waits while a session on this machine is running or
  waiting for an approval or your input, whoever asks for the restart, including
  **Update everything**, a remote client, or an agent. A Hermes Agent counts while its gateway is
  busy or any of its agents are running. Paused and stopped sessions hold nothing up.
- A provider update on this machine first closes that provider's idle sessions so it can restart
  cleanly, and waits only while one of them is in the middle of a turn.

A waiting update shows in the sidebar as **Waiting for N active sessions on** this machine's name,
and runs as soon as they finish. **Update now** runs it right away; **Cancel** drops it, and a
downloaded app update stays ready for the update button. If an update is still waiting after 4
hours, you get one notification. A waiting app restart is forgotten if you quit the app.
