import { readFileSync } from "node:fs";
import { isAbsolute } from "node:path";
import { codexTrusted } from "./agents/codex.js";
import { projectTrusted, type AgentDef, type Env } from "./agents/registry.js";
import { expandHome, type Checkout } from "./device.js";
import type { Overlay, Unread } from "./overlay.js";

// The checkout-relative files the agent reads that a planner may edit under an overlay.
const projectFiles = (def: AgentDef): string[] =>
  [def.mcp.project, def.hideRepoCopy?.file, def.skillHide?.file, def.mcpHide?.file, def.mcpjsonHide?.file, def.pluginToggle?.checkout]
    .filter((f): f is string => !!f && !f.startsWith("~") && !isAbsolute(f));

const readText = (p: string) => {
  try {
    return readFileSync(expandHome(p), "utf8");
  } catch {
    return "";
  }
};

// The same answer the planners give their overlay gate, so settle never takes out an edit a planner would write.
function trusts(def: AgentDef, wt: string, co: Checkout | undefined, env: Env): boolean {
  if (def.mcp.format === "codex-toml") return codexTrusted(readText(def.mcp.user ?? ""), co?.path ?? wt);
  return !def.requiresProjectTrust || projectTrusted(def, wt, env);
}

// Why an overlay in a scanned checkout must go even while it holds entries: no agent in the policy reads the
// file, or every agent that reads it distrusts the worktree, so no planner reaches the file to update it.
export const unreadOverlay = (registry: Record<string, AgentDef>, agents: string[], checkouts: Checkout[], env: Env) =>
  (rec: Overlay): Unread | null => {
    const readers = agents.filter((a) => projectFiles(registry[a]!).includes(rec.rel));
    if (!readers.length) return { why: "agent" };
    const co = checkouts.find((c) => c.worktrees.includes(rec.worktree));
    return readers.some((a) => trusts(registry[a]!, rec.worktree, co, env)) ? null : { why: "trust", agents: readers };
  };
