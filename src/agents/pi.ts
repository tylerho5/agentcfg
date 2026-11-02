import { envDir, type AgentDef, type Env } from "./registry.js";

export const pi = (env: Env): AgentDef => {
  const dir = envDir(env, "PI_CODING_AGENT_DIR", "~/.pi/agent");
  return {
    id: "pi",
    skillRoots: {
      user: [
        { path: "~/.agents/skills", kind: "family" },
        { path: `${dir}/skills`, kind: "specific" },
      ],
      project: [
        { path: ".agents/skills", kind: "family" },
        { path: ".pi/skills", kind: "specific" },
      ],
    },
    mcp: { user: `${dir}/mcp-adapter.json`, project: ".pi/mcp-adapter.json", format: "pi-adapter" },
    hideRepoCopy: { kind: "pi-settings-filter", file: ".pi/settings.json", key: "skills", match: "folder" },
    manualOnly: { kind: "frontmatter", key: "disable-model-invocation", value: "true" },
    loadsSkillsBeforeSessionHook: true,
    requiresProjectTrust: true,
    hook: { kind: "pi-extension", guarded: true },
  };
};
