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

// Read-only: Claude rewrites ~/.claude.json while it runs, so writes go through `claude mcp`.
export function readClaudeMcp(text: string, project: string | null): Record<string, Record<string, unknown>> {
  const doc = JSON.parse(text) as { mcpServers?: object; projects?: Record<string, { mcpServers?: object }> };
  return ((project === null ? doc.mcpServers : doc.projects?.[project]?.mcpServers) ?? {}) as Record<string, Record<string, unknown>>;
}
