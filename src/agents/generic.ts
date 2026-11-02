import type { AgentDef } from "./registry.js";

export const generic = (): AgentDef => ({
  id: "generic",
  skillRoots: {
    user: [{ path: "~/.agents/skills", kind: "family" }],
    project: [{ path: ".agents/skills", kind: "family" }],
  },
  mcp: { project: ".mcp.json", format: "mcp-json" },
  loadsSkillsBeforeSessionHook: false,
  requiresProjectTrust: false,
});
