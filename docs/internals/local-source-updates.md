# Local source updates

A packaged macOS build of the fork whose source checkout is still available updates
from that checkout instead of a release feed. `LocalSourceUpdates`
(`apps/desktop/src/updates/LocalSourceUpdates.ts`) turns the desktop update button
into "merge the newest upstream nightly into the fork, push it, build it here, swap
the bundle". The fork only pulls from upstream: every push goes to `origin`, never to
`upstream`, and nothing opens an upstream pull request. `ForkDesktopUpdates`
(`updates/ForkDesktopUpdates.ts`), which `main.ts` provides through `fork/layers.ts` in place of
upstream's `DesktopUpdates.layer`, routes check, download, and install to it whenever it reports
`enabled`; otherwise the release feed is the repository named at build time
(`T3CODE_DESKTOP_UPDATE_REPOSITORY` or `GITHUB_REPOSITORY`), and a build without one has no feed.

## Target: the nightly tag, not upstream/main

The merge target is the newest `v*-nightly.*` tag contained in `upstream/main`, not
the branch tip. A nightly tag is a commit upstream already built and released, so
the fork never lands on an arbitrary in-between commit, and the tag doubles as the
version label and `--build-version` (tag without the leading `v`).

- Fetch takes only `main` and `refs/tags/v*`, with `--no-tags`. Upstream force-moves
  rolling tags (`android-nightly`, `desktop-preview`), and `--tags` fails the whole
  fetch on them. Version tags never move, so one that did is still refused rather
  than clobbered. There is no `--prune`: with a tag refspec it would delete
  fork-local `v*` tags.
- Selection sorts by `v:refname`, not `creatordate`. The tag name encodes version,
  date, and run number, while a lightweight tag's creator date is its commit date.
  The list is ascending and the last line wins, so tail-truncated command output
  still contains the newest tag.
- The build stamps the tag's version into the release package manifests, as
  upstream's release workflow does, and restores them afterwards. The server
  reports its own package version, so an unstamped build shows a client/server
  mismatch and offers a server update that does not exist.
- "Behind" is counted against the tag's commit. A fork that already contains it is
  up to date even if `upstream/main` has moved on, as long as the running app is on
  that nightly and was built from the checkout's `HEAD`. Builds stamp
  `t3codeCommitHash` as a 12-character short hash while inspect reads the full
  `HEAD`, so `runsCheckedOutCommit` compares them as a prefix; exact equality never
  matches and offers the same nightly forever. The `fix(desktop): build upstream
  nightly` commit lands after the build that stamped its parent, so inspect counts
  a `HEAD` that is that commit, directly on the stamped one, as built.

## Merge, push, then build

Update commits the merge before it builds and pushes it right away, so configured
[fork hosts](../operations/fork-host-releases.md) build that commit while the Mac
builds it. A failed build therefore leaves the merge commit in place; the next
Update builds it again without merging.

1. **Merge.** `git merge --no-ff --no-commit` of the nightly's commit, then conflict
   repair, the lockfile rebuild and the marker check (below), then
   `git commit --no-verify` as `chore(sync): merge upstream nightly <tag>`, with any
   accepted marker dispositions in the body. Hooks are skipped so the formatter cannot
   rewrite upstream files. A failure here attempts `git merge --abort` without
   staging edits during cleanup: that could discard unrelated work created while the
   agent ran. Cleanup checks Git's exit status; failure reports manual recovery with
   Git's output. After a successful abort, untracked files that appeared while a repair
   agent ran are removed, since the abort already undid that agent's edits and a leftover
   would make the next inspect refuse the checkout. Any other remaining modified or
   untracked paths are reported as "left in the checkout" rather than removed or claimed
   clean.
2. **Push.** The merge is pushed (see below). A successful push hands the commit to the
   host builds; a skipped push builds the Mac alone.
