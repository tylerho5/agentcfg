# Memory and instruction files

Memory sync copies agents' per-project memory and untracked instruction files (`CLAUDE.md`, `AGENTS.md`, their local and override files, and `GEMINI.md`) between devices through the memory git repo. Claude Code memory and those instruction files require no extra setup.

Never edit or delete files inside the memory repo clone directly.

| Goal | Command or action |
|---|---|
| Join this device to the memory repo | `agentcfg memory install <memory-repo-url>` (run after `agentcfg install`) |
| Run one memory sync pass or check status | `agentcfg memory sync`; `agentcfg memory status` |
| List conflict copies | `agentcfg memory conflicts list` |
| Diff a conflict copy against its live file | `agentcfg memory conflicts show <path>` |
| Settle a conflict copy across devices | `agentcfg memory conflicts resolve <path> --keep live` or `--keep copy` or `--from <merged-file>` (`-` reads stdin) |
| Delete one synced file everywhere | `agentcfg memory rm <store>/<key>/<file>` (find `<key>` via `memory status`) |
| Delete a whole project's synced memory everywhere | `agentcfg memory rm <store>/<key>` **(plan)** |
| Register another agent's instruction files (`.cursorrules`, `GEMINI.md`) | `agentcfg memory instructions add <id> [--user-dir <dir> --user-file <file>] [--project-file <file>] [--disabled]` |
| List or remove registered instruction specs | `agentcfg memory instructions list`; `agentcfg memory instructions remove <id>` |
| Verify which instruction files will sync | `agentcfg memory check-store user-instructions`; `agentcfg memory check-store project-instructions` |
| Exclude a project from memory and instruction sync | Add its path glob to `[exclude].paths` in `memory.toml` |

To connect another agent's memory store via a `[stores.<id>]` spec in `memory.toml`, read [memory-stores.md](memory-stores.md).
