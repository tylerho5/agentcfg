import { dirname } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { run, runResult } from "../src/cli.js";
import { jsonOf } from "../src/output.js";
import { setupCli, type Fixture } from "./helpers/cli-fixture.js";

// Applying a give commits, pushes and renders, which spawns git many times.
vi.setConfig({ testTimeout: 120_000 });

const fixtures: Fixture[] = [];
afterEach(() => {
  while (fixtures.length) fixtures.pop()!.restore();
});
const fixture = () => {
  const fx = setupCli();
  fixtures.push(fx);
  return fx;
};

// What runResult hands a caller, as the --json printer would write it.
const asJson = async (argv: string[], fx: Fixture) => {
  const r = await runResult(argv, fx.deps);
  return { code: r.code, needsYes: r.needsYes, json: JSON.parse(JSON.stringify({ ...jsonOf(r.result!), ...r.extra })) as Record<string, unknown> };
};

// Two fixtures differ only in their temp root and in commit ids.
const normalized = (value: unknown, fx: Fixture) => {
  const root = dirname(fx.home);
  let text = JSON.stringify(value);
  for (const form of new Set([root, root.replace(/\\/g, "/"), JSON.stringify(root).slice(1, -1)])) text = text.split(form).join("<root>");
  return JSON.parse(text.replace(/\b[0-9a-f]{40}\b/g, "<sha>").replace(/\b[0-9a-f]{7}\b/g, "<short>")) as unknown;
};

it("returns the same plan --json prints for a give that needs --yes, and says it needs --yes", async () => {
  const fx = fixture();
  const argv = ["give", "skill:to-spec", "--json"];
  const printed = await run(argv, fx.deps);
  const returned = await asJson(argv, fx);
  expect(returned.code).toBe(printed.code);
  expect(returned.code).toBe(2);
  expect(returned.needsYes).toBe(true);
  expect(returned.json).toEqual(JSON.parse(printed.stdout));
  expect(returned.json.status).toBe("planned");
});

it("returns the same result --json prints for an applied give", async () => {
  const argv = ["give", "skill:to-spec", "--agent", "claude", "--repo", "side-project", "--json"];
  const a = fixture();
  const printed = await run(argv, a.deps);
  a.restore();
  const b = fixture();
  const returned = await asJson(argv, b);
  expect(returned.code).toBe(printed.code);
  expect(returned.needsYes).toBe(false);
  expect(returned.json.status).toBe("applied");
  expect(normalized(returned.json, b)).toEqual(normalized(JSON.parse(printed.stdout), a));
});
