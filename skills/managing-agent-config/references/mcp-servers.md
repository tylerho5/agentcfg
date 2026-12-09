# MCP server definitions and operations

`[mcp.<name>]` in `agentcfg.toml` holds a server's definition: `command`, `args`, and `env` (credential names only), or `url` with optional `oauth`, plus `native.<agent>` tables for single-agent keys. Secret values live in each device's credential store, never in `agentcfg.toml`.

## Adding a server not yet in policy

Pick one of two paths:

1. **Capture from an agent.** Add the server in one agent at user scope (for Claude Code, `claude mcp add --scope user <name> ...`), then run `agentcfg sync`. Capture writes `[mcp.<name>]` reaching every agent everywhere and moves `env` and client-secret values into this device's credential store. Narrow reach afterward with `only` or `deny`.
   - Capture refuses credentials embedded inside the URL, args, or headers (`capture_secret_inline`, pass them via an env var instead).
   - Capture skips commands with an absolute path outside the home folder, starting with `./` or `../`, or requiring a native `cwd`. Define those by hand via path 2.
2. **Define by hand.** Write `[mcp.<name>]` in `agentcfg.toml` with `agents` and `repos` keys (omitting them means everywhere, which a `sensitive = true` server cannot have). Sync does not commit hand edits to `agentcfg.toml`, so commit and push in the skills repo, then run `agentcfg sync`.

## Editing an existing server

To change a server's `command`, `args`, `url`, `env` names, `oauth`, or `native.<agent>`, edit its `[mcp.<name>]` table in `agentcfg.toml`, commit and push in the skills repo, then run `agentcfg sync`.

## Secrets, sign-in, restore, and ignore

| Goal | Command or action |
|---|---|
| Store a missing secret (`credential_missing`) | Ask the user to run `agentcfg secret set <NAME>` on that device, then `agentcfg sync`. Never put secret values in a command you run. |
| Fix an OAuth sign-in error | Give the user `agentcfg login <server> [--agent <id>] [--no-browser]`. |
| Bring back a server removed inside an agent on this device | `agentcfg restore mcp:<name> [--agent <id>]` |
| Let an agent manage a server itself | `agentcfg ignore mcp:<name> --agent <id>` **(plan when releasing an entry or removing policy)** |
| Return an ignored server to `agentcfg` management | `agentcfg unignore mcp:<name> --agent <id>` |
| Turn a server off for every agent everywhere | `agentcfg deny mcp:<name>` **(plan)** |

## Enforcement limits

- Claude Code cannot disable a user-scope server in one repo only (`cannot_enforce` under `Needs you`).
- After path 1, every other device reports `credential_missing` until the user runs `agentcfg secret set <NAME>` there. After path 2, this device needs it too.
