import { outsideRegion } from "./agents/codex.js";
import { readMcpJson } from "./agents/pi.js";
import type { AgentDef } from "./agents/registry.js";
import type { Checkout } from "./device.js";
import type { External } from "./policy/types.js";
import { runGit } from "./git.js";
import { indexedText } from "./gitindex.js";
import { shippedSkills } from "./render/links.js";
import { MCP_FORMATS } from "./surfaces.js";

// The servers a checkout's tracked project file defines for this agent, as the index has them.
export async function shippedServers(def: AgentDef, co: Checkout): Promise<string[]> {
  const project = def.mcp.project;
  const fmt = MCP_FORMATS[def.mcp.format];
  if (!project || !fmt || !co.identity) return [];
  const names = new Set<string>();
  for (const b of fmt.project === "checkout" ? [co.path] : co.worktrees) {
    let text = await indexedText(b, project);
    if (text === undefined) {
      const r = await runGit(b, ["--literal-pathspecs", "show", `:${project}`]).catch(() => null);
      text = r?.status === 0 ? r.stdout : null;
    }
    if (text === null) continue;
    try {
      for (const n of fmt.kind === "codex" ? outsideRegion(text) : Object.keys(readMcpJson(text))) names.add(n);
    } catch {
      continue;
    }
  }
  return [...names];
}

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

// The skill and MCP items a repo ships for one agent: read from its checkouts on this device, as the planners read
// them, or from what a device recorded for the repo when no checkout of it is here.
export async function shipsFor(
  def: AgentDef, agent: string, repo: string, checkouts: Checkout[], recorded: Record<string, Readonly<External>>,
): Promise<Set<string>> {
  const here = checkouts.filter((c) => c.identity && same(c.identity, repo));
  if (here.length) {
    const servers = (await Promise.all(here.map((c) => shippedServers(def, c)))).flat();
    return new Set([
      ...shippedSkills(def, here.flatMap((c) => c.worktrees)).map((s) => `skill:${s}`),
      ...servers.map((n) => `mcp:${n}`),
    ]);
  }
  const out = new Set<string>();
  for (const [k, e] of Object.entries(recorded)) {
    const id = /^repo-(?:skills|mcp):(.+)$/.exec(k)?.[1];
    if (id && same(id, repo) && e.agents.includes(agent)) for (const i of e.provides) out.add(i);
  }
  return out;
}
