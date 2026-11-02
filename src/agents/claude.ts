import { envDir, type AgentDef, type Env } from "./registry.js";

export const claude = (env: Env): AgentDef => ({
  id: "claude",
  skillRoots: {
    user: [{ path: `${envDir(env, "CLAUDE_CONFIG_DIR", "~/.claude")}/skills`, kind: "family" }],
    project: [{ path: ".claude/skills", kind: "family" }],
  },
  mcp: { user: `${envDir(env, "CLAUDE_CONFIG_DIR", "~")}/.claude.json`, project: ".mcp.json", format: "claude" },
  manualOnly: { kind: "frontmatter", key: "disable-model-invocation", value: "true" },
  pluginOverride: { file: ".claude/settings.local.json", key: "skillOverrides" },
  loadsSkillsBeforeSessionHook: true,
  requiresProjectTrust: false,
  hook: { kind: "claude-session-start" },
});
