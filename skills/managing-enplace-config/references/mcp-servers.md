# MCP server definitions and operations

`[mcp.<name>]` in `enplace.toml` holds a server's definition: `command`, `args`, and `env` (credential names only), or `url` with optional `oauth`, plus `native.<agent>` tables for single-agent keys. Secret values live in each device's credential store, never in `enplace.toml`.

## Adding a server not yet in policy

Pick one of two paths:

1. **Capture from an agent.** Add the server in one agent at user scope (for Claude Code, `claude mcp add --scope user <name> ...`), then run `enplace sync`. Capture writes `[mcp.<name>]` reaching every agent everywhere and moves `env` and client-secret values into this device's credential store. Narrow reach afterward with `only` or `deny`.
   - Capture refuses credentials embedded inside the URL, args, or headers (`capture_secret_inline`, pass them via an env var instead).
   - Capture skips commands with an absolute path outside the home folder, starting with `./` or `../`, or requiring a native `cwd`. Define those with path 2.
2. **Define with `mcp set`.** Everything after a bare `--` is the command and its arguments, so put `--yes`, `--json`, and `--dry-run` before it.
   - Local command: `enplace mcp set <name> [--agent <id>]... [--repo <repo>]... [--env <NAME>]... [--sensitive] -- <command> [args...]`
   - Remote server: `enplace mcp set <name> --url <url> [--oauth] [--client-id <id>] [--callback-port <n>] [--scope <scope>]... [--client-secret <NAME>]`. Any OAuth option writes the `oauth` table, and `--oauth` alone writes `oauth = {}`.
   - On a new server, `--agent` and `--repo` set its reach as `give` does. With neither it reaches every agent and scope, which prints a plan, and a `--sensitive` server needs `--repo`.
   - `--env` and `--client-secret` take credential names only. A value in an argument or the URL is refused with `policy_invalid`. Never put a secret value in the command; ask the user to run `enplace secret set <NAME>`.

## Editing an existing server

Run `enplace mcp set <name>` with only the fields to change: a command after `--`, `--url`, `--env`, `--sensitive` or `--no-sensitive`, or an OAuth option. Other definition fields, the reach, `skills`, and `native.<agent>` tables stay as written. `--env` and `--scope` replace the whole list, and giving a command to a url server (or `--url` to a command server) removes the other form's fields. `--agent` and `--repo` are refused on an existing server; use `give`, `only`, or `deny` to change its reach.

Edit a server's `native.<agent>` tables and `skills` by hand in its `[mcp.<name>]` table in `enplace.toml`, commit and push in the skills repo, then run `enplace sync`.

## Secrets, sign-in, restore, and ignore

| Goal | Command or action |
|---|---|
| Store a missing secret (`credential_missing`) | Ask the user to run `enplace secret set <NAME>` on that device, then `enplace sync`. Never put secret values in a command you run. |
| A stored secret this session cannot read (`credential_unreadable`) | The macOS keychain is locked, as it is over SSH. Do not ask for `secret set`. Ask the user to run `enplace sync` from a desktop session, or to run `security unlock-keychain` first. |
| A secret in both the OS store and `secrets.toml` (`secret_in_two_stores`) | Ask the user to delete that name from `~/.config/enplace/secrets.toml`. Never read or print the file. |
| Fix an OAuth sign-in error | Give the user `enplace login <server> [--agent <id>] [--no-browser]`. |
| Bring back a server removed inside an agent on this device | `enplace restore mcp:<name> [--agent <id>]` |
| Let an agent manage a server itself | `enplace ignore mcp:<name> --agent <id>` **(plan when releasing an entry or removing policy)** |
| Return an ignored server to `enplace` management | `enplace unignore mcp:<name> --agent <id>` |
| Turn a server off for every agent everywhere | `enplace deny mcp:<name>` **(plan)** |

## Enforcement limits

- Claude Code cannot disable a user-scope server in one repo only (`cannot_enforce` under `Needs you`).
- After path 1, every other device reports `credential_missing` until the user runs `enplace secret set <NAME>` there. After path 2, this device needs it too.
