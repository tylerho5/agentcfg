import type { AgentDef } from "./registry.js";

// Antigravity CLI (agy). It has no config-dir override and does not read ~/.agents/skills, so user skills go in its own folder.
const DIR = "~/.gemini/config";

export const antigravity = (): AgentDef => ({
  id: "antigravity",
  skillRoots: {
    user: [{ path: `${DIR}/skills`, kind: "family" }],
    project: [{ path: ".agents/skills", kind: "family" }],
  },
  mcp: { user: `${DIR}/mcp_config.json`, format: "antigravity-json" },
  reload: "session",
  loadsSkillsBeforeSessionHook: true,
  requiresProjectTrust: false,
  managedHooks: { dialect: "antigravity", path: `${DIR}/hooks.json` },
  hook: { kind: "antigravity-hook", file: `${DIR}/hooks.json` },
  instructions: {
    user: { dir: "~/.gemini", files: ["GEMINI.md", "AGENTS.md"] },
    project: ["GEMINI.md", "AGENTS.md"],
  },
});
