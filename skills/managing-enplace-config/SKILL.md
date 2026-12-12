---
name: managing-enplace-config
description: Use for any request about coding agents' (Claude Code, Codex, Pi, Antigravity) skills, MCP servers, plugins, skill sources, or synced memory and instruction files. That covers turning an item on or off for an agent or repo, defining or changing an MCP server, creating, editing or retiring a skill, adding or updating a source, syncing devices, and explaining what an agent sees. Every change goes through the enplace CLI; agent config files are never edited by hand.
---

# Managing enplace config

`enplace` renders every agent's skills, MCP servers, and plugins on this device from `enplace.toml` at the root of the user's skills repo, and git syncs it across devices. `~/.config/enplace/device.toml` names this device's skills repo (`repo`) and memory repo (`memory_repo`).

## Ground rules

- Never edit an agent's own config (`~/.claude.json`, `.claude/settings*.json`, `.mcp.json`, `~/.codex/config.toml`, `.codex/config.toml`, Pi's `mcp-adapter.json` and `settings.json`, `~/.gemini/config/`), an agent's skills folder (`.claude/skills`, `.agents/skills`, `~/.gemini/config/skills`), or files inside the memory repo clone.
- Never remove, disable, or edit a server inside an agent (`claude mcp remove`, settings toggles). Local removal disables the server on this device only, and editing a managed server causes a conflict. The sole allowed native step is adding a server not yet in policy (see [references/mcp-servers.md](references/mcp-servers.md)).
- Define or change a server with `enplace mcp set`. Edit by hand only `native.<agent>` and `skills` keys in an `[mcp.<name>]` table, skill files in the library, and `memory.toml` settings no CLI command covers. Always change where an item is on through CLI commands.
- Use only commands documented in this skill or `enplace <command> --help`. Never invent subcommands or flags.
- `enplace.toml` refuses keys it does not know: every command reports `policy_invalid` with the allowed keys, plus a `did you mean` suggestion when one is close. Fix the key it names in the skills repo. A top-level `min_version = "X.Y.Z"` makes an older `enplace` refuse the whole policy; when that error appears, tell the user to update `enplace` on this device instead of editing the policy.

## Command contract

- **Flags.** Every command except `serve`, `ui`, and `watch` accepts `--dry-run` (preview only), `--json`, and `--yes`.
- **Output.** Commands print five sections in order (`Changed`, `Effect`, `Unchanged`, `Needs you`, `Next`). Relay `Needs you` lines verbatim.
- **Exit codes.** `0` done, `1` done with `Needs you`, `2` refused or plan waiting for `--yes`, `3` conflict between `enplace.toml` and an agent file (show both values and ask which to keep).
- **Plan approval.** Changes marked **(plan)** print a plan and write nothing: changes spanning multiple repos, removing an item from every agent, touching a `sensitive` server, releasing an ignored server, overwriting a stored secret, deleting a memory folder, turning off, re-moding, or following a source, or uninstalling `enplace` from the device. Run a plan command as your last step without `--yes`, show the plan, and end your turn. Run `--yes` only in a later turn after the user approves; never queue `--yes` in the same list.
- **Terminal-only commands.** Give `enplace ui`, `enplace login <server>` (`--agent <id>`, `--no-browser`), and `enplace secret set <NAME>` to the user to run in their terminal. Never put secret values in a command you run.

## Items and scopes

Items use a prefix: `skill:<name>`, `mcp:<name>`, `hook:<name>`, `plugin:<name>`, or `source:<alias>`. A managed item has one entry (`agents` crossed with `repos`, or rectangles under `on`) and is off outside it. An unmanaged item stays as the agent has it.

A hook is a script in `hooks/<name>/` in the skills repo that runs after a tool call for every agent its `[hook.<name>]` entry reaches. No command defines one: add the table by hand, then use `give`, `deny`, `only`, and `revoke`. A hook reaches user scope only, so `--repo` is refused (`hook_repo_scope`). Codex treats a hook as untrusted until it is trusted in `/hooks`; `enplace` records that trust itself and reports `codex_hook_untrusted` only when it cannot.

Target commands with repeatable `--agent <id>` (`claude`, `codex`, `pi`, `antigravity`) and `--repo <repo>` flags. Omitting a flag targets every agent or every scope. `--repo` accepts a folder name (`billing-api`), a checkout path, a remote URL, a trailing-`*` glob (`github.com/acme/*`), a `[groups]` name, or `user` (user scope only).

## Everyday commands

| Goal | Command |
|---|---|
| Turn an item on for agents or repos | `enplace give <item> [--agent <id>] [--repo <repo>]` **(plan when spanning multiple repos)** |
| Keep an item on only there, off elsewhere | `enplace only <item> [--agent <id>] [--repo <repo>]` |
| Turn an item off for agents or repos, on elsewhere | `enplace deny <item> [--agent <id>] [--repo <repo>]` **(plan when no `--agent` limits it)** |
| Turn an item off for every agent everywhere | `enplace deny <item>` **(plan)** |
| Define or change an MCP server | `enplace mcp set <name> [--agent <id>] [--repo <repo>] -- <command> [args...]` or `enplace mcp set <name> --url <url>` **(plan when a new server reaches more than one repo or every scope, or is sensitive)** |
| Stop managing an item (deletes definition for `mcp:`, `hook:`, and `source:`) | `enplace revoke <item>` |
| Explain why an agent has or lacks an item | `enplace explain <item> [--agent <id>] [--repo <repo>]` |
| Show every item by agent and scope | `enplace matrix [--agent <id>]` or `enplace matrix [--repo <repo>]` |
| Check rendered config or recent events | `enplace status`; `enplace log [--since <date>]` |
| Sync now (or current repo only, and register checkouts outside `search_roots`) | `enplace sync`; `enplace sync --here` |
| Fix git pull or checkout blocked by `"local changes would be overwritten"` | `enplace sync --here` or `enplace park`, then rerun git |
| Format `enplace.toml` | `enplace fmt` |

## Topic references

Read the matching reference before acting on any of these tasks:

| Task | Read |
|---|---|
| Add, edit, sign in to, restore, or ignore an MCP server, or set a secret | [references/mcp-servers.md](references/mcp-servers.md) |
| Create, adopt, retire, or patch a skill; repo-shipped items (`--repo-copy`); plugins; repo groups; `park`; `install`, `import`, or `uninstall` | [references/skills-and-repos.md](references/skills-and-repos.md) |
| Add, diff, update, follow, toggle, re-mode, or remove an upstream skill source | [references/sources.md](references/sources.md) |
| Sync memory or instruction files, settle conflict copies, delete synced memory, or exclude paths | [references/memory-and-instructions.md](references/memory-and-instructions.md) |
| Connect another agent's memory store with a `[stores.<id>]` spec in `memory.toml` | [references/memory-stores.md](references/memory-stores.md) |
