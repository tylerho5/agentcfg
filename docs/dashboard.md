# The dashboard

`agentcfg ui` opens a browser dashboard served by this device or by a designated hub device. You can inspect and toggle what reaches each agent per scope, review and update upstream sources, and check config and memory sync health across your devices.

## How dashboard changes execute

Every change in the dashboard runs the same underlying command as the CLI, then commits and pushes.

- Narrow changes that the CLI applies immediately (such as a single toggle or **Sync now**) apply right away.
- Changes that require `--yes` open a plan dialog first. The plan comes from `--dry-run`, which writes nothing to `agentcfg.toml`, the skills repo, or agent config (a source preview is the sole exception, since it may fetch into the local source cache to resolve the commit it displays).
- A plan can be applied only once, within five minutes, using the plan id issued for that exact command.
- When you confirm, the server pulls the skills repo, resolves any source commit, and compares the fresh plan against the reviewed one: the effects, the policy definition of every source, server, skill, or plugin touched by the change (such as a source's pin and delivery modes or a server's command and URL), and every `[agents.<name>]` table (such as MCP file paths or agent inheritance).
- If anything in that scope changed in the meantime, the server writes nothing and displays the updated plan for confirmation. Unrelated policy edits do not block confirmation, whereas any `[agents.<name>]` edit does because it governs where writes land. Because the pull happens before the comparison, the skills repo can advance even if the change is refused or becomes a no-op.

The header bar shows a health chip (counting `Needs you` items from `status` and memory sync; clicking opens **Health**) and **Sync now** (runs `agentcfg sync` on the hub). Each change outcome stays above the active view until dismissed, showing what changed, the before and after entries, any `Needs you` items, and whether the commit pushed.

## Views

### Health

The default view when the dashboard opens:

- **Top summary.** Three figures, one per line: last good hub sync, last memory push, and pending conflict copies. A figure turns amber with `!` when a matching `Needs you` item exists (for example a sync older than an hour).
- **14-day charts.** Two charts built from the hub's journal:
  - Daily sync runs: succeeded vs failed (a failed pull, commit, or render, a refused push, or an unreadable or invalid policy), with refused pushes plotted in their own series. Journal entries predating stage tracking count by pull result alone.
  - Daily memory passes that moved commits: pushed or pulled commits, failed passes, and conflict copies.
- **Needs you.** Combined items from `agentcfg status` and memory sync. Commands render as copyable code blocks, and actionable items link to the view that resolves them (such as a behind source linking to **Sources**). Formatting notices (such as a file out of `fmt` order) appear on a separate Notes line below the list.
- **Devices.** Each device's latest `memory from <device>` commit timestamp (recorded before push) and its observed plugins and connectors. Because no record tracks when another device pulled a policy commit, the table omits a "pulled" column.
- **Memory stores.** Store states, folder counts, held projects, and unresolved folders. An unreadable memory repo appears under `Needs you`.
- **Recent activity.** Entries from `agentcfg log`, hiding routine commit-only memory passes unless you opt in.

Memory stays read-only in the dashboard. The UI displays counts, store ids, device names, and timestamps, never file names or contents. Settling a conflict copy stays on the hub CLI with `agentcfg memory conflicts list` and `resolve`. Memory sync runs through the hub's watcher; when `--watch` is off, memory syncs only on manual `agentcfg memory sync` runs and **Health** notes that.

### Reach

Displays every item by agent for user scope or a selected project, with interactive toggles. Use **Open path...** to inspect a checkout outside `search_roots`. Click any item to see why each agent has or lacks it.

| Cell | Meaning |
|---|---|
| `[x] on` | Enabled by policy |
| `[ ] off` | Disabled by policy |
| `[r] repo` | Agent uses the repo's own copy (`--repo-copy`) |
| `·` | Unmanaged (no policy entry) |
| `[p] plugin` | Delivered by an active plugin |
| `n/a` | No device has this plugin installed for this agent |
| `[~] on` (faded) | Unmanaged plugin left as installed |
| `R` badge | Read-only cell on this device |
| `T` badge | Controlled through a tracked project file |

Hover a cell for its reason, or click it to show the explanation above the grid. The legend below the grid includes only states currently visible. **All on** and **All off** toggle every applicable agent in a row while skipping `n/a` cells; partially enabled rows display a count.

In a repo that ships an item, clicking a cell cycles `on` (override), `repo` (subscribe), and `off` (disable), running `give`, `give --repo-copy`, and `deny`. An item that only repos ship cycles `repo` and `off`. When another device has a `devices/<device>.toml` record, a menu above the grid shows its recorded inventory read-only.

### Sources

Lists every `[sources.<alias>]` entry with how far its pin trails the last fetched head, branch name, pin SHA, follow state, reach, and skills (marking skills changed upstream).

- **Check upstream** (or **Inspect diff** when behind) runs `source diff` and renders commits, per-skill patches, and files changed outside `skills_path`.
- **Update to `<branch>`** / **Update pin**, **Follow** / **Stop following**, and **Turn on** / **Turn off** run `source update` and `source on` or `off`.

## Serving to other devices

Designate one device as the hub in `agentcfg.toml` (a hub setup fits an always-on machine well, though one is not required):

```toml
[dashboard]
hub = "desk"
url = "http://desk.tail1234.ts.net:47811"
```

- `url` is the address other devices open (such as a Tailscale MagicDNS name or LAN address), and its port is the listening port on the hub.
- On the hub, `agentcfg serve` listens on all interfaces at that port (`--host` binds to one address; `--port` overrides the port). Run `agentcfg install <repo-url> --serve` on the hub to keep it running in the background.
- On every other device, `agentcfg serve` listens on `127.0.0.1:47811` only, and `agentcfg ui` opens the hub's `url`.
- Changes submitted to the hub dashboard are written and pushed from the hub; other devices pick them up on their next sync.

### Device tokens and network trust

Every API request requires a bearer token, including loopback requests.

- Each device generates its own token at `~/.config/agentcfg/dashboard.token` on first use and never commits it.
- Once `[dashboard]` names a hub, each device's sync writes a SHA-256 hash of its token to `devices/<device>.dashboard-token`. The hub accepts any token whose hash it has pulled.
- Run `agentcfg ui --print` on any device to print a hub link containing that device's token. The browser stores the token after the first visit.
- To revoke a device, delete its `devices/<device>.dashboard-token` file and commit.
- Because anyone holding a token can modify policy and the server speaks plain HTTP, keep tokens on your own devices and serve the hub only over a trusted network such as a tailnet.
