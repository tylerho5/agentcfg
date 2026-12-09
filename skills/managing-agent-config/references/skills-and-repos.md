# Skills, repo items, plugins, groups, and device setup

## Skill content

| Goal | Command or action |
|---|---|
| Create a new skill | `agentcfg new <name> [--agent <id>] [--repo <repo>]`, then write `SKILL.md` at the printed path |
| Keep a skill folder written elsewhere | `agentcfg adopt <path>` |
| Edit a skill's files | Edit its library folder: `<repo>/<name>/` or `<repo>/installed/<author>/<name>/` |
| Retire a skill permanently | `agentcfg retire <name>` (marks retired and removes managed links) |
| Update a repo's exported skill copy | `agentcfg export-patch <name> [--repo <repo>]` prints a patch to apply in that repo |

Never create or edit a skill through an agent's skills folder (`~/.claude/skills/<name>`, `~/.agents/skills/<name>`, `~/.gemini/config/skills/<name>`); those are links to the library. Library edits commit and push automatically on the next sync once untouched for one minute. A source's skill lives in a pinned cache and a plugin's or repo's skill belongs to that project, so edit those upstream.

## Repo-shipped items

A repo can ship its own skills (`.agents/skills`, `.claude/skills`) or MCP servers (tracked `.mcp.json`, `.codex/config.toml`, `.pi/mcp-adapter.json`).

| Choice for an agent and repo | Command |
|---|---|
| Use the repo's copy (subscribe) | `agentcfg give <item> --repo <r> [--agent <a>] --repo-copy` (unmanaged items already subscribe) |
| Use the user's copy (override) | `agentcfg give <item> --repo <r> [--agent <a>]` |
| Turn off (disable) | `agentcfg deny <item> --repo <r> [--agent <a>]` |

## Plugins

Plugins are Claude plugins, Codex plugins, and Pi packages, named `plugin:<name>` without the marketplace.

- Add `@<marketplace>` only after an `ambiguous_plugin` refusal.
- A plugin installed by a native-mode source is edited through `source:<alias>`, not `plugin:<name>`.
- `skill:<plugin>:<skill>` is read-only; deny the parent plugin instead.
- A plugin's copy of a skill beats an `agentcfg` link; `agentcfg deny plugin:<name> --agent <id>` brings the link back.
- Limits reported under `Needs you`: Pi per-repo entries can only turn a package off, and Codex and Pi apply per-repo entries only in trusted projects (`codex_untrusted`, `pi_untrusted`).

## Repo groups

| Goal | Command |
|---|---|
| Create a named repo set | `agentcfg group add <name> --repos github.com/acme/api,github.com/acme/web` |
| Replace a group's repo list | `agentcfg group edit <name> --repos ...` |
| Delete an unused group | `agentcfg group remove <name>` (once no entry references it) |

## Tracked overlays and device setup

| Goal | Command |
|---|---|
| Remove `agentcfg` edits from tracked files | `agentcfg park [<file>...]` (current worktree or named files), `agentcfg park --all` (every file on this device, before removing `agentcfg`), `agentcfg park --undo` (let overlays return) |
| Set up this device or change triggers | `agentcfg install <skills-repo-url> [--timer] [--watch] [--git-hooks] [--serve]` (`--no-*` removes a trigger) |
| Generate a first policy from current state | `agentcfg import [--force]` |
