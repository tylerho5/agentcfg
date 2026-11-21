import { ruleId } from "./edit.js";
import { expandItems, explain } from "./resolve.js";
import { BUILTIN_AGENT_IDS, type Policy, type Rule, type Target } from "./types.js";

export interface PrunedItem {
  id: string;
  item: string;
  rule: Rule;
}

type CellState = "on" | "off" | "unset";

const FRESH = "\u0001";

function cellState(p: Policy, item: string, agent: string, repo: string | null): CellState {
  const e = explain(p, item, agent, repo);
  if (e.visible) return "on";
  return e.decidedBy.length ? "off" : "unset";
}

const targetsOf = (p: Policy): Target[] => [
  ...Object.values(p.targets),
  ...p.rules.flatMap((r) => (typeof r.to === "string" ? [] : [r.to])),
];

// One sample cell per agent and repo pattern combination that a rule target can tell apart.
function sampleCells(p: Policy): { agent: string; repo: string | null }[] {
  const targets = targetsOf(p);
  const agents = [...new Set([...BUILTIN_AGENT_IDS, ...Object.keys(p.agents), ...targets.flatMap((t) => t.agents ?? []), `${FRESH}agent`])];
  const patterns = [...new Set(targets.flatMap((t) => (t.repos === undefined ? [] : [t.repos].flat())))].filter((r) => r !== "*");
  const globs = patterns.filter((r) => r.includes("*"));
  const fill = (glob: string, inner: string) => glob.replace(/\*/g, inner);
  const repos = [
    null,
    `${FRESH}repo`,
    ...patterns.filter((r) => !r.includes("*")),
    ...globs.map((g) => fill(g, FRESH)),
    ...globs.flatMap((g) => globs.filter((h) => h !== g).map((h) => fill(g, fill(h, FRESH)))),
  ];
  return agents.flatMap((agent) => repos.map((repo) => ({ agent, repo })));
}

const without = (p: Policy, index: number, item: string): Policy => {
  const rules = p.rules.flatMap((r, i) => {
    if (i !== index) return [r];
    const items = r.items.filter((x) => x !== item);
    return items.length ? [{ ...r, items }] : [];
  });
  return { ...p, rules };
};

// Retired skills keep their rules so a skill brought back is placed as before, so judge them as live.
const unretired = (p: Policy): Policy => ({
  ...p,
  skills: Object.fromEntries(Object.entries(p.skills).map(([k, v]) => [k, v.lifecycle === "retired" ? { ...v, lifecycle: undefined } : v])),
});

// Rule items whose removal changes no agent's selection anywhere, oldest rule first so a later restatement survives.
export function redundantRuleItems(policy: Policy, keep?: string): PrunedItem[] {
  const p = unretired(policy);
  const cells = sampleCells(p);
  const out: PrunedItem[] = [];
  let cur = p;
  for (let i = 0; i < cur.rules.length; i++) {
    const rule = cur.rules[i]!;
    const id = rule.id ?? ruleId(rule);
    if (id === keep || rule.verb === "use_plugin") continue;
    for (const item of [...rule.items]) {
      const next = without(cur, i, item);
      const affected = expandItems(cur, [item]);
      const same = affected.every((x) => cells.every((c) => cellState(cur, x, c.agent, c.repo) === cellState(next, x, c.agent, c.repo)));
      if (!same) continue;
      out.push({ id, item, rule });
      const emptied = next.rules.length < cur.rules.length;
      cur = next;
      if (emptied) {
        i--;
        break;
      }
    }
  }
  return out;
}
