# Upstream skill sources

A source is an upstream git repo of skills pinned to a commit in `enplace.toml`. `flat` mode links its skill folders into each agent's skills directory. `native` mode installs it through the agent's plugin or package mechanism (Claude Code, Codex, Pi) so hooks keep working.

| Goal | Command |
|---|---|
| Add a source for every agent | `enplace source add <alias> <repo-url> [--ref <branch>] [--path <dir>] [--pick <skill>] [--mode <agent=mode>] [--native <agent=id>] [--adopt] [--follow]` |
| Inspect upstream changes since the pin | `enplace source diff <alias>` |
| Move the pin to branch head | `enplace source update <alias>` |
| Roll back the pin (also stops following) | `enplace source update <alias> --to <sha>` |
| Follow branch head on every sync | `enplace source update <alias> --follow` **(plan; upgrade `enplace` on every device to a build that supports `follow` first)** |
| Stop following while keeping the current pin | `enplace source update <alias> --no-follow` |
| Turn a source on or off for every agent | `enplace source on <alias>`; `enplace source off <alias>` **(plan)** |
| Narrow or deny reach for specific agents or repos | `give`, `only`, or `deny` on `source:<alias>` |
| Exclude one skill from a flat source | `enplace deny skill:<name>` with no `--agent` or `--repo` flags |
| Change delivery mode for one agent | `enplace source mode <alias> --mode codex=native [--native codex=<plugin-id> --adopt]` **(plan)** |
| Remove a source and its entry | `enplace source remove <alias>` |
