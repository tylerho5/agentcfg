import { readFile } from "node:fs/promises";
import { commandMissing, type Runner } from "../exec.js";
import { hashes, type Hashes, type Servers } from "./mcpserver.js";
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
export function readClaudeMcp(text: string, project: string | null): Servers {
  const doc = JSON.parse(text) as { mcpServers?: object; projects?: Record<string, { mcpServers?: object }> };
  return ((project === null ? doc.mcpServers : doc.projects?.[project]?.mcpServers) ?? {}) as Servers;
}

export async function claudeCurrent(config: string, project: string | null, owned: Hashes): Promise<Hashes> {
  try {
    return hashes(readClaudeMcp(await readFile(config, "utf8"), project));
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "ENOENT" ? {} : owned;
  }
}

export interface ClaudeOps {
  scope: "user" | "local";
  cwd: string | null;
  desired: Servers;
  set: string[];
  remove: string[];
  present: string[];
}

export interface ClaudeOutcome {
  set: string[];
  remove: string[];
  collide: string[];
  failed: string[];
  missing: boolean;
}

// Never edits ~/.claude.json: Claude rewrites it while sessions run.
export async function runClaudeMcp(run: Runner, ops: ClaudeOps): Promise<ClaudeOutcome> {
  const out: ClaudeOutcome = { set: [], remove: [], collide: [], failed: [], missing: false };
  const claude = (args: string[]) => run("claude", ["mcp", ...args], ops.cwd ? { cwd: ops.cwd } : {});
  const sc = ["-s", ops.scope];
  try {
    for (const n of ops.remove) {
      if ((await claude(["remove", ...sc, n])).status === 0) out.remove.push(n);
      else out.failed.push(n);
    }
    for (const n of ops.set) {
      if (ops.present.includes(n) && (await claude(["remove", ...sc, n])).status !== 0) {
        out.failed.push(n);
        continue;
      }
      const res = await claude(["add-json", ...sc, n, JSON.stringify(ops.desired[n])]);
      if (res.status === 0) out.set.push(n);
      else if (/already exists/i.test(res.stderr)) out.collide.push(n);
      else out.failed.push(n);
    }
  } catch (e) {
    if (!commandMissing(e)) throw e;
    out.missing = true;
  }
  return out;
}
