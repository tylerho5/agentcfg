---
name: managing-agent-config
description: Use when the user asks to add, remove, limit, or explain a skill or MCP server for any coding agent (Claude, Pi, Codex), or asks you to create a new skill. Changes go through the agentcfg CLI, never by editing agent config files.
---

# Managing agent config

`agentcfg` owns every agent's skills and MCP servers on this device. It keeps one policy file, `agentcfg.toml`, in the user's skills repo and writes each agent's own files from it.

Do not edit `~/.claude.json`, `~/.claude/settings.json`, `.mcp.json`, `~/.codex/config.toml`, `~/.pi/agent/mcp-adapter.json`, skill folders under `.claude/skills` or `.agents/skills`, or `agentcfg.toml` by hand. Do not run `claude mcp add` or `pi mcp add`. Run the matching `agentcfg` command instead, then report its output to the user.

## Commands

| The user says | Run |
|---|---|
| "I don't want Discord on Claude" | `agentcfg deny mcp:discord --agent claude` |
| "Give Pi the Discord server in side-project" | `agentcfg give mcp:discord --agent pi --repo side-project` |
| "Discord is for Pi only" | `agentcfg only mcp:discord --agent pi` |
| "Undo the rule that hides pr from Claude" | `agentcfg revoke skill:pr --agent claude` (or `--id <rule-id>`) |
| "Use the org plugin's gh-stack in Claude" | `agentcfg use-plugin skill:org-skills:gh-stack --agent claude` |
| "Make a skill for release checklists" | `agentcfg new release-checklist` |
| "Keep this skill folder I wrote" | `agentcfg adopt <path-to-folder>` |
| "Get rid of the old-deploy skill" | `agentcfg retire old-deploy` |
| "Why does Codex see humanizer here?" | `agentcfg explain skill:humanizer --agent codex` |
| "Is everything in sync?" | `agentcfg status` |

Items are `skill:<name>` or `mcp:<name>`. Scope a rule with `--agent <id>` and `--repo <name>` (repeat for more), or `--to <target>` for a target named in the policy.

## Creating skills

Create every new skill with `agentcfg new <name>`, then write its `SKILL.md` at the path the command prints. It lands in the library and reaches every agent. Do not create skill folders inside an agent's own skills folder.

## Reading results

Each command prints five lines: Changed, Effect, Unchanged, Needs you, Next. Exit code 0 is done, 1 is done but needs the user, 2 is refused, 3 is a conflict. A plan that needs `--yes` exits 2: show the plan to the user and rerun with `--yes` only after they agree. Relay "Needs you" lines to the user as written.
