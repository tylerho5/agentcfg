import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { afterEach, expect, it, vi } from "vitest";
import { run } from "../../src/cli.js";
import type { DeviceView, Grid, Outcome, Overview } from "../../src/dashboard/api.js";
import { dashboardServer } from "../../src/dashboard/server.js";
import { BASE_POLICY, setupCli, type Fixture } from "../helpers/cli-fixture.js";

// A toggle commits, pushes and renders through the command layer, which spawns git many times.
vi.setConfig({ testTimeout: 300_000 });

const TOKEN = "test-token";
let fx: Fixture | undefined;
let server: Server | undefined;

afterEach(async () => {
  server?.closeAllConnections();
  await new Promise((r) => (server ? server.close(r) : r(undefined)));
  server = undefined;
  fx?.restore();
  fx = undefined;
});

async function start(policy = BASE_POLICY, files: Record<string, string> = {}) {
  fx = setupCli(policy, files);
  const deps = fx.deps;
  server = dashboardServer({ token: TOKEN, deps, exec: (argv) => run(argv, deps) });
  await new Promise<void>((r) => server!.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const call = async <T>(method: string, path: string, body?: unknown, token: string | null = TOKEN) => {
    const r = await fetch(base + path, {
      method, headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: r.status, body: (await r.json()) as T };
  };
  return { base, fx, call };
}

const states = (g: Grid, item: string) => Object.fromEntries(Object.entries(g.rows.find((r) => r.item === item)!.cells).map(([a, c]) => [a, c.state]));
const BILLING = "github.com/acme/billing-worker";

it("serves the page and client to anyone, and the API only with the token", async () => {
  const { base, call } = await start();
  const page = await fetch(`${base}/`);
  expect(page.status).toBe(200);
  expect(await page.text()).toContain(`<script type="module" src="/client.js">`);
  const client = await fetch(`${base}/client.js`);
  expect(client.headers.get("content-type")).toMatch(/javascript/);
  expect(await client.text()).toContain("/api/toggle");

  expect((await call("GET", "/api/overview", undefined, null)).status).toBe(401);
  expect((await call("GET", "/api/overview", undefined, "wrong-token")).status).toBe(401);
  expect((await call("POST", "/api/run", { argv: ["sync"] }, null)).status).toBe(401);
  expect((await call("GET", "/api/overview")).status).toBe(200);
});

it("lists projects and agents, and the grid shows each item's state per agent in a scope", async () => {
  const { call } = await start();
  const o = (await call<Overview>("GET", "/api/overview")).body;
  expect(o.device).toBe("macbook");
  expect(o.projects.map((p) => p.name)).toEqual(["user scope", "billing", "side-project"]);
  expect(o.agents.map((a) => a.id)).toEqual(["antigravity", "claude", "codex", "pi"]);

  const user = (await call<Grid>("GET", "/api/grid?project=")).body;
  expect(states(user, "skill:pr")).toEqual({ antigravity: "on", claude: "on", codex: "on", pi: "on" });
  expect(states(user, "skill:to-spec")).toEqual({ antigravity: "off", claude: "off", codex: "off", pi: "off" });
  const billing = (await call<Grid>("GET", `/api/grid?project=${BILLING}`)).body;
  expect(billing.project.name).toBe("billing");
  expect(states(billing, "skill:to-spec")).toEqual({ antigravity: "on", claude: "on", codex: "on", pi: "on" });
});

it("a toggle edits the entry through the command layer, commits and pushes it", async () => {
  const { call, fx } = await start();
  const before = fx.policy();
  const r = await call<Outcome>("POST", "/api/toggle", { project: BILLING, item: "skill:pr", agents: ["claude"] });
  expect(r.status).toBe(200);
  expect(r.body.argv).toEqual(["deny", "skill:pr", "--agent", "claude", "--repo", BILLING]);
  expect(r.body.result?.status).toBe("applied");
  expect(fx.policy()).not.toBe(before);
  expect(fx.remotePolicy()).toBe(fx.policy().trimEnd());
  const billing = (await call<Grid>("GET", `/api/grid?project=${BILLING}`)).body;
  expect(states(billing, "skill:pr")).toEqual({ antigravity: "on", claude: "off", codex: "on", pi: "on" });
});

it("a plan that needs --yes comes back to confirm, writes nothing, and applies when run again with yes", async () => {
  const { call, fx } = await start();
  const before = fx.policy();
  const agents = ["antigravity", "claude", "codex", "pi"];
  const plan = (await call<Outcome>("POST", "/api/toggle", { project: "", item: "skill:pr", agents })).body;
  expect(plan.result?.status).toBe("planned");
  expect(plan.confirm).toEqual(["deny", "skill:pr"]);
  expect(fx.policy()).toBe(before);

  const applied = (await call<Outcome>("POST", "/api/run", { argv: plan.confirm, yes: true })).body;
  expect(applied.result?.status).toBe("applied");
  expect(applied.confirm).toBeUndefined();
  const user = (await call<Grid>("GET", "/api/grid?project=")).body;
  expect(states(user, "skill:pr")).toEqual({ antigravity: "off", claude: "off", codex: "off", pi: "off" });
});

it("refuses a toggle on a read-only cell with its reason and writes nothing", async () => {
  const { call, fx } = await start(BASE_POLICY.replace("pr  = {}", "pr  = {}\ngrill-with-docs = { lifecycle = \"retired\" }"));
  const before = fx.policy();
  const r = (await call<Outcome>("POST", "/api/toggle", { project: "", item: "skill:grill-with-docs", agents: ["claude"] })).body;
  expect(r.refused).toBe("retired");
  expect(fx.policy()).toBe(before);
});

it("runs only the commands the dashboard needs, and rejects a malformed body", async () => {
  const { call, fx } = await start();
  const before = fx.policy();
  expect((await call("POST", "/api/run", { argv: ["revoke", "skill:pr"], yes: true })).status).toBe(403);
  expect((await call("POST", "/api/run", { argv: ["install", "x"] })).status).toBe(403);
  expect((await call("POST", "/api/run", { argv: "sync" })).status).toBe(400);
  expect((await call("POST", "/api/toggle", { item: "skill:pr" })).status).toBe(400);
  expect(fx.policy()).toBe(before);
});

it("explains an item per agent in a project's scope", async () => {
  const { call } = await start();
  const r = (await call<Outcome>("POST", "/api/run", { argv: ["explain", "skill:to-spec", "--repo", BILLING] })).body;
  expect(r.code).toBe(0);
  expect(r.result?.effect.map((e) => [e.agent, e.after])).toEqual([["antigravity", "given"], ["claude", "given"], ["codex", "given"], ["pi", "given"]]);
  expect(r.result?.unchanged.length).toBeGreaterThan(0);
});

it("names the hub and lists this device and every device with a recorded inventory", async () => {
  const desk = `device = "desk"\nobserved_at = "2026-11-30T10:00:00Z"\n\n[[plugins]]\nagent = "claude"\nid = "sp@m"\nname = "sp"\nscope = "user"\nenabled = true\n`;
  const { call } = await start(`${BASE_POLICY}\n[dashboard]\nhub = "desk"\nurl = "http://desk.example.ts.net:47811"\n`, { "devices/desk.toml": desk });
  const o = (await call<Overview>("GET", "/api/overview")).body;
  expect(o.hub).toEqual({ device: "desk", url: "http://desk.example.ts.net:47811" });
  expect(o.devices).toEqual(["macbook", "desk"]);
  const ds = (await call<DeviceView[]>("GET", "/api/devices")).body;
  expect(ds).toEqual([
    { device: "macbook", self: true, hub: false, observedAt: "", plugins: [], external: [] },
    { device: "desk", self: false, hub: true, observedAt: "2026-11-30T10:00:00Z", plugins: [{ agent: "claude", id: "sp@m", scope: "user", enabled: true }], external: [] },
  ]);
});
