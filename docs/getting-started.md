# Getting started

`agentcfg` requires Node 20 or later. It runs on macOS, Linux, and Windows.

## Install on a device

Install the CLI globally and connect it to the git repo that holds your skills and `agentcfg.toml`:

```sh
npm i -g agentcfg
agentcfg install <repo-url>
```

`install` (alias `install-device`) clones `<repo-url>`, writes `~/.config/agentcfg/device.toml`, adds the bundled `managing-agent-config` skill to the library if it is absent, and runs a first sync.

## Import existing machine config

If this device already has skills and MCP servers configured inside your agents, preview a generated `agentcfg.toml` and write it once it looks right:

```sh
agentcfg import
agentcfg import --yes
```

`import` prints a plan without writing until you pass `--yes`. Review the generated `agentcfg.toml`, commit and push it in your skills repo, and run `agentcfg sync`. Pass `--yes --force` to replace an existing `agentcfg.toml`.

## Turn on background triggers

Nothing runs in the background unless you opt in. Pass any combination of trigger flags to `agentcfg install`:

| Flag | Adds |
|---|---|
| `--timer` | A sync every 20 minutes |
| `--watch` | The watcher, which syncs after a config or skill edit and soon after another device pushes |
| `--git-hooks` | `post-checkout` and `post-merge` hooks in checkouts under `search_roots` |
| `--serve` | The [dashboard server](dashboard.md), started at login and restarted when it exits |

To remove a trigger later, rerun `install` with `--no-timer`, `--no-watch`, `--no-git-hooks`, or `--no-serve`.

Your choices are stored in the `[triggers]` table of `~/.config/agentcfg/device.toml`, so rerunning `install` without flags preserves them. A `device.toml` created before `[triggers]` existed counts as timer, watch, and git hooks enabled. See [Sync and triggers](sync-and-triggers.md) for how each trigger behaves.

## Pin agent home directories

Each command reads the device's agent homes rather than environment variables inherited from the caller's shell. A second Claude account running with its own `CLAUDE_CONFIG_DIR`, for example, can trigger a sync without reading or writing that second account's files.

Agents use their default homes (`~/.claude`, `~/.codex`, `~/.pi/agent`) unless the `[homes]` table in `~/.config/agentcfg/device.toml` points elsewhere:

```toml
[homes]
claude = "~/.claude-work"   # sets CLAUDE_CONFIG_DIR; codex sets CODEX_HOME, pi sets PI_CODING_AGENT_DIR
```

## Build and install from a checkout

To install from a local git checkout instead of npm, build a versioned tarball and install it:

```sh
npm run package
npm i -g ./agentcfg-<version>.tgz
```

The version in `package.json` is the release version. A build from any commit without the matching `v<version>` tag gets `<version>-dev.<commit count>.g<short sha>`, so every commit counts as a distinct version to npm and to the bundled `managing-agent-config` skill refresh check. Run `agentcfg --version` to print the installed version.
