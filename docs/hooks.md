# Hooks

A hook is a script you write once, in the skills repo, that enplace delivers to every agent on every device. The first use is a notice after a tool call that GitHub has an incident, so the agent stops debugging its own work. A hook has an `[hook.<name>]` entry, and its script lives in `hooks/<name>/` in the skills repo. The `hooks/` folder is not a skill folder, and an edit to a script there commits like an edit to a skill.

```toml
[hook.github-outage]
event   = "after_tool"
tools   = ["shell", "mcp"]             # optional; omitted means every tool
command = "node"
args    = ["{library}/hooks/github-outage/hook.mjs"]
timeout = 10                           # seconds; the default is 10
agents  = ["claude", "codex", "pi", "antigravity"]
```

`agents` takes the same forms as for any entry, and `give`, `deny`, `only`, `revoke`, `explain`, `matrix` and `status` work on `hook:<name>`. A hook reaches user scope only, because each agent reads hooks from its user-level file. A `repos` key that names a repo is a policy error (`hook_repo_scope`); `repos = ["user"]` and `repos = "all"` are fine. `{library}` is the device's skills repo, so one entry serves both machines; `{home}` and a leading `~` are the home folder. `command = "node"` runs the node that runs enplace.

## What a hook script sees

The script gets one JSON object on stdin, the same for every agent:

```json
{ "event": "after_tool", "agent": "codex", "session": "…", "tool": "shell", "tool_name": "Bash",
  "command": "gh api …", "failed": true, "output": "…" }
```

`tool` is `shell`, `mcp` or the agent's own tool name, and `tool_name` is always the agent's. `command` is set only for a shell tool. `failed` is `true`, `false` or `null` when the agent does not say. `output` is the tool's text, cut to 8 KB. Whatever the script prints to stdout is shown to the model. Empty output, a non-zero exit and a timeout show nothing, and a hook never fails the tool call.

## Per agent

| Agent | File enplace edits | After-tool event | Shell tool | How the text reaches the model |
|---|---|---|---|---|
| Claude Code | `settings.json` in `CLAUDE_CONFIG_DIR` | `PostToolUse` and `PostToolUseFailure` | `Bash`, `PowerShell` | `additionalContext` in the hook's JSON reply |
| Codex | `hooks.json` in `CODEX_HOME` | `PostToolUse`, which also fires on a non-zero exit; `failed` is `null` | `Bash` | the same reply |
| Antigravity | `~/.gemini/config/hooks.json`, one member named `enplace-hook-<name>` | `PostToolUse` | `run_command` | `overwriteResult`, the tool's result followed by the text. It has no MCP tool names, so a hook limited to `mcp` is not written there |
| Pi | `extensions/enplace-hook-<name>.js` in the Pi agent folder | `tool_result` | `bash` | the extension adds a text part to the result |

Claude, Codex and Antigravity run `dist/hook-run.js <agent> <name> -- <command> <args>`. It reads the agent's payload, filters on `tools` again, runs your command with the canonical input and the timeout, and prints the agent's reply. It imports only node modules, so a tool call pays for one bare node start. Pi has no command hooks, so enplace generates a small extension that builds the same input in process and spawns your command. The extension never throws at load, imports only `node:` modules, and carries a `// Written by enplace` header.

## Ownership

enplace touches only its own entries. In Claude and Codex an entry is a group whose command runs `hook-run.js <agent> <name>`, or whose hash is recorded in the ownership state; other groups, and other handlers in a shared group, stay. Antigravity's member and Pi's file are named after the hook. A hook that leaves an agent's reach, or is revoked, has its entries removed at the next full sync, and empty event lists and an empty `hooks` object are removed with them. A Pi file you edited is left alone and reported as `agent_hook_failed`, as is a tracked or unparseable file. Hooks are written only by a full sync.

## Codex trust

Codex runs a hook from `hooks.json` only after you trust it in `/hooks`. It keeps that decision in `config.toml`, as `[hooks.state."<hooks.json path>:post_tool_use:<group>:<handler>"]` with a `trusted_hash` of the hook's normalized form. enplace records the same entry for the hooks it owns, in a `hook-trust` part of its region of `config.toml`, so a hook it writes runs without a visit to `/hooks`. The hash follows Codex 0.174's rule, which enplace checked against Codex's own listing; a Codex that changes the rule shows the hook as modified until you trust it in `/hooks`. The entry is keyed by position, so enplace rewrites it when a hook of yours moves ahead of it. When `config.toml` already holds a decision for that entry with a different hash, enplace leaves it and reports `codex_hook_untrusted` with the step: open `/hooks` in Codex and trust the hook.
