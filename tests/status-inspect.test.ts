import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { run } from "../src/cli.js";
import { BASE_POLICY, setupCli, type Fixture } from "./helpers/cli-fixture.js";

let fx: Fixture;
const cmd = (...argv: string[]) => run(argv, fx.deps);
type Json = {
  status: string; effect: { item: string; agent: string; scope: string; layer: string; before: string; after: string }[];
  unchanged: { items: string[]; reason_code: string; reason: string }[]; needs_you: { reason_code: string; action: string }[];
};
const json = (text: string) => JSON.parse(text) as Json;

afterEach(() => fx?.restore());

const EVERYWHERE_SERVER = BASE_POLICY.replace('agents  = ["pi"]\nrepos   = ["side-project"]\n', "");

describe("A7: status lists what it checked", () => {
  beforeEach(() => {
    fx = setupCli(EVERYWHERE_SERVER);
  });

  it("reports an unchanged effect per rendered link, override and server", async () => {
    expect((await cmd("sync")).code).toBe(0);
    const r = await cmd("status", "--json");
    expect(r.code).toBe(0);
    const out = json(r.stdout);
    expect(out.status).toBe("no_change");
    expect(out.effect).toContainEqual(expect.objectContaining({ item: "skill:pr", agent: "claude", scope: "user", layer: "config", before: "linked", after: "linked" }));
    expect(out.effect).toContainEqual(expect.objectContaining({ item: "mcp:datadog", agent: "claude", scope: "user", layer: "config", before: "enabled", after: "enabled" }));
    expect(out.effect).toContainEqual(expect.objectContaining({ item: "mcp:datadog", agent: "codex", scope: "user", layer: "config" }));
    expect(r.stdout).not.toContain("Effect: None.");
  });
});

describe("A9: status reports an entry that exceeds an [external] control", () => {
  const plugin = `
[external."plugin:org-skills"]
owner    = "Acme org, managed settings"
agents   = ["claude"]
scope    = "everywhere"
provides = ["skill:org-skills:executing-plans"]
control  = "none"
`;
  beforeEach(() => {
    fx = setupCli(BASE_POLICY.replace("[skills]\n", '[skills]\n"org-skills:executing-plans" = { agents = [] }\n'), { "devices/macbook.toml": plugin });
  });

  it("names the policy entry and the [external] entry instead of reporting every config in sync", async () => {
    const r = await cmd("status", "--json");
    expect(r.code).toBe(1);
    const out = json(r.stdout);
    const n = out.needs_you.find((x) => x.reason_code === "external_read_only");
    expect(n).toBeDefined();
    expect(n!.action).toContain('agentcfg.toml skills."org-skills:executing-plans" asks to limit skill:org-skills:executing-plans');
    expect(n!.action).toContain('[external."plugin:org-skills"] in devices/macbook.toml');
    expect(out.effect).toContainEqual(expect.objectContaining({ item: "skill:org-skills:executing-plans", layer: "external" }));
  });
});

describe("status reports a policy that fmt would change", () => {
  beforeEach(() => {
    fx = setupCli("[skills]\nto-spec = {}\npr  = {}\n");
  });

  it("until fmt sorts it", async () => {
    const unformatted = async () => json((await cmd("status", "--json")).stdout).unchanged.filter((u) => u.reason_code === "policy_unformatted");
    expect(await unformatted()).toHaveLength(1);
    expect((await cmd("fmt", "--yes")).code).toBeLessThan(2);
    expect(fx.remotePolicy()).toMatch(/^pr  = \{\}\nto-spec = \{\}$/m);
    expect(await unformatted()).toEqual([]);
  }, 120_000);
});
