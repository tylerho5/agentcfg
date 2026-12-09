# agentcfg

`agentcfg` manages skills, MCP servers, plugins, memory, and instruction files across coding agents (Claude Code, Codex, Pi, the Antigravity CLI `agy`, and any agent that reads `.agents/skills` and `.mcp.json`) on macOS, Linux, and Windows.

It splits state across two stores you own:

- **Config (skills, MCP servers, plugins, upstream sources).** Your own skills git repo holds your skill folders and one policy file, `agentcfg.toml`, at its root. Rendered skill links, MCP entries, and plugin settings derive from that repo, local agent additions are captured back into it, and git carries it between devices.
- **Memory and instruction files (optional).** A separate memory store carries per-project agent memory and untracked `CLAUDE.md`, `AGENTS.md`, and `GEMINI.md` files across devices. Devices meet either at a shared git remote or at an always-on hub device hosting the central bare repo over SSH, with an optional git mirror for backup and fallback.

## How it works

Config sync renders each agent from your skills repo and captures local agent changes back into it:

```mermaid
flowchart LR
  subgraph Repo["Your skills git repo"]
    Policy["agentcfg.toml"]
    Library["Skill folders"]
  end

  Sources["Upstream skill repos"] --> Sync
  Repo <--> Sync["agentcfg sync"]
  Sync <--> Other["Other devices via git"]

  Sync --> Claude["Claude Code (~/.claude)"]
  Sync --> Codex["Codex (~/.codex)"]
  Sync --> Pi["Pi (~/.pi/agent)"]
  Sync --> Agy["Antigravity (~/.gemini/config)"]
  Sync --> UI["Web dashboard (agentcfg ui)"]
```

- **Declarative reach.** Each managed item in `agentcfg.toml` has one entry that says which agents and scopes (`user` or repos) receive it. Outside its entry it is off; an item with no entry is left alone.
- **Two-way capture.** New skill folders and native MCP additions made inside an agent are captured back into your skills repo and pushed to your other devices.
- **Hub or remote sync.** Config travels through your skills git remote, with an optional hub device serving the web dashboard. Memory and instruction sync can meet at a git remote or at an always-on hub device, where the hub holds the central copy and any git remote acts as a backup or fallback.
- **Safe boundaries.** `agentcfg` never touches permissions, model choices, auth tokens, or raw secret values. Broad or destructive changes print a plan and wait for `--yes`.

## Quick start

Node 20 or later is required. Install the CLI and point it at the git repo that holds (or will hold) your skills and `agentcfg.toml`:

```sh
npm i -g agentcfg
agentcfg install <repo-url>
```

If this machine already has skills and MCP servers configured, generate a first `agentcfg.toml` from them:

```sh
agentcfg import
```

`install` runs no background services unless you opt in with flags:

| Flag | Adds |
|---|---|
| `--timer` | A background sync every 20 minutes |
| `--watch` | A file and remote watcher that syncs after edits and pushes |
| `--git-hooks` | `post-checkout` and `post-merge` hooks in checkouts under `search_roots` |
| `--serve` | The web dashboard server, started at login |

Pass `--no-timer`, `--no-watch`, `--no-git-hooks`, or `--no-serve` to remove a trigger. See [Getting started](docs/getting-started.md) for agent home pinning (`[homes]`) and building from a local checkout.

## Policy at a glance

Each entry crosses `agents` with `repos` (or lists multiple rectangles under `on`). Omitting a dimension means all agents or all scopes, including `"user"`:

```toml
[groups]
acme = ["github.com/acme/*"]

[skills]
pr              = {}
grill-with-docs = { agents = ["claude", "pi"] }
webapp-testing  = { agents = { except = ["claude"] }, repos = { except = ["github.com/acme/api"] } }

[mcp.context7]
command = "npx"
args    = ["-y", "@upstash/context7-mcp"]
env     = ["CONTEXT7_API_KEY"]
agents  = ["pi"]
repos   = ["github.com/acme/web"]
```

That policy resolves to this matrix:

| Item | Scope | Claude | Codex | Pi | Antigravity |
|---|---|---|---|---|---|
| `skill:pr` | `user`, `acme/web`, `acme/api` | on | on | on | on |
| `skill:grill-with-docs` | `user`, `acme/web`, `acme/api` | on | off | on | off |
| `skill:webapp-testing` | `user`, `acme/web` | off | on | on | on |
| `skill:webapp-testing` | `acme/api` | off | off | off | off |
| `mcp:context7` | `acme/web` | off | off | on | off |

See [Policy reference](docs/policy.md) for globs, multi-rectangle `on` rules, retired skills, and parser validation rules.

## Everyday commands

