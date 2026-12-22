# Antigravity skill counts (fork add-on)

T3 keeps a best-effort count of the skills Antigravity opens, for the owner's local usage tuning.
Treat the numbers as a rough signal, not an exact record. The counter is
[`forkAntigravitySkillUsage.ts`](../../apps/server/src/provider/Drivers/forkAntigravitySkillUsage.ts),
hooked into [`AntigravityAdapter.ts`](../../apps/server/src/orchestration-v2/Adapters/AntigravityAdapter.ts)
and marked `Fork add-on(antigravity-skill-usage)`.

- **It reads ACP updates because the native hook can't run here.** T3 gives each Antigravity
  instance a private `GEMINI_HOME` and leaves the user's `hooks.json` out of it on purpose. The
  owner's native `skill_usage.py` hook is therefore meant to cover sessions outside T3, and this
  counter sessions inside it. Linking user hooks into the profile would count reads twice: remove
  this counter first.
- **Match the read's kind and path, not the tool name.** Antigravity has more than one name for a
  file read, such as `view_file` and `read_file`, and their path arguments differ too.
- **Reopening a session should leave the counts alone.** The counter skips tagged history and
  ignores reads for the session being loaded until its load call ends. Late untagged history after
  a timeout can still inflate the count.
- **It listens after read repair and before subagent updates are dropped.** A successful read
  served by T3 can count even when the agent sends no completion. Repair turns a read T3
  served but agy reported as failed back into a completed one. Subagent reads count, although
  their updates never reach the parent thread. Repeated completed updates for a call are ignored
  while the call is still tracked; tracking is bounded, so a very busy session can miss or repeat
  a count.
- **Both counters share one format.** They append to
  `~/.local/state/toolkit-usage/antigravity/YYYY-MM-DD.txt` (UTC) under the home of the user
  running the server, so keep the size cap, retention and name rules the same in both. This counter
  writes a skill name per line and nothing else: no paths, arguments or file contents.
- **The size cap is approximate.** Each writer checks the size and then appends, without a lock, so
  sessions and the native hook writing at once can pass it slightly. A lock would cost more than
  the overrun.
- **It appends only to a regular file.** A day file that is a link, pipe, device or folder is
  skipped. Windows has no no-follow open, so there a link swapped in between the check and the open
  is not caught. Files and folders this counter creates are private to the user on macOS and Linux;
  Windows uses the parent folder's permissions, and existing modes are left alone.
- **Counting must not hold up a session.** Writes run in the background and a failed one is dropped
  without a retry or a log line, so a missing count is not evidence that a skill went unused.
