# Policy reference

`enplace.toml` sits at the root of your skills git repo. Skill folders live in the same repo.

## Example policy

```toml
[groups]
acme = ["github.com/acme/*"]

[skills]
pr                     = {}
grill-with-docs        = { agents = ["claude", "pi"] }
webapp-testing         = { agents = { except = ["claude"] }, repos = { except = ["github.com/me/api"] } }
requesting-code-review = { on = [
  { agents = ["claude"], repos = ["acme"] },
  { agents = ["codex", "pi"], repos = ["user"] },
] }
old-notes              = { lifecycle = "retired", since = "2026-11-12" }

[mcp.context7]
command = "npx"
args    = ["-y", "@upstash/context7-mcp"]
env     = ["CONTEXT7_API_KEY"]
agents  = ["pi"]
repos   = ["github.com/friend/side-project"]

[plugins]
superpowers = { agents = ["claude"] }
```

## Managed vs unmanaged items

Every item `enplace` manages has one entry in `[skills]`, `[mcp.<name>]`, `[hook.<name>]`, `[sources.<alias>]`, or `[plugins]`.

- An item with an entry is **managed**. It is on where its entry reaches and off everywhere else.
- An item with no entry is **unmanaged**. `enplace` leaves it as the agent has it.

CLI commands address items with a type prefix: `skill:<name>`, `mcp:<name>`, `hook:<name>`, `plugin:<name>`, or `source:<alias>`.

## Reach model

An entry's reach is its `agents` crossed with its `repos` (scopes). Each dimension accepts one of four forms:

| Form | Meaning |
|---|---|
| omitted, or `"all"` | Every agent, or every scope |
| `["codex", "pi"]` | Only the listed agents or scopes |
| `{ except = ["claude"] }` | Every agent or scope except those listed |
| `{ in = ["github.com/acme/*"], except = ["github.com/acme/legacy"] }` | A glob or group minus listed exceptions |

### Scopes and repo identities

A scope is either a repo identity or the literal token `"user"` for user scope.

- `"all"` and `{ except = [...] }` include `"user"`.
- `repos = ["user"]` targets user scope only.
- `repos = { except = ["user"] }` targets every repo and excludes user scope.
- A repo identity comes from its `origin` remote (for example `github.com/owner/name`).
- A glob may place a single `*` at the end (`github.com/acme/*`) or be the bare `*`. The parser rejects any other `*` placement.
- A bare name (without a host and owner) is valid only when it matches a key in `[groups]`.

### Multi-rectangle reach with `on`

When an item's reach cannot be expressed as one `agents` by `repos` rectangle, list multiple rectangles under `on`. The item is on wherever any rectangle reaches:

```toml
requesting-code-review = { on = [
  { agents = ["claude"], repos = ["acme"] },
  { agents = ["codex", "pi"], repos = ["user"] },
] }
```

### Adding a new agent

When a new agent is added to `enplace`, it is automatically included in every `"all"` and `except` entry and excluded from every explicit list entry.

## Retired skills

`enplace retire <skill>` marks a skill entry with `lifecycle = "retired"` and a `since` date, and removes its managed links. A retired skill cannot carry reach keys (`agents`, `repos`, `on`, or `repo_copy`).

## Parser validation rules

The parser rejects `enplace.toml` if it contains any of these:

- A `min_version` newer than the running `enplace`, or one that is not a `X.Y.Z` string. This is checked first, and when it fails the parser reports no other error.
- A key the table does not accept. The check covers the top level, `[skills]` entries, `[mcp.<name>]` (including `oauth` and `repo_copy`), `[plugins]` entries, `[sources.<alias>]`, `[agents.<name>]` and its `mcp` table, `[dashboard]`, and the rectangles under `on`. The error names the key and lists the allowed keys, and adds `did you mean ...?` when an allowed key is within two edits. A top-level `agent = ["pi"]`, a typo for `agents`, is an error instead of a policy for every agent.
- A legacy `[[rule]]`, `[targets]`, or `[bundles]` table.
- Reach keys on a retired skill.
- A plugin listed both plain (`superpowers`) and qualified (`superpowers@marketplace`).
- A `sensitive = true` MCP server whose reach covers every repo (`"all"`, omitted `repos`, or an `except` form).
- A bare repo name that is not defined in `[groups]`.
- A glob with `*` anywhere other than a single trailing `*` or bare `*`.
- `repo_copy` on a plugin, a source, a retired skill, or an item that only repos ship.

## Requiring a minimum version

The policy syncs between devices through git, and each device runs its own `enplace` version. A policy that uses a newer key would otherwise fail on an older device with an error for every new key. Set `min_version` to the oldest version the policy works with:

```toml
min_version = "0.14.0"
```

Write it above the first table, since a key after a `[table]` header belongs to that table. A device that runs an older version refuses the policy with one error, "the policy needs enplace 0.14.0 or later, this device runs 0.13.2; update enplace on this device", and `sync` and `status` report it as `policy_invalid`. `fmt` and the commands that edit the policy keep the key.

## Device inventory files

Each device's sync writes a read-only record of what it observes (installed plugins, org plugins, connectors, and team-committed skills) to `devices/<device>.toml` in the skills repo. Policy entries may reference plugins or team-committed skills observed on other devices; each device renders only what is present locally.
