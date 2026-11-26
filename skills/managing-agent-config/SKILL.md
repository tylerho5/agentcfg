---
name: managing-agent-config
description: Use when the user asks to add, remove, limit, or explain a skill or MCP server for any coding agent (Claude, Pi, Codex, Antigravity), or asks you to create a new skill. Changes go through the agentcfg CLI, never by editing agent config files.
---

# Managing agent config

`agentcfg` owns every agent's skills and MCP servers on this device. It keeps one policy file, `agentcfg.toml`, in the user's skills repo and writes each agent's own files from it.

Do not edit `~/.claude.json`, `~/.claude/settings.json`, `.mcp.json`, `~/.codex/config.toml`, `~/.pi/agent/mcp-adapter.json`, `~/.gemini/config/mcp_config.json`, skill folders under `.claude/skills`, `.agents/skills` or `~/.gemini/config/skills`, or `agentcfg.toml` by hand. Do not edit or delete files in the memory repo (`~/agent-memory`) by hand either: settle a conflict copy with `agentcfg memory conflicts resolve` and delete synced memory or instruction files with `agentcfg memory rm`. Do not run `claude mcp add`, `claude mcp remove`, `pi mcp add` or `agy mcp add`; removing a server inside an agent turns it off for that agent on this device until `agentcfg restore` brings it back. Run the matching `agentcfg` command instead, then report its output to the user.

## Commands

| The user says | Run |
|---|---|
| "I don't want Datadog on Claude" | `agentcfg deny mcp:datadog --agent claude` |
| "Give Pi the Datadog server in side-project" | `agentcfg give mcp:datadog --agent pi --repo side-project` |
| "Datadog is for Pi only" | `agentcfg only mcp:datadog --agent pi` |
| "Let Claude have pr again" | `agentcfg give skill:pr --agent claude` |
| "Stop managing the grill-with-docs skill" | `agentcfg revoke skill:grill-with-docs` (removes its entry; an MCP server's or source's entry is its definition) |
| "Turn the superpowers plugin off for Codex in payments-api" | `agentcfg deny plugin:superpowers --agent codex --repo payments-api` |
| "Use agentcfg's executing-plans, not the plugin's" | `agentcfg deny plugin:<plugin> --agent claude` |
| "Make billing-worker and ledger one group" | `agentcfg group add billing --repos github.com/acme/billing-worker,github.com/acme/ledger` |
| "Tidy the policy file" | `agentcfg fmt` |
| "Codex manages node_repl itself, leave it alone" | `agentcfg ignore mcp:node_repl --agent codex` (undo with `unignore`) |
| "Let me toggle things per project" | `agentcfg ui` (terminal UI; tell the user to run it, since it needs a terminal) |
| "Make a skill for release checklists" | `agentcfg new release-checklist` |
| "Keep this skill folder I wrote" | `agentcfg adopt <path-to-folder>` |
| "Get rid of the old-deploy skill" | `agentcfg retire old-deploy` |
| "Why does Codex see grill-with-docs here?" | `agentcfg explain skill:grill-with-docs --agent codex` |
| "Is everything in sync?" | `agentcfg status` |
| "Bring Asana back to Claude" (removed on this device) | `agentcfg restore mcp:asana --agent claude` |
| "Asana says it needs authentication" | `agentcfg login asana` (tell the user to run it, since sign-in opens a browser and may prompt; `--agent <id>` for one agent) |
| "Sync Cursor's .cursorrules or Gemini's GEMINI.md across devices" | `agentcfg memory instructions add <id> [--user-dir <dir> --user-file <file>] [--project-file <file>]` (`list`, `remove <id>`, or `--disabled` to turn off) |
| "Memory sync says there are conflict copies" | `agentcfg memory conflicts list`, then `agentcfg memory conflicts show <path>` for each, then `agentcfg memory conflicts resolve <path> --keep live`, `--keep copy` or `--from <merged-file>` (`--from -` reads stdin) |
| "Delete this memory file" or "stop syncing this project's memory" or "remove this synced instruction file" | `agentcfg memory rm <store>/<key>/<file>` for a file, `agentcfg memory rm <store>/<key>` for a project folder (show the plan, then rerun with `--yes`); the deletion syncs to every device |
| "Turn Superpowers off" | `agentcfg source off superpowers`, show the plan, then rerun with `--yes` |
| "What changed upstream in caveman?" | `agentcfg source diff caveman` |
| "Take the new caveman" | `agentcfg source update caveman` |
| "Always use the latest caveman" | Check that every device runs an agentcfg build with `--follow` (an older build drops the setting when it rewrites the source), then `agentcfg source update caveman --follow`, show the plan, then rerun with `--yes` (undo with `--no-follow`) |
| "Use the Codex plugin for Superpowers" | `agentcfg source mode superpowers --mode codex=native`, show the plan, then rerun with `--yes` |

Items are `skill:<name>`, `mcp:<name>`, `plugin:<name>` or `source:<alias>`. Each managed item has one entry in `agentcfg.toml` that says where it is on, as `agents` crossed with `repos` (or several such rectangles under `on`); outside its entry it is off. An item with no entry is unmanaged: a plugin with no entry stays as the agent has it. `give`, `only` and `deny` edit the item's entry in place and print it before and after; a widening that one rectangle cannot hold adds a rectangle under `on`. Use `plugin:<name>@<marketplace>` only when two marketplaces share a name. Pi per-repo entries can only turn a package off, and Codex and Pi need the project trusted for per-repo entries to apply. Scope an edit with `--agent <id>` and `--repo <group, user, name, path or URL>` (repeat for more); a flag left out means every agent or every scope.

