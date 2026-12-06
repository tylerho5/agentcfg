# agentcfg

agentcfg keeps one policy file, `agentcfg.toml`, in a git repo of your skills and writes each coding agent's own skill and MCP server settings from it. It supports Claude Code, Pi, Codex and the Antigravity CLI (`agy`), plus any agent that reads `.agents/skills` and `.mcp.json`. Changes an agent makes on its own are pulled back into the file, and git carries the file between devices.

## Install

```sh
npm i -g agentcfg && agentcfg install <repo-url>
```

`<repo-url>` is the git repo that holds your skills and `agentcfg.toml`. `install` clones it, writes the device file and runs a first sync. Nothing runs in the background unless you ask for it:

| Flag | Adds |
|---|---|
| `--timer` | A sync every 20 minutes |
| `--watch` | The watcher, which syncs after a config or skill edit and soon after another device pushes |
| `--git-hooks` | `post-checkout` and `post-merge` hooks in checkouts under `search_roots` |
| `--serve` | The dashboard server (see [The dashboard](#the-dashboard)), started at login and restarted when it exits |

`install --no-timer`, `--no-watch`, `--no-git-hooks` and `--no-serve` remove what the flag added. The choice is kept in the `[triggers]` table of `~/.config/agentcfg/device.toml`, so running `install` again without a flag keeps it. A device file from before `[triggers]` existed counts as timer, watch and git hooks on. `agentcfg import` writes a first policy file from the skills and MCP servers already on the machine. Node 20 or later is required.

Each command uses the device's agent homes, not the ones its caller inherited. A second Claude login that runs with its own `CLAUDE_CONFIG_DIR`, for example, can start a sync without that sync reading or writing the second account's files. An agent uses its default home (`~/.claude`, `~/.codex`, `~/.pi/agent`) unless the `[homes]` table of `device.toml` names another:

```toml
[homes]
claude = "~/.claude-work"   # read as CLAUDE_CONFIG_DIR; codex is CODEX_HOME, pi is PI_CODING_AGENT_DIR
```

To install from a checkout, run `npm run package` and install the tarball it writes. The version in `package.json` is the release version; a build from any commit without the matching `v<version>` tag gets `<version>-dev.<commit count>.g<short sha>`, so each commit is a new version to npm and to the bundled `managing-agent-config` skill. `agentcfg --version` prints it.

## The policy file

`agentcfg.toml` sits in the repo root. Skills are folders in the same repo. A trimmed example:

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
env     = ["CONTEXT7_API_KEY"]         # names only; values stay in the device's credential store
agents  = ["pi"]
repos   = ["github.com/friend/side-project"]

[plugins]
superpowers = { agents = ["claude"] }
```

Each item agentcfg manages has one entry, and the entry says where the item is on: in `[skills]`, `[mcp.<name>]`, `[sources.<alias>]` or `[plugins]`. An item with no entry is unmanaged, and agentcfg leaves it as the agent has it. A managed item is off everywhere its entry does not reach.

An entry's reach is its agents crossed with its scopes. Each of `agents` and `repos` takes one of these forms:

| Form | Meaning |
|---|---|
| omitted, or `"all"` | every agent, or every scope |
| `["codex", "pi"]` | only these |
| `{ except = ["claude"] }` | all but these |
| `{ in = ["github.com/acme/*"], except = ["github.com/acme/legacy"] }` | a glob minus exceptions |

A scope is a repo or the token `"user"`, which is user scope. `"all"` and the `except` forms include user scope, so `repos = ["user"]` means user scope only and `repos = { except = ["user"] }` means every repo but not user scope. A repo is its `origin` remote identity (`github.com/owner/name`) or a glob over identities. A glob has a single `*` at its end (`github.com/acme/*`), or is the bare `*`; the parser rejects any other placement. A bare name works only if it is a key in `[groups]`, a table of named repo sets. An entry whose reach is not one rectangle lists rectangles under `on`, and the item is on where any of them reaches. A new agent is included in every `"all"` and `except` entry and in no list entry.

The parser rejects a `[[rule]]`, `[targets]` or `[bundles]` table, reach keys on a retired skill, a plugin named both plain and with `@marketplace`, a `sensitive` server that reaches every repo (`"all"`, omitted `repos`, or an `except` form), and a bare repo name that is not a `[groups]` key.

Items are `skill:<name>`, `mcp:<name>`, `plugin:<name>` or `source:<alias>`. Each device's sync records what it observes (installed plugins, org plugins, connectors and team-committed skills) in `devices/<device>.toml` in the skills repo, read-only.

### MCP servers

A server is either a local command (`command`, `args`, `env`) or a remote `url`. A url server can carry OAuth settings:

```toml
[mcp.slack]
url   = "https://mcp.slack.com/mcp"
oauth = { client_id = "1601185624273.8899143856786", callback_port = 3118, scopes = ["search:read"], client_secret = "SLACK_CLIENT_SECRET" }

[mcp.notion]
url   = "https://mcp.notion.com/mcp"
oauth = {}                             # uses OAuth, no pre-registered client
```

Every `oauth` field is optional. `client_secret`, like each `env` entry, is the name of a credential in the device's credential store, never the value. Access tokens stay in each agent's own store. Each agent gets its own spelling:

| Agent | Native entry |
|---|---|
| Claude Code | `"oauth": { "clientId", "callbackPort", "scopes": "a b" }`. The client secret goes through `claude mcp add-json --client-secret` and never appears in `~/.claude.json`. `oauth = {}` writes no `oauth` key. |
| Pi | `"auth": "oauth"` and `"oauth": { "clientId", "clientSecret", "redirectUri": "http://localhost:<port>/callback", "scope": "a b" }`. |
| Antigravity | `"oauth": { "clientId", "clientSecret" }`. Antigravity has no setting for the callback port or scopes. |
| Codex | `scopes = [...]` and `oauth = { client_id, client_secret, callback_port, callback_url = "http://localhost:<port>/callback" }` on the server table. |

Antigravity, Codex and Pi read a client secret only from their own config file, and Codex reads it again on every token refresh, so the value is written there. agentcfg makes a file that holds one readable by its owner only (macOS and Linux). Codex also ignores the per-server `callback_url` and sends `127.0.0.1` as the redirect host, which a provider that registered `localhost` rejects. `agentcfg login <server>` signs a server in for each agent it is given to and passes Codex the `localhost` callback for that login. Codex adds a fixed path after `/callback`, so a provider that requires an exact redirect match (Asana) needs that full URL registered as well.

Settings that only one agent has go in a `native.<agent>` table, which is merged into that agent's entry and no other:

```toml
[mcp.notion.native.pi]
directTools  = "search"
includeTools = ["notion-search", "notion-fetch"]
excludeTools = ["notion-query-data-sources"]
```

A captured native key that the fields above do not cover lands in this table. A native table cannot set `command`, `args`, `url`, `env`, `oauth`, `type`, `auth` or `scopes`, and a key that carries a credential (an `Authorization` header, a token, a client secret) is refused there as it is everywhere else in the policy.

Capture does not take a server whose command is an absolute path outside the home folder, starts with `./` or `../`, or needs a native `cwd`; those only run on one device or inside one agent, so you define them by hand. A server the agent has switched off (`enabled = false` in Codex, `"disabled": true` in Pi) is given to that agent only.

A server entry agentcfg did not write is removed when the policy turns that server off for every agent that reads the file, in an untracked user or project config of a discovered checkout. A Codex table outside the agentcfg region goes with its subtables, as does an adopted one that no entry gives any more. agentcfg keeps an off stub (`"disabled": true`, or a Codex `enabled = false` entry), a tracked file, an entry it cannot read as a definition, and an entry holding a credential; the last two are reported under Needs you. Nothing is removed in a sync whose capture did not run.

A server removed inside an agent stays removed on that device only: agentcfg leaves it off for that agent there, reports it once under Needs you (`removed_locally`), and changes neither `agentcfg.toml` nor any other device. `agentcfg restore <server> [--agent <id>]` brings it back, as does adding it back in the agent; a later edit that takes the server off for that agent also ends the record. To turn a server off everywhere, use `agentcfg deny`. Logins survive agentcfg's own rewrites: each agent keys a stored login by the server's name and URL, so only a change to those signs an agent out.

Claude Code has no per-repo switch for a user-scope server. When an entry excludes a server in one repo, agentcfg keeps Claude's user entry, so repos it has not discovered keep the server, and reports `cannot_enforce` for that repo. Codex and Pi turn the server off in that repo. A server the repo's own `.mcp.json` defines is turned off for Claude there through `disabledMcpjsonServers` in `.claude/settings.local.json`. When a repo's tracked Codex or Pi project file defines a server itself, agentcfg turns that definition off in place (`enabled = false`, `"disabled": true`) or replaces it with the policy's definition, under skip-worktree, and puts the repo's version back when the policy stops asking for it.

A server the agent manages itself goes on that agent's ignore list. `agentcfg ignore mcp:node_repl --agent codex` adds it, and `agentcfg unignore mcp:node_repl --agent codex` takes it off:

```toml
[agents.codex.mcp]
ignore = ["node_repl", "computer-use"]
```

Capture skips an ignored server for that agent, and render neither writes nor removes it there. If an earlier capture took the server into the policy, each device gives up ownership of the agent's entry at its next sync and leaves the entry in place; a copy inside the agentcfg region of a Codex config is moved out of the region. When no other agent sees the server in any repo, `ignore` also removes its `[mcp.<name>]` entry. A plan lists these effects, and the command needs `--yes` when it releases an entry or removes policy.

## Commands

| Command | What it does |
|---|---|
| `give <item>` | Widen an item's entry to the named agents and scopes; with `--repo-copy`, use the repo's own copy there instead |
| `only <item>` | Narrow an item's entry to the named agents and scopes |
| `deny <item>` | Take the named agents and scopes out of an item's entry |
| `revoke <item>` | Remove an item's entry, which leaves the item unmanaged; for an MCP server or a source this removes its definition |
| `fmt` | Sort the policy's tables and entries, and drop empty rectangles and duplicate list members |
| `ignore <item> --agent <id>` | Leave an MCP server to the agent: capture skips it and agentcfg stops owning its entry |
| `unignore <item> --agent <id>` | Take an MCP server off an agent's ignore list |
| `new <skill>` | Create a skill in the library |
| `adopt <path>` | Adopt a skill folder into the library |
| `retire <skill>` | Retire a skill and remove its managed links |
| `source add <alias> <repo>` | Pin an upstream repo as a source (`--ref`, `--path`, `--mode`, `--native`, `--pick`, `--adopt`, `--follow`) |
| `source remove <alias>` | Drop a source and its entry |
| `source on\|off <alias>` | Turn a source on or off for every agent |
| `source mode <alias>` | Change how agents take a source (`--mode`, `--native`, `--adopt`) |
| `source update <alias>` | Move the pin to the branch head, or to `--to <sha>`; `--follow` keeps it at the head on every sync, `--no-follow` stops that |
| `source diff <alias>` | Show what changed upstream since the pin |
| `group add\|edit\|remove <name>` | Add, change or remove a named repo group (`--repos`) |
| `sync [--here]` | Pull, adopt, capture, render and push |
| `login <server>` | Sign an MCP server in for each agent it is given to (`--agent`, `--no-browser`) |
| `restore <server>` | Bring back an MCP server an agent removed on this device (`--agent`) |
| `secret set <name>` | Store a credential the policy names in this device's credential store, reading the value from stdin or a hidden prompt |
| `status` | Check rendered config against the policy |
| `park [<file>...]` | Take agentcfg's edits out of tracked files in this worktree, the named files, or every one with `--all`; `--undo` lets them return at the next sync |
| `explain <item>` | Explain why an item resolves the way it does, and, with `--repo`, the repo choice where that repo ships the item |
| `matrix` | Show every item by agent and scope (`--repo` or `--agent`) |
| `log [--since <date>]` | Show recent events |
| `import [--force]` | Write a first policy from this machine's current state |
| `install <repo-url>` | Set up this device from your skills repo |
| `install-device <repo-url>` | Same as `install` |
| `serve` | Serve the dashboard (`--host`, `--port`): on loopback, or on every interface on the `[dashboard]` hub |
| `ui` | Open the dashboard in a browser: the hub's from any other device, otherwise this device's, which it starts when none answers; `--print` prints the link, with this device's token |
| `watch` | Watch agent config and skill folders and sync on change |

`give`, `only` and `deny` take `--agent <id>` and `--repo <repo>`, each repeatable; a flag left out means every agent or every scope. `--repo` takes a `[groups]` name, `user`, a folder name, a path to a checkout (absolute, or starting with `./`, `../` or `~`), or a remote URL, and writes a group name or the full repo identity into the entry. Each edit reads the item's entry, makes the smallest change that gives the new reach, and prints the entry before and after:

```
$ agentcfg deny skill:webapp-testing --repo api
Changed: Denied skill:webapp-testing for api.
  before: webapp-testing = { agents = { except = ["claude"] } }
  after:  webapp-testing = { agents = { except = ["claude"] }, repos = { except = ["github.com/me/api"] } }
```

An edit keeps the form the entry already has, so it never rewrites `["codex", "pi"]` as `{ except = ["claude"] }`. When one rectangle cannot hold the new reach, it adds a rectangle under `on` and says so. A `deny` of a plugin no entry names starts from every agent everywhere, so the plugin stays on outside the target. `sync` accepts any valid policy, and `status` reports a file that `fmt` would change. Every command except `serve`, `ui` and `watch` accepts `--json`, `--dry-run` and `--yes`. A change that touches more than one repo, removes an item from every agent, or involves a `sensitive` server prints a plan and needs `--yes`.

## Sources

A source is an upstream git repo that agentcfg clones into a per-device cache (`~/.cache/agentcfg/sources/<alias>`) and delivers to agents. It is declared in `agentcfg.toml` under a short alias:

```toml
[sources.matt]
repo        = "https://github.com/mattpocock/skills"
ref         = "main"                  # the branch `source diff` compares against
follow      = true                    # optional: every sync moves the pin to the head of ref
pin         = "<40-character sha>"    # written by `source add`, `source update` and follow
skills_path = "skills"                # searched recursively for folders holding SKILL.md
pick        = ["grill-with-docs"]     # optional: take only these skills
modes       = { claude = "flat", codex = "flat", pi = "flat" }
```

`agentcfg source add matt <repo> --pick grill-with-docs` writes the table, pinned to the head of `ref`, with no reach keys, so it reaches every agent everywhere. The table takes the same `agents`, `repos` and `on` keys as any entry. `source:matt` stands for its skills, which follow the source's reach. `exclude = ["<name>"]` leaves one skill of a flat source out, and `deny skill:<name>` with no `--agent` or `--repo` writes it there.

Each agent takes a source in one of two modes. In `flat` mode agentcfg links each skill folder from the pinned tree into the agent's skill folders, as it does for library skills; hooks, subagent definitions, commands and MCP servers in the source are not delivered. In `native` mode agentcfg installs the source through the agent's own plugin (Claude Code, Codex) or package (Pi) entry, from a local marketplace named `agentcfg-<alias>` that points at the pinned tree, so hooks keep working. `--native <agent>=<id>` records the agent's own id for the source (for example `superpowers@claude-plugins-official`), and `--adopt` lets agentcfg replace an existing install of that id; `source remove` puts the original back. `source mode <alias>` changes these later: `--mode codex=native --native codex=<id> --adopt` moves Codex to native without touching the other agents. If two providers give one skill name to an agent (two sources, or a source and the library), agentcfg links neither and lists both under Needs you. A plugin that is on for an agent, at user scope or in a checkout, also counts as a provider. When a plugin and an agentcfg link would give an agent the same skill, agentcfg skips its link there (`duplicate_skipped` under Unchanged, with the `deny plugin:<name>` command that would bring the link back); when two plugins give the same skill, it lists them under Needs you (`duplicate_plugins`).

Sync fetches each source. It leaves the pin alone unless the source has `follow = true`, so an upstream push reaches no agent until you update. `status` lists a source that is behind. `source diff <alias>` prints the upstream commits since the pin, then the changes grouped by skill folder; changes outside `skills_path` are listed without patches. It runs through `$PAGER` on a terminal, and `--json` gives the same data. `source update <alias>` moves the pin (`--to <sha>` rolls back), commits, pushes and re-renders.

A followed source (`follow = true`, set with `source add --follow` or `source update <alias> --follow`) moves its pin to the head of `ref` on every sync that fetches it, then commits and pushes the new pin with the sync's other edits. The 20-minute timer under [How sync runs](#how-sync-runs) is enough to bring an upstream push to every device without a command. A sync that cannot fetch the source keeps the pin. The pin never moves to a head that is an ancestor of it, so a device that fetched before the newest commit cannot take the pin back; a rewritten ref, such as a force-push to history that does not contain the pin, still moves it. `status` lists a followed source under Unchanged, with the move the next sync will make, instead of asking for an update. `source update <alias> --no-follow` stops following and leaves the pin where it is; `--to <sha>` also stops following, since a followed pin would move straight back to the head.

The sync commit names each pin move it made in an `Agentcfg-Follow: <alias> <from> <to>` trailer. When another device pushed first, sync replays its own commits onto the remote, and a move lands only if the remote still follows that source from the same pin. A rollback or `--no-follow` from another device therefore keeps its pin, and a move that lost a race to another device's move is dropped until the next sync recomputes it from the remote. Other source edits replay key by key, so a `source mode` on one device and a `source update` on another both land; `source update` replays its pin and `follow` together.

Upgrade agentcfg on every device before you turn follow on. A build without follow support leaves the key out when it rewrites a source table (`source mode`, `source update`, or a replayed sync), and that turns follow off for every device. When a newer build pulls a commit that dropped `follow` and also changed the source's other settings, it lists the source under Needs you as `source_follow_dropped`; upgrade the old device, then run `source update <alias> --follow`.

`source off <alias>` sets the source's reach to `agents = []`, and `source on <alias>` removes its reach keys, which reaches every agent everywhere again, so the switch travels through git like any other change and shows in `agentcfg log`. Turning a source off inside an agent is captured as an edit of the source's entry.

## Plugins

Claude plugins, Codex plugins and Pi packages are items named `plugin:<name>`, without the marketplace. `give`, `deny`, `only` and `revoke` work on them with `--agent` and `--repo` like any other item:

```sh
agentcfg deny plugin:superpowers --agent codex --repo payments-api
```

A plugin with no entry is left as the agent has it and shows as `observed`. A plugin with an entry is on where the entry reaches and off everywhere else. The example above writes `superpowers = { on = [...] }`, on everywhere except for Codex in that repo, and turns the plugin off in that repo's checkouts for Codex. Per-repo reach writes a project file: `.claude/settings.local.json` for Claude, `.codex/config.toml` for Codex, `.pi/settings.json` for Pi. When the repo tracks that file, agentcfg edits it under skip-worktree (see [Tracked files agentcfg edits](#tracked-files-agentcfg-edits)), and a plugin table or package entry the repo has is turned off in place; undoing the edit puts the repo's entry back. Pi per-repo entries can only turn a package off. Codex and Pi load project entries only for a project you have trusted, so until then agentcfg reports `codex_untrusted` or `pi_untrusted` and the plugin stays as it is.

Use `plugin:<name>@<marketplace>` only when two marketplaces provide the same name to one agent; the short form is then refused as `ambiguous_plugin`. A plugin that is a native-mode source install stays under its source, so `plugin:<name>` refuses and `source:<alias>` takes the edit, including `deny source:<alias> --agent <a> --repo <r>` for agents that have a plugin switch. `skill:<plugin>:<skill>` items are read-only; deny the plugin instead.

A plugin's copy of a skill wins over agentcfg's link (`duplicate_skipped`).

Each device's sync writes what it observes (plugins and packages with the skills and servers they provide, connectors, team-committed skills) to `devices/<device>.toml` in the skills repo. An entry can name a plugin that only another device has; a device renders only what it has installed. The old `[external]` table in `agentcfg.toml` is gone. The first sync on the new version removes it (reported once as `external_moved`) without copying its entries; each device's sync finds its own observations again and writes them to its device file.

## The dashboard

`agentcfg ui` opens a browser dashboard for the device that serves it. You see what reaches each agent in each scope, change it, and check that the hub's config and memory sync are working and that your other devices have caught up. Each change runs the same command the CLI would, then commits and pushes. A change the CLI applies at once, such as a narrow toggle or `Sync now`, applies at once. A change that needs `--yes` opens its plan in a dialog first. The plan comes from the command's `--dry-run`, which writes nothing to the policy, the skills repo or agent config. A source preview is the one exception: it may fetch into agentcfg's source cache to resolve the commit it shows. The dashboard applies a plan only with the plan id it issued for that exact command, once and within five minutes. When you apply, the command pulls the skills repo and resolves the source commit, then compares its plan with the one you reviewed: the effects, plus the policy definition of each source, server, skill or plugin the change touches, such as a source's pin and delivery modes or a server's command and URL, and every `[agents.<name>]` table, such as where an agent keeps its MCP config file or which agent it extends. When they differ, for example because an upstream branch moved to a new commit or another device changed a source's delivery mode or an agent's settings, it writes nothing and shows the new plan for you to confirm. An edit to a source, server, skill or plugin the change does not touch does not count. An edit to any agent's settings does, because those decide where every change is written. The pull runs before the comparison, so it can advance the skills repo even when the change is then refused or turns out to write nothing.

| View | Shows |
|---|---|
| Health | The view the dashboard opens on. A summary of three figures, one per line, leads it: the last good hub sync, when memory last pushed, and conflict copies waiting. A figure is marked `!` and turns amber on the same Needs you item the list shows, such as a sync older than an hour. Below them, two 14-day charts from the hub's journal, then Needs you from `agentcfg status` and from memory sync. Each Needs you item shows its commands as code with a Copy button, and an item a view settles links to it, such as a source that is behind to Sources. Formatting notes, such as a policy file out of `fmt` order, sit on a Notes line under the list. Each device with when memory last committed there (its latest `memory from <device>` commit, made before the push) and its plugins and connectors. No record says whether another device has taken a change, so the table has no column for it. The charts show sync runs per day, succeeded or failed (a pull, commit or render that failed, a refused push, or a policy that could not be read or was invalid), with every push the remote refused also counted in its own series; and memory commits pushed or pulled per day, with failed passes and conflict copies, from the passes the journal holds, which are those that moved something. A sync run that predates the journal's stage record counts by its pull alone. The memory stores with their state and folder counts, held projects and unresolved folders. A memory repo the device has but cannot read is listed under Needs you. Recent activity from `agentcfg log`, which hides memory passes that only moved commits until you choose to show them |
| Reach | Every item by agent for user scope or one project, with toggles. `Open path…` takes a checkout path to open a project outside the list. Click an item to see why each agent has it |
| Sources | Each `[sources]` entry: how far its pin is behind the last fetched head, its branch and pin, whether it follows the branch, its reach, and its skills, with those changed upstream marked. `Check upstream`, or `Inspect diff` when the pin is behind, runs `source diff` and shows the commits, a patch per changed skill and the files changed outside the skills folder. `Update to <branch>` or `Update pin`, `Follow` or `Stop following`, and `Turn on` or `Turn off` run `source update` and `source on` or `off` |

The header carries a health chip, which counts the Needs you items from `status` and memory sync and opens Health, and `Sync now`, which runs `agentcfg sync` on the hub. The outcome of each change stays above the view until you dismiss it: what changed, the entry before and after, anything that needs you, and whether the commit was pushed.

Memory is read-only in the dashboard. It shows counts, store ids, device names and times, never a memory file's name or contents, so settling a conflict copy, which means reading both versions, stays on the hub: `agentcfg memory conflicts list`, then `resolve`. The hub's watcher runs memory sync; with it off, memory syncs only when someone runs `agentcfg memory sync` on the hub, and Health says so.

A cell shows `[x] on`, `[ ] off`, `[r] repo` (the agent uses the repo's own copy), `·` (the item has no entry), `[p] plugin` (a plugin delivers the skill) or `n/a` (no device has that plugin installed for the agent). A faded `[~] on` is a plugin with no entry, left as installed. `R` marks a read-only cell on this device and `T` a cell that a tracked project file sets; hover a cell for the reason, or click it to see the reason above the grid. The legend under the grid lists only the states the table shows. `All on` or `All off` sets the row for every agent and leaves out `n/a` cells; a row that is partly on shows how many agents have it. In a project whose repo ships the item (see [Items a repo ships](#items-a-repo-ships)), a cell cycles `on` (override), `repo` (subscribe), `off` (disable), running `give`, `give --repo-copy` and `deny`; an item only repos ship cycles `repo` and `off`. When another device has a `devices/` record, a menu over the grid shows its recorded inventory, read-only.

### Serving it to other devices

One device, the hub, serves the dashboard to the others. Name it in `agentcfg.toml`, which every device reads:

```toml
[dashboard]
hub = "desk"
url = "http://desk.tail1234.ts.net:47811"
```

`url` is where the other devices open it, such as a Tailscale MagicDNS name or a LAN address, and its port is the port the hub listens on. On the hub, `agentcfg serve` listens on every interface at that port; `--host` limits it to one address. On any other device, `serve` listens on `127.0.0.1:47811` only, and `ui` opens the hub's `url`. Run `agentcfg install <repo-url> --serve` on the hub to keep the server running in the background.

Every request to the dashboard's API carries a token, on loopback too. Each device keeps its own in `~/.config/agentcfg/dashboard.token`, created on first use and never committed. Once `[dashboard]` names a hub, each sync writes a SHA-256 hash of the device's token to `devices/<device>.dashboard-token`, and the hub accepts the token of any device whose hash it has pulled. `agentcfg ui --print` on any device prints a link to the hub that carries that device's token; the browser keeps the token after the first visit. To revoke a device, delete its `.dashboard-token` file and commit. Anyone with a token can change the policy, so keep tokens on your own devices. The server speaks plain HTTP: reach it over a network you trust, such as a tailnet.

A change made in the hub's dashboard is written on the hub and pushed; other devices take it at their next sync.


## How sync runs

A sync pulls the repo, adopts new skill folders, captures native changes, commits and pushes, then renders links and settings for each agent. It runs when you run `agentcfg sync` or a command that changes the policy, and from each trigger you turned on with its `install` flag:

- `--git-hooks`: a `post-checkout` git hook in checkouts under `search_roots`, which puts skills in place for new worktrees, and a `post-merge` hook that puts back edits to tracked files after a merge pull.
- `--timer`: a timer every 20 minutes (launchd on macOS, systemd user timer on Linux, Task Scheduler on Windows).
- `--watch`: a file watcher that waits for a changed folder to settle. The same process checks the remote every 30 seconds with `git ls-remote` and syncs when it moved, backing off to 10 minutes while the remote cannot be reached, and syncs once an edit inside the library has been still for a minute.

A lock keeps runs from overlapping. If the pull cannot proceed (dirty, ahead or diverged clone, or offline), the last good state stays and `status` reports why. Git hooks print nothing and always exit 0, so a broken sync never stops a checkout.

A sync renders the checkouts under `search_roots` and every checkout recorded on this device. `agentcfg sync` run inside a checkout records it, so a repo outside `search_roots` is rendered from then on. Earlier builds started a sync from every agent session through a hook in each agent's settings and a Pi extension; the first sync or `install` on this build removes agentcfg's entries from those files and leaves every other hook in place. A new skill folder in an agent's user skills directory is moved into the library after it has been untouched for 10 minutes. An edit inside a library skill folder is committed and pushed once it has been untouched for a minute; a sync commits only the files it wrote itself, so an edit still in progress waits.

## Items a repo ships

A repo can commit skills (`.agents/skills`, `.claude/skills`) and MCP servers (`.mcp.json`, `.codex/config.toml`, `.pi/mcp-adapter.json`) of its own. For each such item, agent and repo you choose one of three:

| Choice | Meaning | Command |
|---|---|---|
| subscribe | the agent uses the repo's copy | none for an item with no entry; `give <item> --repo <r> [--agent <a>] --repo-copy` for one that has an entry |
| override | the agent uses your copy and the repo's is hidden | `give <item> --repo <r> [--agent <a>]` |
| disable | the item is off for the agent in that repo | `deny <item> --repo <r> [--agent <a>]` |

An item with no entry, and a retired skill, is left as the repo ships it. `--repo-copy` writes the target into the entry's `repo_copy` key, which takes the same `agents`, `repos` and `on` forms as any reach; `give` and `deny` take the target back out of it, `only` narrows it, and `revoke` drops it with the entry. `repo_copy` matters only in a repo that ships the item; elsewhere the reach decides.

```toml
[skills]
pr       = { repo_copy = { agents = ["pi"], repos = ["github.com/acme/app"] } }   # Pi uses the repo's pr there
executing-plans = { agents = { except = ["codex"] } }   # a skill only repos ship: off for Codex in every repo that ships it
```

A skill or server that only repos ship can have an entry too: it is on inside the entry's reach and off outside it, and agentcfg never writes a copy of it. Such a skill is known from the team-committed skills a device records in `devices/<device>.toml`, and a server from an `[mcp.<name>]` table with no `command` or `url`. The parser refuses `repo_copy` on a plugin, a source, a retired skill and an item only repos ship, and `give --repo-copy` refuses them as `repo_copy_not_applicable`. When no checkout on this device ships such a skill any more, sync keeps its record in `devices/<device>.toml` so the entry still parses, and reports a Needs-you to run `agentcfg revoke skill:<name>`.

How each agent applies the choice:

| Item | Agent | override | disable |
|---|---|---|---|
| Skill | Pi | `"!<name>"` in `.pi/settings.json` `skills` | the same |
| Skill | Codex | `[[skills.config]]` with the repo copy's path and `enabled = false` in `~/.codex/config.toml` | the same |
| Skill | Claude | both copies load | `skillOverrides` `"off"` in `.claude/settings.local.json`, which turns every copy off |
| Server | Claude | a local-scope entry in `~/.claude.json` | `disabledMcpjsonServers` in `.claude/settings.local.json` |
| Server | Codex, Pi | the repo's definition replaced in place | `enabled = false` or `"disabled": true` on the repo's definition |

For subscribe, Pi and Codex get no link of yours in that repo. Claude loads a same-named skill from user scope and from the project, and `skillOverrides` is keyed by name, so a Claude subscribe whose copies differ is reported as `cannot_enforce`. Pi applies the same override to a repo copy that matches yours byte for byte, so it loads only your copy. A tracked Pi settings file still needs a trusted checkout and must pass the tracked-file checks below. Plugins have subscribe and disable only.

## Tracked files agentcfg edits

When a choice for one repo can only go in a file the repo tracks, agentcfg edits that file and runs `git update-index --skip-worktree` on it, so `git status` stays clean and the edit cannot be committed by accident. Each worktree has its own flag. `status` lists these files under Unchanged (`tracked_overlay`), and `agentcfg log` shows each time agentcfg set, parked or released one.

agentcfg leaves a tracked file alone, and says why under Needs you, when it has uncommitted changes (`tracked_file_dirty`), when the worktree uses sparse checkout (`sparse_checkout`), when something other than agentcfg set the flag (`skip_worktree_foreign`), or when you edited the file after agentcfg did (`overlay_hand_edited`). It never overwrites your edit.

git refuses a pull, checkout, rebase or reset that would change a flagged file, with "Your local changes to the following files would be overwritten" while `git status` shows nothing. When a fetch shows that upstream changed the file, the next sync parks it: agentcfg puts the repo's version back and clears the flag, and `status` reports `overlay_blocks_pull` until then. To get past the refusal:

```sh
agentcfg sync --here    # or: agentcfg park
git pull
```

A file parked because upstream changed it gets agentcfg's edit back at the first sync after you pull or merge that change. A file you parked with `agentcfg park` gets it back at the first sync after `HEAD` moves. `agentcfg park --undo` returns either one. The `post-merge` hook runs that sync for the checkout right after a merge pull. `git pull --rebase` does not run `post-merge`, so after a rebase pull the edit comes back at the next sync. `park` keeps the content of a file you edited by hand, so git shows your change. Before you check out a branch that changes the file, run `agentcfg park` first. `git ls-files -v | grep '^S'` lists every flagged file in a worktree. Run `agentcfg park --all` before you remove agentcfg from a device.

A sync also releases a file when no agent can use the edit: no agent in the policy reads the file any more, or every agent that reads it no longer trusts the folder. It puts the repo's version back, clears the flag and reports `overlay_released`; after you trust the folder again, the next sync edits the file again. A checkout that is no longer under `search_roots`, and that no session has started in, is not synced, so agentcfg leaves its files as they are, and `sync` and `status` report `overlay_outside_roots` with the `agentcfg park` command that takes the edit out.

## Memory sync

agentcfg can also sync agent memory (the per-project fact files an agent writes as it works) between devices. It copies each store's memory folders into a git repo of your own, keyed by project, and copies other devices' changes back out. Claude Code's memory is built in and needs no setup. A project's key is its `origin` remote (`github.com/you/app`), or `home/<path>` for a folder in your home directory with no remote. Memory for a project that is not on this device stays in the clone until it is. If two devices give one project different keys (one checkout has a remote, the other does not), `memory sync` reports `memory_key_mismatch` until they agree; once you fix the checkout, the device that changes key retires the old one and the other devices follow. With three different keys for one project, two devices can stop reporting the split; their facts stay in the clone under their own keys.

The repo holds a `memory.toml` that says where devices meet. There are two topologies:

- A git remote. Every device fetches from and pushes to the same URL (`central = "remote:<url>"`). Nothing has to stay on.
- A hub device. One always-on device keeps a bare repo that the others reach over SSH, and pushes it to `mirror` as a backup (`central = "device:<name>"`). Sync is faster, since the hub's daemon polls every 5 seconds against 15 for a remote. With `mirror_fallback = true`, the mirror also serves as a fallback when the hub is down.

```toml
central = "device:workstation"
mirror  = "git@github.com:you/agent-memory.git"
mirror_fallback = true             # optional: devices sync through the mirror when the hub is down

[devices.workstation]
ssh       = "you@workstation"         # how the other devices reach the hub
bare_repo = "~/agent-memory.git"

[devices.laptop]

[resolver]
command   = ["claude", "-p", "--model", "haiku", "--setting-sources", "", "--strict-mcp-config", "--no-session-persistence", "--disable-slash-commands", "--tools", ""]
timeout_s = 90
```

Every project's Claude memory syncs by default. To keep work repos out, list them in `[exclude].paths` (for example `~/code/<employer>/**`); entries add to the built-in scratch and temp exclusions (`/tmp`, `/private/tmp`, `/var/folders`, `/private/var/folders` and the Windows temp folder).

The hub pushes to `mirror` with `git push --mirror`, which overwrites the mirror's refs. Treat the mirror as a backup and do not push to it from elsewhere. With `mirror_fallback = true` this changes: the mirror is a second meeting point. It needs `central = "device:<name>"` and a mirror URL with no username or token, since every device uses it.

When a client cannot reach the hub (a refused or failed connection, not a slow hub), it syncs through the mirror and reports `memory_using_mirror`; the next sync tries the hub first. Its ssh calls to the hub use `-o ConnectTimeout=10` unless `GIT_SSH_COMMAND` or `core.sshCommand` is set. If the mirror cannot be used either, it reports `memory_mirror_unreachable` and keeps its commits locally. The hub merges the mirror into `main` at most every `mirror_poll_seconds` (under `[timing]`, default 60) and before each push, reporting `memory_mirror_merged`, and publishes only `main` to the mirror, by fast-forward. If the mirror has history the hub cannot merge, the hub leaves it alone and reports `memory_mirror_diverged` with a `git push --force` command that replaces the mirror's `main` with the hub's; it keeps syncing and looks at the mirror again after about a minute.

To move to a different hub or to a git remote, change `central` in `memory.toml` on the device that holds the central copy first and push it. For a new hub, run `agentcfg memory install` on it so it creates its bare repo. Other devices pick up the new `central` on their next poll without a watcher restart.

`memory install` writes that `[resolver]` table into a new `memory.toml`. With no `[resolver]` table, conflicts are not merged by a model and go straight to conflict copies.

| Command | What it does |
|---|---|
| `memory install <repo-url>` | Clone the repo to `~/agent-memory`, add this device to `memory.toml`, set up the hub if this device is one, run a first sync and restart the watcher when `--watch` is on |
| `memory sync` | Run one pass: copy in, pull, merge, push, copy out |
| `memory status` | Show stores, held memory, unresolved folders and conflict copies (exit 1 when any need you) |
| `memory check-store <id>` | Show how one store's spec resolves its folders, and write nothing. `--config <path>` checks a `memory.toml` before `memory install` |
| `memory instructions list\|add\|remove` | List, register (`--user-dir`, `--user-file`, `--project-file`, `--disabled`) or remove proprietary instruction files in `memory.toml` |
| `memory conflicts list\|show\|resolve` | List conflict copies with the live file each was displaced from, show one against its live file as a diff, or settle one with `--keep live`, `--keep copy` or `--from <file>` (`-` reads stdin). `resolve` writes the result, removes the copy, commits and syncs |
| `memory rm <path>` | Remove a synced memory file or project folder (a clone-relative path such as `claude/<key>/<file>` or `user-instructions/claude/CLAUDE.md`) and sync the deletion to every device. A folder needs `--yes`; `.conflicts`, `.git`, `memory.toml` and a whole store are refused |

A memory folder whose project cannot be found for 10 minutes shows in `memory status`. Delete the folder, or list it in `memory.toml` so it is never resolved:

```toml
[exclude]
folders = ["~/.claude/projects/-private-tmp-*/memory"]
```

A file deleted from a memory folder is deleted on every device, unless another device edited it before it saw the deletion: the edit wins and the file comes back everywhere, with no model call and no conflict copy. When a project's folders lose every file they had synced (two or more) in one pass, agentcfg treats that as a lost folder instead: it keeps the clone's copies, writes them back, and reports `memory_folder_emptied` once. To delete such a project's memory everywhere, run `agentcfg memory rm <store>/<key> --yes`. Never edit or delete files inside the memory repo by hand.

`memory install` needs `install` to have run first. `agentcfg watch` runs the memory daemon, which syncs on change, on a poll and on wake.

To connect another agent's memory, add a `[stores.<id>]` spec to `memory.toml`. A custom store stays off until it has `enabled = true`, so run `memory check-store <id>` until it is clean, then add that line. The bundled `managing-agent-config` skill has a "Connecting a memory store" section an agent can follow.

When two devices change the same fact, the resolver command (Claude Code by default) merges the two versions. Index files (`MEMORY.md`) merge line by line, with no model call. If it fails, times out or returns something that is not valid memory markdown, the newer version stays in place and the other is saved in the clone as `.conflicts/<store>/<key>/<file>.<device>.<UTC time>.md`, where `<file>` keeps its own name and extension. `memory status` lists those copies, and a sync reports each one under Needs you (`memory_conflict_copy`) with its path, so a conflict is never hidden. The resolver never deletes a fact. Run `agentcfg memory conflicts list` to see the copies, `agentcfg memory conflicts show <path>` for the diff against the live file, and `agentcfg memory conflicts resolve <path> --keep live|copy|--from <file>` to settle one on every device.

### Instruction files

Memory sync also carries agent instruction files, through two built-in stores that are on by default.

| Store | Files | Key |
|---|---|---|
| `user-instructions` | Claude: `CLAUDE.md` in `CLAUDE_CONFIG_DIR` (default `~/.claude`). Codex: `AGENTS.md`, `AGENTS.override.md` in `CODEX_HOME` (default `~/.codex`). Pi: `AGENTS.md`, `CLAUDE.md`, `AGENTS.override.md` in `PI_CODING_AGENT_DIR` (default `~/.pi/agent`). Antigravity: `GEMINI.md`, `AGENTS.md` in `~/.gemini` | The agent's name, so a file lands in the right folder when the config dir differs between devices |
| `project-instructions` | `AGENTS.md`, `AGENTS.override.md`, `CLAUDE.md`, `CLAUDE.local.md`, `.claude/CLAUDE.md` and `GEMINI.md` at the root of each git checkout under `search_roots` | The project's key, as for memory |

A file syncs only while git does not track it on that device. A tracked file already travels with its repo, so agentcfg neither copies it in nor writes over it. If git cannot answer for a checkout, its files are left alone and `memory sync` reports `memory_tracked_check_failed`. A file that is a symlink (such as `CLAUDE.md -> AGENTS.md`) is skipped.

When git starts tracking a file that synced before, the last synced copy stays in the memory repo, because another device may still keep its copy untracked. Run `agentcfg memory rm <store>/<key>/<file>` once no device needs it.

Before agentcfg creates a project file that did not exist, it adds the file's path to a `# agentcfg-memory` block in the repo's `info/exclude`. The file then stays out of `git status`, and a later pull that brings a tracked version can replace it. To commit such a file, use `git add -f`. agentcfg never removes lines from that block.

Conflicting edits to an instruction file skip the resolver: the newer version stays and the other is saved under `.conflicts/`; settle it with `memory conflicts resolve`. `memory check-store project-instructions` lists, for each checkout, the files that sync and the ones git tracks.

Either store can be turned off in `memory.toml`. Their tables take only `enabled`:

```toml
[stores.project-instructions]
enabled = false
```

To sync another agent's proprietary instruction files (or override a built-in agent's list), run `agentcfg memory instructions add` (or add `[instructions.<id>]` to `memory.toml`, or set `instructions` on `[agents.<id>]` in `agentcfg.toml`):

```sh
agentcfg memory instructions add gemini-cli --user-dir '{env:GEMINI_HOME|~/.gemini}' --user-file GEMINI.md --project-file GEMINI.md
agentcfg memory instructions add cursor --project-file .cursorrules --project-file .cursor/rules/local.mdc
agentcfg memory instructions list
agentcfg memory instructions remove cursor
```

Both `memory.toml` (`[instructions.<id>]`) and `agentcfg.toml` (`[agents.<id>.instructions]`) take `user = { dir, files }` (`~`, `{home}` and `{env:NAME|fallback}` expand in `memory.toml`, `{home}` in `agentcfg.toml`) and `project = [...]` (relative paths inside each checkout). `--disabled` (or `enabled = false` in `memory.toml`) disables an agent's instruction files:

```toml
[instructions.gemini-cli]
user    = { dir = "{env:GEMINI_HOME|~/.gemini}", files = ["GEMINI.md"] }
project = ["GEMINI.md"]

[instructions.cursor]
project = [".cursorrules", ".cursor/rules/local.mdc"]
```

Run `agentcfg memory check-store user-instructions` or `agentcfg memory check-store project-instructions` to verify what each placement syncs before syncing.

`[exclude].paths` keeps checkouts out, as it does for memory. Project instruction files sync across `search_roots` checkouts, session-recorded checkouts, and their linked worktrees. Project folders that are not git checkouts do not sync.

## Output

Every command prints five parts in this order. A command that edits an entry prints the entry before and after under Changed:

```text
Changed: Gave skill:datadog-search to Pi in side-project.
  before: (no entry)
  after:  datadog-search = { agents = ["pi"], repos = ["side-project"] }
Effect: skill:datadog-search | Pi x repo:github.com/friend/side-project | config | absent -> enabled.
Unchanged: Claude and Codex. Neither is a target of this edit.
Needs you: Nothing.
Next: Nothing.
```

Exit codes: 0 done, 1 done but needs you, 2 refused (including a plan waiting for `--yes`, and a sync or memory sync skipped because another one holds the lock, which prints one `Sync skipped.` line), 3 conflict. The background hook, watcher and timer always exit 0.

`--json` prints one object with the keys `status` (`applied`, `planned`, `no_change`, `refused` or `conflict`), `changed`, `effect`, `unchanged`, `needs_you`, `next`, `commit` and `pushed`. A skipped sync has status `refused` and adds `skipped` with `reason_code`, `reason` and the holder's `pid`.

## What it never touches

- Permissions, model choices, auth tokens and Pi approvals.
- Agent settings other than skills and MCP servers.
- Git-tracked files outside the policy repo, with one exception. A per-repo choice goes in a git-excluded local file when the agent has one. When the only file the agent reads is tracked (Pi's `.pi/settings.json`, Codex's `.codex/config.toml`, a Pi or Codex project MCP file), agentcfg edits that file in place and marks it with `git update-index --skip-worktree`, so git ignores the change in that worktree. It does this only for a file with no uncommitted changes, in a worktree without sparse checkout, for an agent that trusts the folder, and, for a skill override, only when the repo's copy differs from yours. Once the edit is no longer needed, agentcfg puts the repo's version back and clears the flag. `status` lists each such file, and `agentcfg park` takes the edits out. See [Tracked files agentcfg edits](#tracked-files-agentcfg-edits).
- Anything in a native config file that agentcfg did not write, with one exception: an MCP server entry the policy turns off for every agent reading that file. agentcfg records a hash of each key or block it owns.
- Plugin and package entries, except those a `[plugins]` or `[sources.<alias>]` entry names, those it created for a source, or those it was told to adopt (`adopt = true`).

Secrets are referenced by name in the policy: environment variable names under `env`, and a credential name for `oauth.client_secret`. A literal secret found in a native file is moved to the device's credential store and replaced by its name; a captured client secret is stored as `<SERVER>_CLIENT_SECRET` unless the policy already names one.

The policy syncs between devices and credential stores do not, so each device that runs a server needs its credentials stored once. `secret set <name>` stores one:

```
$ printf '%s' "$TOKEN" | agentcfg secret set WEATHER_TOKEN
```

On a terminal it prompts with echo off instead. The value never goes on a command line: agentcfg reads it from stdin and hands it to the macOS keychain, Linux Secret Service or Windows Credential Manager through stdin too. When no platform store is available, it writes `secrets.toml` in the agentcfg config folder with mode 0600 and says so. It takes only a name that some `[mcp.<name>]` table lists under `env` or `oauth.client_secret`. Replacing a different stored value prints a plan and needs `--yes`, and the output never shows a value. Run `sync` afterward so the servers that read it get it.

## Platforms

macOS, Linux and Windows. Links to skill folders are symlinks. On Windows agentcfg creates a directory symlink with the unprivileged-create flag, falls back to a junction, and keeps the previous state if both fail. The Windows watcher is a scheduled task that relaunches itself; `agentcfg install <repo-url> --no-watch` ends the task, deletes it and stops its node process. Device-specific data lives in `~/.config/agentcfg/device.toml` and is never synced.

## License

MIT