3. **Build.** While it builds, Update writes `<git-dir>/checkout-hold` holding its pid,
   which the owner's checkpoint hook and repository sync honour by skipping the
   checkout, so neither commits the version stamp mid-build. It clears any earlier
   unused build, runs `vp i` (nightlies change dependencies), runs the dangling-name
   scan below, stamps the version, and runs
   `vp run dist:desktop:artifact --platform mac --target dir` for the app's own
   architecture (`arm64` or `x64`). Build scratch (`TMPDIR`, `TMP`, `TEMP`) stays under
   the build's output directory, not system temporary storage. `T3CODE_FORK_BUILD` is set
   to the 12-character `HEAD`, which is compiled into the server as its fork build, so
   hosts and the Mac can be matched to one commit.
4. **Fix commit.** If the build changed anything (the regenerated route tree, the
   install's lockfile, agent fixes), it is staged with `git add -u`, checked for marker
   loss, committed as `fix(desktop): build upstream nightly <tag>`, and pushed. That push hands the fix
   commit to the host builds too, queued behind the merge commit's run.

On a build failure, tracked edits and the files repair agents created are stashed as
"local source update: unbuilt fixes" and the build output is deleted; other untracked
files are left untouched and reported as checkout leftovers. A failed stash is surfaced as a checkout that may still be dirty
and needs manual recovery. The hold is removed either way.

When the fork already contains the nightly, Update reuses a finished build of `HEAD`
that was never installed, pushes again, and offers it. If the running app is already
that nightly built from `HEAD`, it reports that there is nothing to update. Otherwise
it builds `HEAD` without merging.

Post-repair and build-finalization staging uses `git add -u`, never blanket staging
of untracked files. Once an agent settles every conflict, its edits to files that merged
cleanly are staged the same way, so the merge commit holds all of them, and
files added by Git's merge are already in the index. The only additional new files
allowed are exact destinations of accepted `moved` dispositions and files that appeared
while a repair agent ran (an agent often splits a reshaped module into a new file);
each is staged by its literal path. Attribution is a before-and-after listing of
untracked files around each agent run, so a file another program creates in that window
counts as the agent's. Any other non-ignored untracked files at these staging points
fail the operation with a bounded path list and are left untouched.
Finalization happens after the temporary release version has been restored. The
repository lock does not detect concurrent edits to tracked files by other programs;
those edits can still be staged, committed, or affected by cleanup. Avoid other
writers during a run.

The push is best-effort and goes only to `origin`, which must not be upstream. Whoever
builds the fork may have no write access to it, so a failed push never fails the
update: the merge and build stand, and the result says the push was skipped. Nothing
ever pushes to `upstream`.

When `TJN_REPO_SYNC_RUNNER` names an existing repository sync script, the push runs
`python3 <runner> push-safe` in the checkout instead of `git push origin HEAD:main`, so
the owner's other checkouts are pulled to the same commit. A Finder launch has no shell
environment, so the variable is read from the login shell with `PATH`. The runner
exits 0 when it refuses, so only a last output line starting with `pushed` counts as
pushed; a push whose fan-out was blocked is logged as a warning.

The desktop build bundles without typechecking, so fork code that still uses a name upstream
deleted builds and fails only at runtime. Before the build, Update lists such names: names a file
lost between the installed build's upstream base and HEAD's that the fork's copy still uses, and
names gone from every upstream file that a fork-changed file uses. A non-empty list gets one
build-repair agent pass first, reporting dispositions like the build repair. Names of three or
more characters count everywhere; one- and two-letter names count only where a file imports or
exports them, so a renamed short import is caught (upstream's `m` → `mSource` slipped through on
2026-12-15 and crashed the app with `ReferenceError: m is not defined`) without listing loop
variables. The scan ignores comments and quoted strings, may list a name the fork defines itself, and is skipped when the
installed build's commit is unknown; a scan that fails is logged and skipped rather than failing
the build. Files outside the fork's diff are read from the held checkout and tokenized in process:
`git grep` with one `-e` per name tests every line once per name, and it ran for 25 minutes with a
few hundred names.

## Sync without building

`syncSource` (the sidebar merge button) merges the tip of `upstream/main` itself,
commits it as `chore(sync): merge upstream main <sha>`, and pushes, with the same
conflict handling and marker check but no build. Its push does not start host builds;
only Update's do. Update then has two triggers: the fork is behind the newest nightly,
or the fork already contains it (merged by a sync) while the running app is older, in
which case it builds `HEAD` without merging. Sync and update share one lock
because both rewrite the checkout, and the exported `inspect` takes it too, so an
update check never reads the checkout mid-merge.

The sidebar button's tooltip and accessible label show the current phase: fetching,
merging, resolving conflicts (with the conflict count and the repair agent working on
them), checking fork add-ons, repairing (also naming the agent), committing, and pushing. The main process owns progress;
a fork IPC snapshot plus events keep reloaded and additional windows in sync.
Concurrent interactive requests join one in-flight result, with one completion
clear per operation. Older desktop shells retain the generic syncing label.

`ForkDesktopUpdates` also runs `autoSyncSource` a minute after startup and every 30
minutes, then rechecks for updates; it never builds. It merges only the newest
nightly (the same target update uses), not `upstream/main`, because update builds
are keyed to nightly versions: commits past the nightly would sit unbuilt until
the next one anyway. It has no agent: any conflict outside `pnpm-lock.yaml`, or a
lost `Fork add-on` line, aborts the merge, and that nightly is remembered (in memory)
and skipped until a newer one lands or the button, which has the agent, merges it. A dirty checkout fails
`inspect`, so a round during local edits is a logged skip. Every round that
merges tries the same push.

## One build per checkout

Two desktop builds in one checkout overwrite each other's `dist` output, and a merge
during a build changes the code being built. `scripts/build-desktop-artifact.ts` holds
`release/.desktop-build.lock` (gitignored, holding its pid) for the whole build, and a
second build refuses to start. Sync, auto-sync and update check the lock before they
touch the checkout: auto-sync skips that round and tries again 30 minutes later, and
the button or update reports the running build. `inspect` leaves the version stamp in
place while a build holds the lock, since that build owns it. A lock whose process is
gone, or older than six hours, is stale and replaced. The app's own `vp i` runs before
its build takes the lock, so a terminal build started during that install is not
caught.

## Conflicts

`pnpm-lock.yaml` is never merged as text. Every merge, conflicted or not, replaces
it with upstream's file and runs `vp i --lockfile-only` before committing, so the
fork's lockfile is always upstream's plus the entries fork manifests add. A clean
text merge is not safe: upstream rewrites peer suffixes (`@volar/typescript@2.4.28`
becoming `@volar/typescript@2.4.28(typescript@7.0.2)`) across every importer it
owns, git keeps the fork-only importers' old references, and pnpm rejects the
result with `ERR_PNPM_LOCKFILE_MISSING_DEPENDENCY`. Fork hosts install the pushed
merge commit from a clean checkout before the Mac build could fix it, so the
lockfile has to be right in the merge commit itself. When the Mac's build needs a fix
commit, its push queues another host run, so the hosts end on the same commit as the
Mac even if their run for the merge commit failed.

The route tree is the opposite case. The web build regenerates `routeTree.gen.ts`, and
a merged copy can differ from it in route order alone, so host builds restore it after
building, as they do the version stamps, and the Mac's build-fix commit records the
regenerated file. Without that, every host failed its post-build clean check.

## Agent fallback

Conflicts outside the lockfile, and a merge that no longer builds (upstream
reshaped something the fork imports), go to a headless agent run in the checkout: `pi -p` or
`claude -p`, in the order of the `sourceUpdateRepairAgents` setting
([`repairAgents.ts`](../../packages/contracts/src/repairAgents.ts)). The desktop reads that
setting from its own environment's `settings.json` in the state directory at each repair, so
the main process needs no connection to its server. Before each agent runs, its sign-in is
checked (`claude auth status --json`, or `pi auth check --model <model> --json`, 20-second
limit); one that reports no usable credentials is skipped rather than started, and a check
that fails or times out lets the agent run. Claude Code runs get `CLAUDE_CODE_OAUTH_TOKEN` when
the app has one in its environment or, on macOS, in the Keychain item
`t3code-repair-claude-token` (read at each run, passed only to that child, never logged); with
a token the sign-in check is skipped, since it reports only the CLI's own login. A token run
that fails (a revoked or expired token exits at once) retries Claude Code on its own sign-in,
with the variable removed from the child's environment, before the next agent. A rejected token
whose retry succeeds is reported as a note, not a skip. An agent that is skipped, cannot start, or exits
non-zero hands over to the next, and the reason (with the last line of its output) is logged
and listed in the sync result, so a fallback is never silent. A timeout stops the repair,
since that agent was working.
Each run is limited to file tools (no Bash, git, or network; Pi also runs without extensions,
skills, MCP or context files), told to keep
both upstream changes and fork additions, and capped at 20 minutes. A path that
still has conflict markers afterwards aborts the update. A build that still fails
after an agent pass gets another one, up to three, because the build reports only
its first error and fixing that one often exposes the next. Repair stops early when
a pass leaves the failure output unchanged. Later passes receive HEAD's marked lines
for the files edited so far, so their dispositions still cite HEAD line numbers;
a later report for the same line replaces an earlier one. A timeout, or a non-zero exit from the last agent in the order,
stops the operation immediately, without another repair pass. Agent spans record the phase, elapsed milliseconds,
and exit code (null when no exit code was obtained), not prompts or subprocess output.

Files that lost `Fork add-on` lines in the merge also get one agent pass
([fork add-ons](./fork-add-ons.md#marker-check-during-upstream-sync)). Preserve fork
behavior, not obsolete upstream scaffolding: every fork line keeps its marker inline,
and markers move with moved code. Never add markers to lines without fork behavior.
The rule is **no unexplained marked-line loss**. The repair agent receives the
original `HEAD:path:line:text` lines for files with deficits and ends
with a fenced JSON `dispositions` list for lines not restored in place. Each entry
names an original path and line, `moved` or `obsolete`, and a reason; moves also name
the current destination. Only the last JSON fence is parsed; missing or malformed
output gives no credit. Repair stdout is bounded to 1,048,576 characters; truncation
fails explicitly rather than silently losing the report. Duplicate or unlisted
originals are rejected. Moves must spend a real destination's surplus over HEAD once
per marker, resolving renamed destinations to their original HEAD paths; a destination
with its own deficit has no surplus. Obsolete lines need a non-empty reason.
Valid dispositions cover only their source file's remaining
deficit and are recorded in the merge commit body, from the button and from Update
alike. The build
repair agent answers in the same format for marked lines its fix removes, such as a fork
import upstream now declares itself; its line numbers are HEAD's, since the build starts
from the merge commit. Accepted entries go into the build-fix commit body, and the check
runs without another marker agent pass. Renames are followed; every marked line in a deleted file needs a validated
move or obsolescence explanation, even when unrelated files gained markers. Unexplained
losses still abort. Counts and agent explanations detect possible loss; they do not
prove behavior is preserved.

At least one listed agent's CLI must be installed and signed in where
the desktop app can find it on `PATH`. The desktop's startup shell probe gives up
after five seconds and is cached, and a launch where it timed out keeps launchd's
`PATH`, which has neither `claude` nor `vp`. So sync and update re-read `PATH` and
`TJN_REPO_SYNC_RUNNER` from the login shell (30-second limit) until one read
succeeds in that app session. Two environment variables in that app's
environment predate the setting and still override a Claude Code line's model and effort:
`T3CODE_MERGE_AGENT_MODEL` and `T3CODE_MERGE_AGENT_EFFORT`. They do not apply to Pi.

## Database recovery copy

An update that migrates the database first saves it as it was, because the previous app may not
run on a migrated database. `prepareDatabaseRecovery` runs inside `install`, after the backends
have stopped and before the replacement helper starts.

- **When.** The artifact build stamps its upstream and fork migration lists into the packaged
  `package.json` as `t3codeDatabaseMigrations`. Install compares them with both ledgers in
  `statev2.sqlite` and copies only when the built app has a newer migration. It makes no copy when
  there is none, when there is no database, or when the local environment is off. A build without
  the stamp, or one that doesn't know the database's newest migration, is refused. A build that
  reuses existing server output isn't stamped, so Update sets `T3CODE_DESKTOP_SKIP_BUILD=false` for
  its build rather than inheriting the variable.
- **Copy.** SQLite's backup API copies from a read-only connection inside one read transaction, so
  the copy includes the write-ahead log and matches the ledgers just checked. Opening and reading
  wait up to two seconds for a lock. The copy and `receipt.json` (database path, versions, commits
  and migration numbers) are written to `source-update-recovery.staging`, synced, and only then
  renamed to `source-update-recovery`.
- **Quit midway.** Only the staging folder is left. It never counts as a copy: no swap had started,
  so the database is still the original. The next install that needs a copy removes it, provided it
  holds only files the app writes there. An ordinary failure removes it at once.
- **Removal.** `ForkDesktopUpdates` calls `settleDatabaseRecovery` each time the primary backend
  reports `Ready`, meaning its server answered and the main window opened. The copy is removed only
  if the receipt names this database and both ledgers have reached the receipt's target migrations.
  The old app reaching `Ready` after a failed swap therefore keeps it. The database file goes
  before the receipt, so a removal that was cut off finishes at the next `Ready`. Install and
  removal share a lock.
- **Unresolved copy.** If the helper fails to start, or the swap fails, the copy stays while the old
  app keeps writing to the database, so it soon goes stale. The next migrating install refuses
  instead of reusing or replacing it, and names the folder to move away. The same goes for a
  partial or foreign folder. Only an empty folder the app owns is cleared. An install that doesn't
  migrate leaves the folder alone and continues. A refusal restarts the backends and keeps the
  finished build, so install can be retried once the folder is moved.

A failed swap puts the previous app back but doesn't reopen it. Nothing rolls back automatically:
once the swap succeeds the previous app is deleted, and a new version that migrates but never
reaches `Ready` leaves the copy for manual recovery. The database is never overwritten.

The running app does all of this, so the update that first brings the feature in is installed by an
older updater and gets no copy.

## Guards and installation

The build records the absolute path of the checkout it was built from, and the
updater is enabled only for a packaged macOS build whose recorded checkout still
exists and is a git work tree. `T3CODE_SOURCE_REPOSITORY_PATH` overrides the recorded
path. Nothing names a particular fork: the checkout needs an `upstream` remote at
`pingdotgg/t3code` and an `origin` that is not upstream. It refuses dirty checkouts,
in-progress merges, and branches other than `main`. The one exception to the clean
check is a version stamp left by a build that was quit midway: when only the release
package manifests differ, each by one line, and no build holds the lock, inspect
restores them and continues. Builds use a directory target with
`--publish never` and are stored outside the checkout until installation. Unsigned
packages are ad-hoc sealed so local bundle validation can run, but stay unnotarized.
The installed bundle is replaced only by a detached helper after the parent process
exits; it keeps the prior app at a `.previous-<pid>` path and restores it if the
replacement move fails. On success it deletes that backup and the build output, so
an update leaves exactly one installed app. At most one build is kept on disk: each
new build and each failed build clears the `source-updates` directory. A build older than HEAD
is not installed: the update check offers a new build instead, and install refuses it.
