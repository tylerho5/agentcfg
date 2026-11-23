import { describe, expect, it } from "vitest";
import { setReach } from "../../src/policy/edit.js";
import { parsePolicy } from "../../src/policy/parse.js";
import { deny, give, only, reaches, scopeHolds, type Target } from "../../src/policy/reach.js";
import type { Reach } from "../../src/policy/types.js";

// Every give, deny and only must leave exactly R ∪ T, R ∖ T and R ∩ T, checked cell by cell
// after the new reach is written and parsed again, as the commands do.
const GROUPS = '[groups]\ninitech = ["github.com/initech/*"]\nmix = ["github.com/initech/legacy", "github.com/o/y"]\n';
const AGENTS = ["claude", "codex", "pi"];
const SCOPES: (string | null)[] = [null, "github.com/initech/api", "github.com/initech/legacy", "github.com/initech/x", "github.com/o/y", "github.com/o/z"];

const REPO_FORMS: [string, string | null][] = [
  ["all", null],
  ["list", '["github.com/initech/api", "user"]'],
  ["list of a glob", '["github.com/initech/*"]'],
  ["list of a group", '["mix"]'],
  ["in", '{ in = ["github.com/initech/x", "github.com/o/y"] }'],
  ["except", '{ except = ["github.com/initech/legacy"] }'],
  ["except user", '{ except = ["user", "github.com/o/y"] }'],
  ["in and except", '{ in = ["github.com/initech/*", "user"], except = ["github.com/initech/legacy"] }'],
  ["in a group except a glob", '{ in = ["mix", "github.com/o/z"], except = ["github.com/o/*"] }'],
];
const AGENT_FORMS: [string, string | null][] = [
  ["every agent", null],
  ["claude", '["claude"]'],
  ["all but codex", '{ except = ["codex"] }'],
];

const entry = (agents: string | null, repos: string | null) =>
  [agents && `agents = ${agents}`, repos && `repos = ${repos}`].filter(Boolean).join(", ");

const STARTS: [string, string][] = [
  ...AGENT_FORMS.flatMap(([an, a]) => REPO_FORMS.map(([rn, r]): [string, string] => [`${an}, ${rn}`, `x = { ${entry(a, r)} }`])),
  ["two rectangles", 'x = { on = [{ agents = ["claude"], repos = { except = ["github.com/initech/legacy"] } }, { agents = ["pi"], repos = ["initech"] }] }'],
];

const REPO_TARGETS: [string, string[] | null][] = [
  ["everywhere", null],
  ["an exact repo", ["github.com/initech/api"]],
  ["an excepted repo", ["github.com/initech/legacy"]],
  ["a glob", ["github.com/initech/*"]],
  ["a group", ["initech"]],
  ["a mixed group", ["mix"]],
  ["user scope", ["user"]],
];
const AGENT_TARGETS: [string, string[] | null][] = [
  ["every agent", null],
  ["claude", ["claude"]],
  ["codex and pi", ["codex", "pi"]],
];

const parse = (text: string) => {
  const { policy, errors } = parsePolicy(text, ["x"]);
  expect(errors).toEqual([]);
  return policy;
};

const inTarget = (groups: Record<string, string[]>, t: Target, agent: string, scope: string | null) =>
  (t.agents === null || t.agents.includes(agent)) && (t.repos === null || t.repos.some((tok) => scopeHolds(groups, tok, scope)));

const cells = (fn: (agent: string, scope: string | null) => boolean) =>
  AGENTS.flatMap((a) => SCOPES.map((s) => `${a}@${s ?? "user"}=${fn(a, s) ? 1 : 0}`));

const OPS = {
  give: (r: boolean, t: boolean) => r || t,
  deny: (r: boolean, t: boolean) => r && !t,
  only: (r: boolean, t: boolean) => r && t,
};
const EDITS = { give, deny, only };

const cases = STARTS.flatMap(([sn, start]) =>
  AGENT_TARGETS.flatMap(([an, agents]) =>
    REPO_TARGETS.flatMap(([rn, repos]) =>
      (Object.keys(OPS) as (keyof typeof OPS)[]).map((verb): [string, string, keyof typeof OPS, Target] => [
        `${verb} ${an} in ${rn} from ${sn}`, start, verb, { agents, repos },
      ]))));

describe("give, deny and only over a grid of agents and scopes", () => {
  it.each(cases)("%s", (_n, start, verb, target) => {
    const text = `${GROUPS}[skills]\n${start}\n`;
    const before = parse(text);
    const r = before.reach["skill:x"]!;
    const next: Reach = EDITS[verb](r, target, before.groups);
    const after = parse(setReach(text, "skill:x", next)).reach["skill:x"]!;
    const want = cells((a, s) => OPS[verb](reaches(before.groups, r, a, s), inTarget(before.groups, target, a, s)));
    expect(cells((a, s) => reaches(before.groups, after, a, s))).toEqual(want);
  });

  it("covers every start, target and verb", () => {
    expect(cases.length).toBe(STARTS.length * AGENT_TARGETS.length * REPO_TARGETS.length * 3);
  });
});
