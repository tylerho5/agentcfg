---
name: managing-agent-config
description: Use for any request about coding agents' (Claude Code, Codex, Pi, Antigravity) skills, MCP servers, plugins, skill sources, or synced memory and instruction files. That covers turning an item on or off for an agent or repo, defining or changing an MCP server, creating, editing or retiring a skill, adding or updating a source, syncing devices, and explaining what an agent sees. Every change goes through the agentcfg CLI; agent config files are never edited by hand.
---

# Managing agent config

`agentcfg` writes every agent's skills, MCP servers and plugins on this device from one policy file, `agentcfg.toml`, at the root of the user's skills repo, and git carries it between devices. `~/.config/agentcfg/device.toml` names this device's skills repo (`repo`) and memory repo (`memory_repo`).

## Ground rules

- Never edit an agent's own config (`~/.claude.json`, `.claude/settings*.json`, `.mcp.json`, `~/.codex/config.toml`, `.codex/config.toml`, Pi's `mcp-adapter.json` and `settings.json`, `~/.gemini/config/`), anything in an agent's skills folder (`.claude/skills`, `.agents/skills`, `~/.gemini/config/skills`), or a memory or instruction file in the memory repo.
- Never remove, disable or edit a server inside an agent (`claude mcp remove`, a settings toggle). A removal turns the server off for that agent on this device only, and an edit to a server agentcfg wrote comes back as a conflict. The one native step allowed is adding a server the policy does not define yet (see MCP server definitions).
- Edit by hand only: a server's `[mcp.<name>]` definition in `agentcfg.toml`, a skill's files in the library, and `memory.toml` settings no command covers. Where an item is on always changes through a command.
- Use only the commands in this skill. If none fits, say so; never invent a subcommand or flag. `agentcfg <command> --help` lists the real ones.

## Running a command

Every command except `serve`, `ui` and `watch` takes `--dry-run` (show the effects, write nothing), `--json` and `--yes`. Output has five parts: Changed, Effect, Unchanged, Needs you, Next; relay Needs you lines as written. Exit 0 is done, 1 is done but needs the user, 2 is refused or a plan waiting for `--yes`, 3 is a conflict between the policy and an agent's file (show both values and ask which to keep). `agentcfg ui` (opens the browser dashboard, where the user toggles what reaches each agent per project, keeps sources current and checks config and memory sync health) and `agentcfg login <server>` (signs a server in for each agent it is given to; opens a browser and may prompt) need the user's terminal, so give the user the command. `login --no-browser` prints the sign-in URL instead; `--agent <id>` limits it.

A change that touches more than one repo, removes an item from every agent, involves a `sensitive` server, deletes a memory folder, or turns off, re-modes or follows a source prints a plan and writes nothing. The tables mark these **(plan)**. A plan is the last command in your list: run it without `--yes`, show the plan, and end your turn. The `--yes` rerun belongs to a later turn, after the user approves, so never write it in the same list, even as a later step.

## Items and scopes

An item is `skill:<name>`, `mcp:<name>`, `plugin:<name>` or `source:<alias>`. A managed item has one entry in `agentcfg.toml` that says where it is on: agents crossed with scopes, or several such rectangles under `on`. Outside its entry it is off. An item with no entry is unmanaged and stays as the agent has it. Target a command with `--agent <id>` (`claude`, `codex`, `pi`, `antigravity`) and `--repo <repo>`, each repeatable. A flag left out means every agent or every scope. `--repo` takes a folder name (`billing-api`), a checkout path, a remote URL, a glob with one trailing `*` (`github.com/acme/*`), a `[groups]` name, or `user` (user scope only, no repo).

## Where an item is on

| The user wants | Run |
|---|---|
| An item on for some agents or repos | `agentcfg give <item> --agent <id> --repo <repo>` (plan when it spans several repos) |
| On only there, off everywhere else | `agentcfg only <item> ...` |
| Off for some agents or repos, on elsewhere | `agentcfg deny <item> ...` (plan when no `--agent` limits it) |
| Off for every agent everywhere | `agentcfg deny <item>` with no flags (plan) |
| agentcfg to stop managing it, leaving each agent as it is (for `mcp:` and `source:` this deletes the definition) | `agentcfg revoke <item>` |
| A server an agent removed on this device back | `agentcfg restore mcp:<name> [--agent <id>]` |
| An agent to manage one server itself | `agentcfg ignore mcp:browser-tools --agent codex` |
| agentcfg to manage an ignored server again | `agentcfg unignore mcp:browser-tools --agent codex` |
| A named set of repos | `agentcfg group add acme-core --repos github.com/acme/api,github.com/acme/web`; `group edit <name> --repos ...` replaces the list; `group remove <name>` once no entry names it |

