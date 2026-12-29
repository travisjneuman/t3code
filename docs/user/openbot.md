# OpenBot archive

_Fork add-on._ Read-only access to historical OpenBot usage statistics and conversations stored in
`openbot.db` (local or over SSH), without running a live OpenBot provider, sidebar section, or
background polling.

- **Usage:** All historical OpenBot turns remain counted in **Usage → All time** and cached
  locally in `openbot-usage-cache-v1.json`, even after OpenBot is disabled or removed from
  **Settings → Providers**.
- **Other Agents & Session Search:** Historical OpenBot conversations are exposed read-only under
  **Other Agents** and included in Command Palette **Session Search** so past conversations remain
  browsable, searchable, and exportable for workflow analysis.
- **Location discovery:** Reads configured OpenBot paths from existing settings, cached locations,
  `T3_OPENBOT_SSH_HOST` / `T3_OPENBOT_CONFIG_DIR`, or a local `openbot.db` when present.
