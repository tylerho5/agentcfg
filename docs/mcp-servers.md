# MCP servers

Each MCP server is defined in its own `[mcp.<name>]` table in `agentcfg.toml`. A server is either a local command (`command`, `args`, `env`) or a remote HTTP endpoint (`url`, optional `oauth`).

## Defining a server

Local command server:

```toml
[mcp.context7]
command = "npx"
args    = ["-y", "@upstash/context7-mcp"]
env     = ["CONTEXT7_API_KEY"]
agents  = ["pi"]
repos   = ["github.com/friend/side-project"]
```

Remote server with OAuth:

```toml
[mcp.slack]
url   = "https://mcp.slack.com/mcp"
oauth = { client_id = "1601185624273.8899143856786", callback_port = 3118, scopes = ["search:read"], client_secret = "SLACK_CLIENT_SECRET" }

[mcp.notion]
url   = "https://mcp.notion.com/mcp"
oauth = {}   # uses OAuth with no pre-registered client
```

Every field in `oauth` is optional. Both `env` entries and `oauth.client_secret` hold credential names, never literal values.

## OAuth rendering per agent

Access tokens stay in each agent's own store. `agentcfg` renders each agent's OAuth format from the single `oauth` table:

| Agent | Native entry |
|---|---|
| Claude Code | `"oauth": { "clientId", "callbackPort", "scopes": "a b" }`. The client secret passes through `claude mcp add-json --client-secret` and never appears in `~/.claude.json`. `oauth = {}` writes no `oauth` key. |
| Pi | `"auth": "oauth"` and `"oauth": { "clientId", "clientSecret", "redirectUri": "http://localhost:<port>/callback", "scope": "a b" }`. |
| Antigravity | `"oauth": { "clientId", "clientSecret" }`. Antigravity has no setting for callback port or scopes. |
| Codex | `scopes = [...]` and `oauth = { client_id, client_secret, callback_port, callback_url = "http://localhost:<port>/callback" }` on the server table. |

Antigravity, Codex, and Pi read client secrets only from their own config files (and Codex re-reads the secret on every token refresh), so `agentcfg` writes the value into those files and sets mode `0600` on macOS and Linux.

### Codex OAuth callbacks and `agentcfg login`

Codex ignores per-server `callback_url` and sends `127.0.0.1` as the redirect host, which fails against OAuth providers registered for `localhost`. Run `agentcfg login <server>` to sign a server in for every agent that has it; `agentcfg` passes Codex the `localhost` callback during login. Codex appends a fixed path after `/callback`, so providers that require an exact redirect match (such as Asana) must register that full URL as well.

Pass `--agent <id>` to limit `login` to one agent, or `--no-browser` to print the sign-in URL instead of launching a browser.

Logins survive `agentcfg` rewrites because each agent keys stored credentials by server name and URL. Only renaming a server or changing its URL signs an agent out.

## Agent-specific settings (`native.<agent>`)

Keys supported by only one agent live in `[mcp.<name>.native.<agent>]` and are merged only into that agent's entry:

```toml
[mcp.notion.native.pi]
directTools  = "search"
includeTools = ["notion-search", "notion-fetch"]
excludeTools = ["notion-query-data-sources"]
```

When capture reads an unfamiliar native key, it places that key in `native.<agent>`. A `native.<agent>` table cannot set `command`, `args`, `url`, `env`, `oauth`, `type`, `auth`, or `scopes`. Keys carrying credentials (such as an `Authorization` header, token, or client secret) are rejected there just like everywhere else in `agentcfg.toml`.

## Capture and removal rules

When you add an MCP server inside one agent and run `agentcfg sync`, capture adds `[mcp.<name>]` to `agentcfg.toml` and moves literal secrets into this device's credential store.

- Capture skips servers whose command is an absolute path outside your home folder, starts with `./` or `../`, or requires a native `cwd`. Those depend on one machine or agent and must be defined by hand.
- A server switched off inside an agent (`enabled = false` in Codex, `"disabled": true` in Pi) is captured with reach limited to that agent only.
- An unowned server entry in an untracked user or project config of a discovered checkout is removed when the policy turns that server off for every agent reading that file. A Codex table outside the `agentcfg` region is removed with its subtables, as is an adopted table that no entry gives any more.
- `agentcfg` never removes an off stub (`"disabled": true` or Codex `enabled = false`), a tracked file, an entry it cannot parse as a definition, or an entry holding a literal credential. The last two are reported under `Needs you`.
- Nothing is removed during a sync whose capture step did not run.

## Local removals and `restore`

Removing a server inside an agent keeps it off on that device and for that agent only. `agentcfg` reports `removed_locally` once under `Needs you` and changes neither `agentcfg.toml` nor any other device.

- Run `agentcfg restore <server> [--agent <id>]` (or add the server back in the agent) to restore it.
- A later policy edit that turns the server off for that agent clears the local removal record.
- To turn a server off across every device, run `agentcfg deny mcp:<name>`.

## Per-repo limits

Claude Code has no per-repo switch for a user-scope server. When a policy entry excludes a server in a specific repo, `agentcfg` keeps Claude's user entry (so undiscovered repos retain access) and reports `cannot_enforce` for that repo. Codex and Pi turn the server off in that repo.

For a server defined in a repo's own `.mcp.json`, Claude disables it through `disabledMcpjsonServers` in `.claude/settings.local.json`. For a tracked Codex or Pi project config, `agentcfg` disables (`enabled = false` or `"disabled": true`) or replaces the server in place under `skip-worktree`, then restores the repo's version when the policy no longer requires the override. See [Repo items and tracked overlays](repo-items-and-overlays.md).

## Ignoring servers an agent manages itself

Servers that a coding agent writes and maintains in its own config (such as Codex's `node_repl` or `computer-use`) belong on that agent's ignore list:

```sh
agentcfg ignore mcp:node_repl --agent codex
agentcfg unignore mcp:node_repl --agent codex
```

This writes to `[agents.<id>.mcp]` in `agentcfg.toml`:

```toml
[agents.codex.mcp]
ignore = ["node_repl", "computer-use"]
```

Capture skips ignored servers for that agent, and render neither writes nor removes them there. If an earlier capture already pulled the server into `agentcfg.toml`, each device releases ownership of that agent's entry on its next sync and leaves the entry intact (moving a Codex copy outside the `agentcfg` region). If no other agent sees the server in any repo, `ignore` also deletes `[mcp.<name>]`. Because releasing an entry or removing policy alters ownership, `ignore` prints a plan and requires `--yes`.

## Secrets and `secret set`

`agentcfg.toml` stores credential names only, never values. Because policy syncs through git and credential stores stay local, each device running a server needs its credentials stored once:

```sh
printf '%s' "$TOKEN" | agentcfg secret set WEATHER_TOKEN
```

On an interactive terminal, `agentcfg secret set <name>` prompts with echo disabled. Secret values never appear on a command line. `agentcfg` reads from stdin and writes over stdin to the macOS keychain, Linux Secret Service, or Windows Credential Manager. When no OS store is available, it writes `~/.config/agentcfg/secrets.toml` with mode `0600` and reports that it did so.

- `secret set` accepts only names listed under `env` or `oauth.client_secret` in some `[mcp.<name>]` table.
- A literal secret discovered during capture is moved into the credential store automatically. Captured client secrets are named `<SERVER>_CLIENT_SECRET` unless the policy already specifies a name.
- Overwriting a different stored value prints a plan and requires `--yes`. Output never prints secret values.
- Run `agentcfg sync` after storing a secret so every agent that uses it receives the updated config.