A repo can ship its own copy of a skill (`.agents/skills`, `.claude/skills`) or server (tracked `.mcp.json`, `.codex/config.toml`, `.pi/mcp-adapter.json`). Per agent and repo: `give <item> --repo <r> --repo-copy` uses the repo's copy, `give <item> --repo <r>` uses the user's copy, and `deny <item> --repo <r>` turns it off. An item with no entry already uses the repo's copy.

Plugins are Claude and Codex plugins and Pi packages, named without the marketplace. Add `@<marketplace>` only after an `ambiguous_plugin` refusal. A plugin installed by a native-mode source is edited as `source:<alias>`. `skill:<plugin>:<skill>` is read-only; deny the plugin. A plugin's copy of a skill beats agentcfg's link, and `deny plugin:<name> --agent <id>` brings the link back. Limits that show under Needs you: Claude Code cannot turn a user-scope server off in one repo (`cannot_enforce`), Pi per-repo entries can only turn a package off, and Codex and Pi apply per-repo entries only in a trusted project (`codex_untrusted`, `pi_untrusted`).

## MCP server definitions

`[mcp.<name>]` holds the definition: `command`, `args` and `env` (credential names only), or `url` with optional `oauth`, plus `native.<agent>` tables for keys only one agent has. Secret values live in each device's credential store, never in the file. To add a server the policy does not define yet, take one of two paths:

1. Add it in one agent at user scope (for Claude Code, `claude mcp add --scope user <name> ...`), then run `agentcfg sync`. Capture writes `[mcp.<name>]` reaching every agent everywhere and moves `env` and client-secret values into this device's credential store. Narrow it afterward with `only` or `deny`. Capture refuses a credential inside the URL, args or headers (`capture_secret_inline`: pass it through an env variable), and a command that is an absolute path outside the home folder, starts with `./` or `../`, or needs a `cwd`; define those by hand.
2. Write `[mcp.<name>]` in `agentcfg.toml` by hand, with `agents` and `repos` keys to limit it (none means everywhere, which a `sensitive = true` server may not have). Sync does not commit a hand edit, so commit and push `agentcfg.toml` in the skills repo, then run `agentcfg sync`.

A device without a server's secret values names each one as `credential_missing` on sync: every other device after path 1, and this one too after path 2. The user stores each one on that device with `agentcfg secret set <NAME>`, which reads the value from a hidden prompt or stdin, then runs `agentcfg sync`. Ask the user to run it; never put a secret value in a command you run. To change an existing server's command, args, URL, env names or OAuth, edit its `[mcp.<name>]` table the same way as path 2. To take a server away from every agent, run `agentcfg deny mcp:<name>` (plan). For a sign-in error, run `agentcfg login <name>`.

## Skill content

| The user wants | Run or do |
|---|---|
| A new skill | `agentcfg new <name> [--agent <id>] [--repo <repo>]`, then write `SKILL.md` at the path it prints |
| A skill folder written elsewhere kept | `agentcfg adopt <path>` |
| A skill's text changed | Edit its library folder: `<repo>/<name>/` or `<repo>/installed/<author>/<name>/` |
| A skill gone for good | `agentcfg retire <name>` (marks it retired, removes its links) |
| A repo's exported copy brought up to date | `agentcfg export-patch <name> [--repo <repo>]` prints a patch to apply in that repo |

Never create or edit a skill through an agent's skills folder (`~/.claude/skills/<name>`, `~/.agents/skills/<name>`); those are links to the library. A library edit is committed and pushed by the next sync once the folder has been still for a minute. A source's skill lives in a pinned cache and a plugin's or repo's skill belongs to that project, so change those upstream.

## Sources

A source is an upstream git repo of skills, pinned to a commit. `flat` mode links its skill folders; `native` mode installs it as the agent's plugin or package (Claude Code, Codex, Pi), so its hooks work.

| The user wants | Run |
|---|---|
| A new source for every agent | `agentcfg source add <alias> <repo-url> [--ref <branch>] [--path <dir>] [--pick <skill>] [--follow]` |
| What changed upstream since the pin | `agentcfg source diff <alias>` |
| The pin moved | `agentcfg source update <alias>` (to the branch head), `--to <sha>` (rollback, stops following), `--follow` (plan; head on every sync; every device needs an agentcfg build that knows `follow` first), `--no-follow` |
| Where it is on | `agentcfg source on <alias>` / `source off <alias>` (plan) for every agent; `give`, `only` or `deny` on `source:<alias>`; `deny skill:<name>` with no flags leaves one of its skills out |
| A different mode for one agent | `agentcfg source mode <alias> --mode codex=native [--native codex=<plugin-id> --adopt]` (plan) |
| The source dropped | `agentcfg source remove <alias>` |

## Inspect and repair