Policy edits target items (`skill:<name>`, `mcp:<name>`, `plugin:<name>`, `source:<alias>`) with repeatable `--agent` and `--repo` flags:

| Command | What it does |
|---|---|
| `give <item>` | Widen an item's entry to the targeted agents and scopes (`--repo-copy` uses a repo's own copy) |
| `only <item>` | Narrow an item's entry to only the targeted agents and scopes |
| `deny <item>` | Remove the targeted agents and scopes from an item's entry |
| `revoke <item>` | Drop an item's entry so `agentcfg` stops managing it |
| `explain <item>` | Show why an item resolves the way it does |
| `matrix` | Print every item by agent and scope (`--agent` or `--repo`) |
| `status` | Check rendered agent configs against the policy |
| `sync [--here]` | Pull, adopt, capture, render, and push |
| `new <skill>` | Create a new skill folder in the library |
| `source add <alias> <repo>` | Pin an upstream skill repo as a managed source |
| `ui` | Open the browser dashboard for reach toggles, sources, and sync health |
| `park` | Temporarily remove `agentcfg` edits from git-tracked project files |

Every command except `serve`, `ui`, and `watch` accepts `--dry-run`, `--json`, and `--yes`, and reports its result in five fixed sections:

```text
Changed: Gave skill:datadog-search to Pi in side-project.
  before: (no entry)
  after:  datadog-search = { agents = ["pi"], repos = ["side-project"] }
Effect: skill:datadog-search | Pi x repo:github.com/friend/side-project | config | absent -> enabled.
Unchanged: Claude and Codex. Neither is a target of this edit.
Needs you: Nothing.
Next: Nothing.
```

See [CLI reference](docs/cli.md) for every command, flag, exit code, and `--json` field.

## Capabilities

- **MCP servers and secrets.** Define local commands or remote OAuth servers once, render each agent's spelling, store secret values in your OS credential store with `agentcfg secret set`, and keep agent-managed servers on an ignore list. See [MCP servers](docs/mcp-servers.md).
- **Upstream sources and plugins.** Pin external skill repos in `flat` (linked skills) or `native` (agent plugin or package) mode, inspect upstream diffs, follow branches automatically, and manage Claude, Codex, and Pi plugins per repo. See [Sources and plugins](docs/sources-and-plugins.md).
- **Repo-shipped items and tracked overlays.** Choose per repo whether an agent uses the repo's copy, your copy, or neither. Edits to tracked project files use `git update-index --skip-worktree` and can be removed at any time with `agentcfg park`. See [Repo items and tracked overlays](docs/repo-items-and-overlays.md).
- **Web dashboard.** Toggle reach per project, inspect and update upstream sources, and monitor hub and device sync health from one browser view served from a hub device over a trusted network. See [The dashboard](docs/dashboard.md).
- **Memory and instruction file sync.** Sync per-project agent memory and untracked `CLAUDE.md`, `AGENTS.md`, and `GEMINI.md` files across devices, meeting either at a shared git remote or at a central hub device over SSH with optional mirror fallback. See [Memory and instruction sync](docs/memory-sync.md).
- **Bundled agent skill.** Installing `agentcfg` adds the `managing-agent-config` skill (`skills/managing-agent-config/`) to your library so your coding agents know how to manage their own config through the CLI.

## Documentation

| Guide | Covers |
|---|---|
| [Getting started](docs/getting-started.md) | Install, background triggers, `import`, pinned agent homes, building from source |
| [Policy reference](docs/policy.md) | `agentcfg.toml` format, reach expressions, groups, validation, `devices/` inventory |
| [CLI reference](docs/cli.md) | Full command table, flags, plan rules, output format, exit codes, JSON schema |
| [MCP servers](docs/mcp-servers.md) | Commands, OAuth, `native.<agent>`, capture rules, local removal, `ignore`, secrets |
| [Sources and plugins](docs/sources-and-plugins.md) | Upstream skill repos, `flat` vs `native`, `--follow` replay, plugins, marketplaces |
| [Repo items and tracked overlays](docs/repo-items-and-overlays.md) | Subscribe, override, disable, `repo_copy`, `skip-worktree` overlays, `park` |
| [The dashboard](docs/dashboard.md) | Health, Reach, and Sources views, plan verification, hub serving, device tokens |
| [Sync and triggers](docs/sync-and-triggers.md) | Sync pipeline, timers, watcher, git hooks, locking, checkout discovery, settle times |
| [Memory and instruction sync](docs/memory-sync.md) | Memory topologies, mirror fallback, conflict resolution, custom stores, instruction files |
| [Safety and platforms](docs/safety-and-platforms.md) | What `agentcfg` never touches, credential stores, macOS, Linux, and Windows behavior |

## License

MIT
