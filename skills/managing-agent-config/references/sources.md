# Upstream skill sources

A source is an upstream git repo of skills pinned to a commit in `agentcfg.toml`. `flat` mode links its skill folders into each agent's skills directory. `native` mode installs it through the agent's plugin or package mechanism (Claude Code, Codex, Pi) so hooks keep working.

| Goal | Command |
|---|---|
| Add a source for every agent | `agentcfg source add <alias> <repo-url> [--ref <branch>] [--path <dir>] [--pick <skill>] [--mode <agent=mode>] [--native <agent=id>] [--adopt] [--follow]` |
| Inspect upstream changes since the pin | `agentcfg source diff <alias>` |
| Move the pin to branch head | `agentcfg source update <alias>` |
| Roll back the pin (also stops following) | `agentcfg source update <alias> --to <sha>` |
| Follow branch head on every sync | `agentcfg source update <alias> --follow` **(plan; upgrade `agentcfg` on every device to a build that supports `follow` first)** |
| Stop following while keeping the current pin | `agentcfg source update <alias> --no-follow` |
| Turn a source on or off for every agent | `agentcfg source on <alias>`; `agentcfg source off <alias>` **(plan)** |
| Narrow or deny reach for specific agents or repos | `give`, `only`, or `deny` on `source:<alias>` |
| Exclude one skill from a flat source | `agentcfg deny skill:<name>` with no `--agent` or `--repo` flags |
| Change delivery mode for one agent | `agentcfg source mode <alias> --mode codex=native [--native codex=<plugin-id> --adopt]` **(plan)** |
| Remove a source and its entry | `agentcfg source remove <alias>` |
