import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { loadRegistry } from "../src/agents/registry.js";
import type { Checkout } from "../src/device.js";
import { emptyPolicy } from "../src/policy/types.js";
import { projectReads, shippedServers, type ProjectReads } from "../src/ships.js";
import { git, initRepo } from "./helpers/git.js";

const pi = loadRegistry(emptyPolicy(), {}).pi!;
const servers = (names: string[]) => JSON.stringify({ mcpServers: Object.fromEntries(names.map((n) => [n, { command: n }])) });

function checkout(): Checkout {
  const dir = initRepo({ origin: "git@github.com:o/app.git" });
  mkdirSync(join(dir, ".pi"), { recursive: true });
  writeFileSync(join(dir, ".pi/mcp-adapter.json"), servers(["ctx"]));
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "ship ctx");
  return { path: dir, identity: "github.com/o/app", worktrees: [dir] };
}

it("reads each project file once per plan, from disk and from the index", async () => {
  const co = checkout();
  const reads = projectReads();
  expect(await shippedServers(pi, co, reads)).toEqual(["ctx"]);
  // A second read in the same plan sees the first answer, though both copies changed since.
  writeFileSync(join(co.path, ".pi/mcp-adapter.json"), servers(["other"]));
  git(co.path, "add", "-A");
  expect(await reads.disk(join(co.path, ".pi/mcp-adapter.json"))).toBe(servers(["ctx"]));
  expect(await shippedServers(pi, co, reads)).toEqual(["ctx"]);
  expect(await shippedServers(pi, co)).toEqual(["other"]);
});

it("asks the index nothing for a project file missing from disk", async () => {
  const co = checkout();
  rmSync(join(co.path, ".pi/mcp-adapter.json"));
  const asked: string[] = [];
  const base = projectReads();
  const reads: ProjectReads = { disk: base.disk, index: (b, rel) => (asked.push(rel), base.index(b, rel)) };
  expect(await shippedServers(pi, co, reads)).toEqual([]);
  expect(asked).toEqual([]);
});
