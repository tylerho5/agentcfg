# Safety and platforms

`enplace` restricts its writes to the specific config sections it owns and never commits secret values to git.

## What `enplace` never touches

- **Agent runtime preferences.** Permissions, model choices, auth tokens, and Pi approvals are never modified.
- **Unrelated settings.** Agent configuration outside skills, MCP servers, plugins, managed hooks, and registered memory or instruction files is untouched.
- **Git-tracked files outside the policy repo, with one controlled exception.** Per-repo settings go into git-excluded local files whenever an agent provides one. When an agent only reads a tracked file (Pi's `.pi/settings.json`, Codex's `.codex/config.toml`, or a tracked Pi or Codex project MCP file), `enplace` edits it in place under `git update-index --skip-worktree`, only when the file is clean, the worktree does not use sparse checkout, the agent trusts the folder, and (for skill overrides) the repo's copy differs from yours. See [Repo items and tracked overlays](repo-items-and-overlays.md).
- **Unowned native config entries, with one exception.** `enplace` records hashes of the keys and blocks it owns and leaves everything else intact. The one exception is an unowned MCP server entry that `enplace.toml` turns off for every agent reading that untracked file.
- **Unmanaged plugins and packages.** Plugin entries are left alone unless named in `[plugins]` or `[sources.<alias>]`, created for a native source, or explicitly adopted (`adopt = true`).

## Credential storage

`enplace.toml` stores environment variable names under `env` and credential names under `oauth.client_secret`, never secret values.

- Literal secrets found during capture are moved into the device's credential store and replaced by their names.
- `enplace secret set <name>` reads values from stdin or a hidden terminal prompt and passes them over stdin to the OS store (Keychain on macOS, Secret Service on Linux, Credential Manager on Windows). When no OS store is available, it writes `~/.config/enplace/secrets.toml` with mode `0600`.
- Device-specific settings live in `~/.config/enplace/device.toml` and are never synced.

## Platform behavior

`enplace` runs on macOS, Linux, and Windows with Node 20 or later.

- **Skill links.** On macOS and Linux, skill folders are linked with symlinks. On Windows, `enplace` attempts a directory symlink using the unprivileged-create flag, falls back to a directory junction, and keeps the previous state if both fail.
- **Background timer.** Uses launchd on macOS, a systemd user timer on Linux, and Task Scheduler on Windows.
- **Windows watcher.** Runs as a Task Scheduler task that relaunches itself. Running `enplace install <repo-url> --no-watch` ends the task, removes it, and stops the running Node process.
- **File permissions for client secrets.** On macOS and Linux, agent config files that store an OAuth client secret (Antigravity, Codex, Pi) are set readable by the owner only (`0600`).