## Creating skills

Create every new skill with `agentcfg new <name>`, then write its `SKILL.md` at the path the command prints. It lands in the library and reaches every agent. Do not create skill folders inside an agent's own skills folder.

## Reading results

Each command prints five lines: Changed, Effect, Unchanged, Needs you, Next. Exit code 0 is done, 1 is done but needs the user, 2 is refused, 3 is a conflict. A plan that needs `--yes` exits 2: show the plan to the user and rerun with `--yes` only after they agree. Relay "Needs you" lines to the user as written.

## Connecting a memory store

Claude Code's memory syncs with no setup, and so do instruction files (`CLAUDE.md`, `AGENTS.md` and their local overrides) through the built-in `user-instructions` and `project-instructions` stores. To register another agent's proprietary instruction files (such as `GEMINI.md` or `.cursorrules`), run `agentcfg memory instructions add <id> [--user-dir <dir> --user-file <file>] [--project-file <file>]` (or `list` / `remove <id>` / `--disabled`), then verify with `agentcfg memory check-store user-instructions` or `project-instructions`. Any other agent's memory is a store spec: a `[stores.<id>]` table in `memory.toml` at the root of the user's memory repo. Edit that file by hand. A spec answers five questions:

- `root`: where the store's folders live, e.g. `"{env:PI_CODING_AGENT_DIR|~/.pi/agent}/memory"`. `~` and `{env:NAME|fallback}` expand.
- `folders`: which paths under the root are one project's memory folder (`*`, or `*/memory`).
- `project`: how a folder's project path is found. `jsonl-field` reads a field from a JSON-lines file (`files`, `field`, `line = "first"` or `"any"`); each line must be one complete JSON object, so pretty-printed JSON does not work. `file` reads a path from a file in the folder. `command` runs `run = [...]` and reads the path from stdout.
- `folder_for`: where a new project's folder goes, as `template` plus a `slug` rule (regex `replace` pairs, `prefix`, `suffix`), or `strategy = "command"`.
- `index` (default `MEMORY.md`) and `exclude` (files that never sync).

Placeholders, besides `~`, `{home}` and `{env:NAME|fallback}`:

- `{root}`: the store's expanded `root`. Works in every `project` field and in `folder_for`.
- `{folder}` and `{name}`: the folder being resolved, as a full path and as its last segment. `project` only.
- `{slug}`: the project path after the `slug` rule. A `folder_for` template only.
- `{project}`: the project's root path. A `folder_for` command's `run` only.

Notes for non-trivial stores:

- `match = "folder"` on a `jsonl-field` project is for stores that keep transcripts per working directory but memory per project root. Each cwd found in the transcripts is mapped to its project root and kept only when `folder_for` of that root gives this folder.
- `memory.toml` is shared by every device, and command strategies run on all of them, including Windows. Prefer `["node", "-e", "..."]` over shell pipelines, `sed` or `grep`.
- `check-store` requires `folder_for(project)` to give back the folder it started from. A store keyed by working directory (one folder per cwd) fails that for a folder made in a project's subdirectory, because `folder_for` maps the project root, not the subdirectory. Such folders show `memory_roundtrip_mismatch`; delete or exclude them, or key the store by project root.
- `enabled = false` turns one store off without removing its spec. A store whose root is missing on a device is skipped there and shows only in `memory status`, so a store can be absent on some devices.
- `[exclude].folders` is a list of globs for memory folders that are never resolved. `[exclude].paths` lists project paths whose memory never syncs; entries you add are in addition to the defaults (scratch and temp folders), not a replacement.

Worked example, a pi memory extension that keeps `<root>/--home-me-app--/` per project:

```toml
[stores.pi]
root       = "{env:PI_CODING_AGENT_DIR|~/.pi/agent}/memory"
folders    = "*"
project    = { strategy = "jsonl-field", files = "{root}/../sessions/{name}/*.jsonl", field = "cwd", line = "first" }
folder_for = { template = "{root}/{slug}", slug = { replace = [["^[/\\\\]", ""], ["[/\\\\:]", "-"]], prefix = "--", suffix = "--" } }
exclude    = [".consolidate-lock", "dreams.jsonl"]
enabled    = true   # add last, once check-store is clean
```

If no strategy fits, set `adapter = "adapters/<id>.mjs"`, a module in the memory repo that exports `projectOf(folder)` and `folderFor(projectRoot)`.

To learn an unknown system, look at three things: where it writes memory files, how a folder name derives from a project path (compare a few folders to their projects), and where its session files record the working directory.

A custom store is off until it has `enabled = true`. Add the spec without it, run `agentcfg memory check-store <id>` (before `memory install`, add `--config <path-to-memory.toml>`), and fix the spec until it exits 0. Unresolved folders and `folder_for` round-trip mismatches show under Needs you. The command writes nothing. Then set `enabled = true`.

A folder that never resolves (a deleted project, a scratch directory) shows in `agentcfg memory status`. Delete it, or add a glob for it to `folders` under `[exclude]` in `memory.toml`.