| The user wants | Run |
|---|---|
| Why an agent has or lacks an item | `agentcfg explain <item> [--agent <id>] [--repo <repo>]` |
| Every item by agent and scope | `agentcfg matrix [--agent <id>]` or `[--repo <repo>]` |
| Config checked against the policy, or recent events | `agentcfg status`; `agentcfg log [--since <date>]` |
| A sync now | `agentcfg sync`, or `agentcfg sync --here` for the current repo only. Run either once in a checkout outside the search roots so later syncs render it |
| git refuses a pull or checkout ("local changes would be overwritten") with a clean status | `agentcfg sync --here` or `agentcfg park`, then rerun git |
| agentcfg's edits out of tracked files | `agentcfg park [<file>...]` (this worktree or the named files), `park --all` (every file on the device, before removing agentcfg), `park --undo` (let them return) |
| The policy file tidied | `agentcfg fmt` |
| This device set up, or a first policy | `agentcfg install <skills-repo-url> [--timer] [--watch] [--git-hooks]` (`--no-timer` etc. remove one); `agentcfg import [--force]` |

## Memory and instruction files

Memory sync copies agents' per-project memory and instruction files (`CLAUDE.md`, `AGENTS.md`, their local and override files, `GEMINI.md`) between devices through the memory repo. Claude Code memory and those files need no setup.

| The user wants | Run |
|---|---|
| This device joined, a sync now, or the state | `agentcfg memory install <memory-repo-url>` (after `agentcfg install`); `agentcfg memory sync`; `agentcfg memory status` |
| A conflict copy settled | `agentcfg memory conflicts list`, then `memory conflicts show <path>`, then `memory conflicts resolve <path> --keep live`, `--keep copy` or `--from <merged-file>` (`-` reads stdin) |
| A synced file deleted on every device | `agentcfg memory rm <store>/<key>/<file>`; a whole project is `memory rm <store>/<key>` (plan); find the key with `memory status` |
| Another agent's instruction files synced (`.cursorrules`, `GEMINI.md`) | `agentcfg memory instructions add <id> [--user-dir <dir> --user-file <file>] [--project-file <file>]` (`--disabled` turns it off); `memory instructions list`, `memory instructions remove <id>`; check with `memory check-store user-instructions` or `project-instructions` |
| A project's memory never synced | Add its path to `[exclude].paths` in `memory.toml` |

### Connecting a memory store

Another agent's memory needs a `[stores.<id>]` spec in `memory.toml` at the memory repo root, written by hand. First learn where the agent writes memory, how a folder name derives from a project path (compare a few), and where its session files record the working directory.

- `root`: where the store's folders live. `folders`: which paths under it are one project's folder (`*`, `*/memory`).
- `project`: how a folder's project path is found. `jsonl-field` reads `field` from `files` (`line = "first"` or `"any"`; one JSON object per line, so pretty-printed JSON fails); add `match = "folder"` when transcripts are kept per working directory but memory per project root. `file` reads a path from a file in the folder. `command` runs `run = [...]` and reads stdout. Every device runs commands, Windows included, so write `["node", "-e", "..."]`, never shell pipelines.
- `folder_for`: where a new project's folder goes, as `template` plus a `slug` rule (regex `replace` pairs, `prefix`, `suffix`), or `strategy = "command"`.
- `index` (default `MEMORY.md`), `exclude` (files that never sync), `enabled`. If nothing fits, `adapter = "adapters/<id>.mjs"` exporting `projectOf(folder)` and `folderFor(projectRoot)`.
- Placeholders: `~`, `{home}`, `{env:NAME|fallback}` anywhere; `{root}` in `project` and `folder_for`; `{folder}` (full path) and `{name}` (last segment) in `project`; `{slug}` in a `folder_for` template; `{project}` in a `folder_for` command.

```toml
[stores.pi]
root       = "{env:PI_CODING_AGENT_DIR|~/.pi/agent}/memory"
folders    = "*"
project    = { strategy = "jsonl-field", files = "{root}/../sessions/{name}/*.jsonl", field = "cwd", line = "first" }
folder_for = { template = "{root}/{slug}", slug = { replace = [["^[/\\\\]", ""], ["[/\\\\:]", "-"]], prefix = "--", suffix = "--" } }
exclude    = [".consolidate-lock", "dreams.jsonl"]
```

Add the spec without `enabled`, run `agentcfg memory check-store <id>` (with `--config <path-to-memory.toml>` before `memory install`) and fix the spec until it exits 0, then add `enabled = true`. `memory_roundtrip_mismatch` means `folder_for` of the found project does not give back the folder, which happens to a store keyed by working directory for a folder made in a subdirectory: delete or exclude those folders, or key the store by project root. A folder that never resolves shows in `memory status`; delete it or add a glob for it to `[exclude].folders`.
