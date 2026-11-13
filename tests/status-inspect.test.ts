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

const EVERYWHERE_SERVER = BASE_POLICY
  .replace('[[rule]]\ngive = ["mcp:datadog"]\nto   = "side-project"', '[[rule]]\ngive = ["mcp:datadog"]\nto   = "everywhere"')
  .replace('\n[[rule]]\nonly = ["mcp:datadog"]\nto   = "pi-only"\n', '\n');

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

describe("A8: status lists a bundle grant a rule blocks", () => {
  beforeEach(() => {
    fx = setupCli(`${BASE_POLICY}\n[bundles]\ndebug = ["pr", "grill-with-docs"]\n\n[[rule]]\ngive = ["bundle:debug"]\nto   = "everywhere"\n\n[[rule]]\nonly = ["skill:grill-with-docs"]\nto   = "billing"\n`);
  });

  it("names the bundle, the blocked skill and the rule that holds it off", async () => {
    const r = await cmd("status", "--json");
    const out = json(r.stdout);
    const blocked = out.unchanged.filter((u) => u.reason_code === "blocked_grant");
    expect(blocked.length).toBeGreaterThan(0);
    expect(blocked[0]!.reason).toContain("gives skill:grill-with-docs through bundle:debug");
    expect(out.effect).toContainEqual(expect.objectContaining({ item: "skill:grill-with-docs", layer: "policy", before: "excluded", after: "excluded" }));
  });
});

describe("A9: status reports a rule that exceeds an [external] control", () => {
  const plugin = `
[external."plugin:org-skills"]
owner    = "Acme org, managed settings"
agents   = ["claude"]
scope    = "everywhere"
provides = ["skill:org-skills:executing-plans"]
control  = "none"
`;
  beforeEach(() => {
    fx = setupCli(`${BASE_POLICY}\n[[rule]]\ndeny = ["skill:org-skills:executing-plans"]\nto   = "everywhere"\n`, { "devices/macbook.toml": plugin });
  });

  it("names the rule line and the entry instead of reporting every config in sync", async () => {
    const r = await cmd("status", "--json");
    expect(r.code).toBe(1);
    const out = json(r.stdout);
    const n = out.needs_you.find((x) => x.reason_code === "external_read_only");
    expect(n).toBeDefined();
    expect(n!.action).toMatch(/agentcfg\.toml:\d+ asks to deny skill:org-skills:executing-plans/);
    expect(n!.action).toContain('[external."plugin:org-skills"] in devices/macbook.toml');
    expect(out.effect).toContainEqual(expect.objectContaining({ item: "skill:org-skills:executing-plans", layer: "external" }));
  });
});
