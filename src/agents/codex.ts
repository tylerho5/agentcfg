import { envDir, type AgentDef, type Env } from "./registry.js";

export const codex = (env: Env): AgentDef => {
  const dir = envDir(env, "CODEX_HOME", "~/.codex");
  return {
    id: "codex",
    skillRoots: {
      user: [
        { path: "~/.agents/skills", kind: "family" },
        { path: `${dir}/skills`, kind: "specific" },
      ],
      project: [{ path: ".agents/skills", kind: "family" }],
    },
    mcp: { user: `${dir}/config.toml`, project: ".codex/config.toml", format: "codex-toml" },
    hideRepoCopy: { kind: "codex-skills-config", file: `${dir}/config.toml`, key: "skills.config", match: "skill-md-path" },
    manualOnly: { kind: "yaml", file: "agents/openai.yaml", key: "policy.allow_implicit_invocation", value: "false" },
    loadsSkillsBeforeSessionHook: true,
    requiresProjectTrust: false,
    hook: { kind: "codex-hook" },
  };
};
