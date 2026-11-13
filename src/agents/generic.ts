import type { AgentDef } from "./registry.js";

export const generic = (): AgentDef => ({
  id: "generic",
  skillRoots: {
    user: [{ path: "~/.agents/skills", kind: "family" }],
    project: [{ path: ".agents/skills", kind: "family" }],
  },
  mcp: { project: ".mcp.json", format: "mcp-json" },
  reload: "session",
  loadsSkillsBeforeSessionHook: false,
  requiresProjectTrust: false,
  instructions: { project: ["AGENTS.md"] },
});
