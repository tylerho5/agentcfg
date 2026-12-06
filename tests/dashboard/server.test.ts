import { request, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, expect, it, vi } from "vitest";
import { run, runResult } from "../../src/cli.js";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import type { Runner } from "../../src/exec.js";
import { dirname, join } from "node:path";
import type { DeviceView, Grid, MemoryView, Outcome, Overview, SourceDiffOutcome, SourceView, Trends } from "../../src/dashboard/api.js";
import { journalFile } from "../../src/journal.js";
import { deviceTokenFile, tokenHash } from "../../src/dashboard/hub.js";
import { dashboardServer, type Exec } from "../../src/dashboard/server.js";
import { NAME } from "../../src/name.js";
import { BASE_POLICY, okRunner, setupCli, type Fixture } from "../helpers/cli-fixture.js";
import { git } from "../helpers/git.js";
import { makeUpstream } from "../helpers/upstream.js";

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

async function start(policy = BASE_POLICY, files: Record<string, string> = {}, prepare?: (fx: Fixture) => Promise<void>, exec: Exec = runResult) {
  fx = setupCli(policy, files);
  const deps = fx.deps;
  await prepare?.(fx);
  server = dashboardServer({ token: TOKEN, repo: fx.clone, deps, exec });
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
  expect((await fetch(`${base}/prose.js`)).headers.get("content-type")).toMatch(/javascript/);

  expect((await call("GET", "/api/overview", undefined, null)).status).toBe(401);
  expect((await call("GET", "/api/overview", undefined, "wrong-token")).status).toBe(401);
  expect((await call("POST", "/api/run", { argv: ["sync"] }, null)).status).toBe(401);
  expect((await call("GET", "/api/overview")).status).toBe(200);
});

it("accepts the token of any device that recorded its hash in the repo", async () => {
  const { call } = await start(BASE_POLICY, { [deviceTokenFile("laptop")]: `${tokenHash("laptop-token")}\n` });
  expect((await call("GET", "/api/overview", undefined, "laptop-token")).status).toBe(200);
  expect((await call("GET", "/api/overview", undefined, "other-token")).status).toBe(401);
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

  expect(plan.plan).toMatch(/^[0-9a-f]{32}$/);
  const applied = (await call<Outcome>("POST", "/api/run", { argv: plan.confirm, plan: plan.plan })).body;
  expect(applied.result?.status).toBe("applied");
  expect(applied.confirm).toBeUndefined();
  expect(applied.plan).toBeUndefined();
  const user = (await call<Grid>("GET", "/api/grid?project=")).body;
  expect(states(user, "skill:pr")).toEqual({ antigravity: "off", claude: "off", codex: "off", pi: "off" });
});

it("an upstream that moves between the plan and the apply gets a fresh plan and nothing is applied", async () => {
  const { call, fx, up, pinned } = await withSource();
  const first = up.commit({ "skills/grilling/SKILL.md": SKILL("ask harder") });
  const apply = (body: unknown) => call<Outcome>("POST", "/api/run", body);

  const plan = (await apply({ argv: ["source", "update", "matt"] })).body;
  expect(plan.confirm).toEqual(["source", "update", "matt"]);
  expect(plan.result?.effect[0]).toMatchObject({ before: pinned.slice(0, 7), after: first.slice(0, 7) });
  const before = fx.policy();

  const second = up.commit({ "skills/grilling/SKILL.md": SKILL("ask harder still") });
  const stale = await apply({ argv: plan.confirm, plan: plan.plan });
  expect(stale.status).toBe(409);
  expect(stale.body.planChanged).toBe(true);
  expect(stale.body.result?.status).toBe("planned");
  expect(stale.body.result?.effect[0]).toMatchObject({ after: second.slice(0, 7) });
  expect(stale.body.plan).toMatch(/^[0-9a-f]{32}$/);
  expect(stale.body.plan).not.toBe(plan.plan);
  expect(fx.policy()).toBe(before);
  expect(fx.remotePolicy()).toBe(before.trimEnd());

  // the old id is spent; the new one applies the commit the user was then shown
  expect((await apply({ argv: plan.confirm, plan: plan.plan })).body.planChanged).toBeUndefined();
  const applied = await apply({ argv: stale.body.confirm, plan: stale.body.plan });
  expect(applied.status).toBe(200);
  expect(applied.body.result?.status).toBe("applied");
  expect(fx.remotePolicy()).toMatch(new RegExp(`pin\\s*=\\s*"${second}"`));
});

const matt = (policy: string) => policy.slice(policy.indexOf("[sources.matt]")).split("\n[")[0]!;

it("a source pin another device pushed after the preview is caught after the apply's pull, and nothing is written", async () => {
  const { call, fx, up, pinned } = await withSource();
  expect((await run(["source", "off", "matt", "--yes"], fx.deps)).code).toBe(0);
  const apply = (body: unknown) => call<Outcome>("POST", "/api/run", body);

  // The preview skips the pull, so it plans against this clone's pin.
  const plan = (await apply({ argv: ["source", "on", "matt"] })).body;
  expect(plan.confirm).toEqual(["source", "on", "matt"]);

  // Another device moves the pin and pushes; the preview's effect rows would not change.
  const first = up.commit({ "skills/grilling/SKILL.md": SKILL("ask harder") });
  const other = join(dirname(fx.home), "other");
  git(dirname(fx.home), "clone", "-q", fx.bare, other);
  const policyFile = join(other, "agentcfg.toml");
  writeFileSync(policyFile, readFileSync(policyFile, "utf8").replace(pinned, first));
  git(other, "-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-qam", "other device moves matt");
  git(other, "push", "-q", "origin", "HEAD:main");
  const pushed = git(fx.bare, "rev-parse", "main");

  const stale = await apply({ argv: plan.confirm, plan: plan.plan });
  expect(stale.status).toBe(409);
  expect(stale.body.planChanged).toBe(true);
  expect(stale.body.result?.status).toBe("planned");
  expect(stale.body.plan).toMatch(/^[0-9a-f]{32}$/);
  // The pull landed the other device's commit, and nothing was committed or pushed on top of it.
  expect(git(fx.bare, "rev-parse", "main")).toBe(pushed);
  expect(head(fx)).toBe(pushed);
  expect(matt(fx.policy())).toContain(first);
  expect(matt(fx.policy())).toMatch(/agents\s*=\s*\[\]/);

  const applied = await apply({ argv: stale.body.confirm, plan: stale.body.plan });
  expect(applied.status).toBe(200);
  expect(applied.body.result?.status).toBe("applied");
  expect(matt(fx.remotePolicy())).toMatch(new RegExp(`pin\\s*=\\s*"${first}"`));
  expect(matt(fx.remotePolicy())).not.toMatch(/agents\s*=/);
});

it("a delivery mode another device pushed after the preview is caught after the apply's pull, though the pin and effects match", async () => {
  const { call, fx } = await withSource();
  expect((await run(["source", "off", "matt", "--yes"], fx.deps)).code).toBe(0);
  const apply = (body: unknown) => call<Outcome>("POST", "/api/run", body);
  const plan = (await apply({ argv: ["source", "on", "matt"] })).body;
  expect(plan.confirm).toEqual(["source", "on", "matt"]);
  const effects = plan.result?.effect;

  const other = join(dirname(fx.home), "other");
  git(dirname(fx.home), "clone", "-q", fx.bare, other);
  const policyFile = join(other, "agentcfg.toml");
  const edited = readFileSync(policyFile, "utf8").replace(/(\[sources\.matt\][^[]*modes\s*=\s*\{[^}]*claude\s*=\s*)"flat"/, `$1"native"`);
  expect(edited).toContain(`claude = "native"`);
  writeFileSync(policyFile, edited);
  git(other, "-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-qam", "other device delivers matt natively");
  git(other, "push", "-q", "origin", "HEAD:main");
  const pushed = git(fx.bare, "rev-parse", "main");

  const stale = await apply({ argv: plan.confirm, plan: plan.plan });
  expect(stale.status).toBe(409);
  expect(stale.body.planChanged).toBe(true);
  expect(stale.body.result?.effect).toEqual(effects);
  expect(git(fx.bare, "rev-parse", "main")).toBe(pushed);
  expect(head(fx)).toBe(pushed);
  expect(matt(fx.policy())).toMatch(/agents\s*=\s*\[\]/);

  const applied = await apply({ argv: stale.body.confirm, plan: stale.body.plan });
  expect(applied.status).toBe(200);
  expect(applied.body.result?.status).toBe("applied");
  expect(matt(fx.remotePolicy())).toContain(`claude = "native"`);
  expect(matt(fx.remotePolicy())).not.toMatch(/agents\s*=/);
});

it("an agent table another device pushed after the preview is caught after the apply's pull, though the effects match", async () => {
  const { call, fx } = await start();
  const agents = ["antigravity", "claude", "codex", "pi"];
  const plan = (await call<Outcome>("POST", "/api/toggle", { project: "", item: "skill:pr", agents })).body;
  expect(plan.confirm).toEqual(["deny", "skill:pr"]);
  const effects = plan.result?.effect;

  const other = join(dirname(fx.home), "other");
  git(dirname(fx.home), "clone", "-q", fx.bare, other);
  const policyFile = join(other, "agentcfg.toml");
  writeFileSync(policyFile, readFileSync(policyFile, "utf8") + `
[agents.claude]
mcp = { ignore = ["team-server"] }
`);
  git(other, "-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-qam", "other device edits claude");
  git(other, "push", "-q", "origin", "HEAD:main");
  const pushed = git(fx.bare, "rev-parse", "main");

  const stale = await call<Outcome>("POST", "/api/run", { argv: plan.confirm, plan: plan.plan });
  expect(stale.status).toBe(409);
  expect(stale.body.planChanged).toBe(true);
  expect(stale.body.result?.effect).toEqual(effects);
  expect(git(fx.bare, "rev-parse", "main")).toBe(pushed);
  expect(head(fx)).toBe(pushed);

  const applied = await call<Outcome>("POST", "/api/run", { argv: stale.body.confirm, plan: stale.body.plan });
  expect(applied.status).toBe(200);
  expect(applied.body.result?.status).toBe("applied");
  expect(fx.remotePolicy()).toContain(`ignore = ["team-server"]`);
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

const SKILL = (body: string) => `---\nname: grilling\ndescription: d\n---\n${body}\n`;

async function withSource() {
  const up = makeUpstream({ "skills/grilling/SKILL.md": SKILL("ask"), "README.md": "readme\n" });
  const pinned = up.head();
  const s = await start(BASE_POLICY, {}, async (f) => {
    expect((await run(["source", "add", "matt", up.url, "--yes"], f.deps)).code).toBe(0);
  });
  return { ...s, up, pinned };
}

it("lists each source from the cache without fetching, and a diff fetches and shows the commits and patches since the pin", async () => {
  const { call, up, pinned } = await withSource();
  const moved = up.commit({ "skills/grilling/SKILL.md": SKILL("ask harder"), "README.md": "new\n" }, "sharpen grilling");

  const cached = (await call<SourceView[]>("GET", "/api/sources")).body;
  expect(cached).toEqual([expect.objectContaining({
    alias: "matt", ref: "main", follow: false, pin: pinned, head: pinned, behind: 0, changedSkills: [], reach: "on", skills: ["grilling"],
  })]);

  const diff = (await call<SourceDiffOutcome>("GET", "/api/sources/diff?alias=matt")).body;
  expect(diff.argv).toEqual(["source", "diff", "matt"]);
  expect(diff.result).toMatchObject({ status: "no_change", head: moved, behind: 1, commits: [{ sha: moved, subject: "sharpen grilling" }], outside: [{ path: "README.md" }] });
  expect(diff.result?.skills).toEqual([expect.objectContaining({ name: "grilling", status: "modified", patch: expect.stringContaining("+ask harder") })]);

  const after = (await call<SourceView[]>("GET", "/api/sources")).body;
  expect(after[0]).toMatchObject({ head: moved, behind: 1, changedSkills: ["grilling"] });
  expect((await call("GET", "/api/sources/diff?alias=nope")).status).toBe(404);
  expect((await call("GET", "/api/sources/diff?alias=--yes")).status).toBe(404);
});

it("source update and off run through the command layer, off as a plan to confirm, and no other source subcommand runs", async () => {
  const { call, fx, up } = await withSource();
  const moved = up.commit({ "skills/grilling/SKILL.md": SKILL("ask harder") });

  const planned = (await call<Outcome>("POST", "/api/run", { argv: ["source", "update", "matt"] })).body;
  // A pin update applies at once when the CLI would not ask for --yes; otherwise it comes back as a plan to apply.
  const update = planned.confirm ? (await call<Outcome>("POST", "/api/run", { argv: planned.confirm, plan: planned.plan })).body : planned;
  expect(update.result?.status).toBe("applied");
  expect(fx.remotePolicy()).toMatch(new RegExp(`pin\\s*=\\s*"${moved}"`));

  const before = fx.policy();
  const off = (await call<Outcome>("POST", "/api/run", { argv: ["source", "off", "matt"] })).body;
  expect(off.confirm).toEqual(["source", "off", "matt"]);
  expect(fx.policy()).toBe(before);
  expect((await call<Outcome>("POST", "/api/run", { argv: off.confirm, plan: off.plan })).body.result?.status).toBe("applied");
  expect((await call<SourceView[]>("GET", "/api/sources")).body[0]).toMatchObject({ pin: moved, behind: 0, reach: "off" });

  for (const argv of [["source", "remove", "matt"], ["source", "add", "x", up.url], ["source"]]) {
    expect((await call("POST", "/api/run", { argv, yes: true })).status).toBe(403);
  }
  expect(fx.policy()).toContain("[sources.matt]");
});

// A memory repo with a live fact, a conflict copy of it and of an instruction file, and a commit from a second device.
const FACT = "launch-codes-fact";
const BODY = "classified-body-text";
async function withMemory() {
  return start(BASE_POLICY, {}, async (f) => {
    const root = dirname(f.home);
    const bare = join(root, "memory.git");
    git(root, "init", "-q", "--bare", "-b", "main", bare);
    const seed = join(root, "memory-seed");
    git(root, "clone", "-q", bare, seed);
    writeFileSync(join(seed, "memory.toml"), `central = ${JSON.stringify(`remote:${bare}`)}\n\n[devices.macbook]\n\n[devices.laptop]\n`);
    git(seed, "add", "-A");
    git(seed, "-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "-m", "seed");
    git(seed, "push", "-q", "origin", "HEAD:main");
    expect((await run(["memory", "install", bare, "--json"], f.deps)).code).toBeLessThan(2);
    const clone = join(f.home, "agent-memory");
    const put = (rel: string, text: string) => {
      mkdirSync(dirname(join(clone, rel)), { recursive: true });
      writeFileSync(join(clone, rel), text);
    };
    put(`claude/github.com/acme/billing-worker/${FACT}.md`, `---\nname: x\n---\n${BODY}\n`);
    put(`.conflicts/claude/github.com/acme/billing-worker/${FACT}.md.laptop.20261101T110000Z.md`, `${BODY} from laptop\n`);
    put(".conflicts/user-instructions/claude/CLAUDE.md.laptop.20261101T110500Z.md", `${BODY} instructions\n`);
    git(clone, "-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "--allow-empty", "-m", "agentcfg: memory from laptop");
  });
}

it("reports memory sync health as counts, stores and each device's last memory push", async () => {
  const { call } = await withMemory();
  const m = (await call<MemoryView>("GET", "/api/memory")).body;
  expect(m.installed).toBe(true);
  expect(m.conflicts).toEqual({ memory: 1, instructions: 1 });
  expect(m.stores.map((s) => s.id)).toEqual(expect.arrayContaining(["claude", "user-instructions", "project-instructions"]));
  expect(m.devices.find((d) => d.device === "laptop")?.lastCommit).toMatch(/^\d{4}-\d\d-\d\dT/);
  expect(m.needs.find((n) => n.reason_code === "memory_conflict_copies")).toMatchObject({ count: 2 });
});

it("never sends a memory file's name or contents to the browser", async () => {
  const { call } = await withMemory();
  const reads = ["/api/memory", "/api/trends", "/api/overview", "/api/devices", "/api/sources", "/api/grid?project=", `/api/grid?project=${BILLING}`];
  const bodies = await Promise.all(reads.map(async (path) => JSON.stringify((await call("GET", path)).body)));
  for (const argv of [["status"], ["log"]]) bodies.push(JSON.stringify((await call("POST", "/api/run", { argv })).body));
  for (const [i, body] of bodies.entries()) {
    for (const secret of [FACT, BODY, "CLAUDE.md.laptop", ".conflicts"]) expect(body, `${reads[i] ?? "run"} leaks ${secret}`).not.toContain(secret);
  }
  expect((await call("POST", "/api/run", { argv: ["memory", "status"] })).status).toBe(403);
  expect((await call("POST", "/api/run", { argv: ["memory", "conflicts", "list"] })).status).toBe(403);
});

it("buckets the hub's journal into daily sync and memory activity, with every refused push in its own series", async () => {
  const { call } = await start();
  const ev = (timestamp: string, event: string, before: string, extra: Record<string, unknown> = {}) =>
    JSON.stringify({ timestamp, event, item: "library", agent: "all", scope: "device:macbook", layer: "git", before, after: "", reason_code: null, ...extra });
  writeFileSync(journalFile(), [
    ev("2026-10-20T10:00:00Z", "sync", "ok"),
    ev("2026-10-30T09:00:00Z", "sync", "ok"),
    ev("2026-10-30T10:00:00Z", "sync", "fetch_failed"),
    ev("2026-10-31T09:00:00Z", "sync", "ok"),
    ev("2026-10-31T09:00:05Z", "push_rejected", "local:abc1234", { reason_code: "rejected" }),
    ev("2026-10-31T15:00:00Z", "push_rejected", "local:aaa1111", { reason_code: "rejected" }),
    ev("2026-11-01T08:00:00Z", "sync", "ok"),
    ev("2026-11-01T08:01:00Z", "memory_sync", "", { item: "memory", layer: "memory", pushed: 2, pulled: 1, resolved: 1, fellBack: 1 }),
    ev("2026-11-01T09:00:00Z", "sync", "ok", { reason_code: "render_failed" }),
    ev("2026-11-01T10:00:00Z", "sync", "ok", { reason_code: "commit_failed" }),
    ev("2026-11-01T10:00:03Z", "push_rejected", "local:def5678", { reason_code: "rejected" }),
    JSON.stringify({ timestamp: "2026-11-01T08:00:00Z", event: "sync", item: "library", agent: "all", scope: "device:laptop", layer: "git", before: "ok", after: "", reason_code: null }),
  ].join("\n") + "\n");
  const t = (await call<Trends>("GET", "/api/trends?days=7")).body;
  expect(t.days).toEqual(["2026-10-26", "2026-10-27", "2026-10-28", "2026-10-29", "2026-10-30", "2026-10-31", "2026-11-01"]);
  // Every refused push is its own count whatever runs sit beside it; a run is failed only by its own reason_code.
  expect(t.sync.slice(-3)).toEqual([{ ok: 1, failed: 1, pushRefused: 0 }, { ok: 1, failed: 0, pushRefused: 2 }, { ok: 1, failed: 2, pushRefused: 1 }]);
  expect(t.memory.at(-1)).toEqual({ commits: 3, conflicts: 1, failed: 0 });
  expect(t.totals).toMatchObject({
    syncRuns: 6, syncFailed: 3, pushesRefused: 3, lastOkSync: "2026-11-01T08:00:00Z", memoryActivePasses: 1, memoryCommits: 3, merges: 1, conflictCopies: 1,
  });
});

it("a refused push is counted on its own, with no run near it or after it", async () => {
  const { call } = await start();
  writeFileSync(journalFile(), JSON.stringify({ timestamp: "2026-11-01T10:00:00Z", event: "push_rejected", item: "library", agent: "all", scope: "device:macbook", layer: "git", before: "local:abc1234", after: "local:abc1234", reason_code: "rejected" }) + "\n");
  const t = (await call<Trends>("GET", "/api/trends?days=7")).body;
  expect(t.sync.at(-1)).toEqual({ ok: 0, failed: 0, pushRefused: 1 });
  expect(t.totals).toMatchObject({ syncRuns: 0, syncFailed: 0, pushesRefused: 1 });
});

const head = (fx: Fixture) => git(fx.clone, "rev-parse", "HEAD");
const dirty = (fx: Fixture) => git(fx.clone, "status", "--porcelain");
const ALL = ["antigravity", "claude", "codex", "pi"];

// Another device pushes a commit, so a write that runs the pull guard would advance this checkout.
function remoteMoves(fx: Fixture) {
  const other = join(dirname(fx.home), "other");
  git(dirname(fx.home), "clone", "-q", fx.bare, other);
  writeFileSync(join(other, "NOTES.md"), "from another device\n");
  git(other, "add", "-A");
  git(other, "-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "-m", "other device");
  git(other, "push", "-q", "origin", "HEAD:main");
}

it("a plan preview writes nothing: the skills repo keeps its HEAD and working tree even when the remote has moved on", async () => {
  const { call, fx } = await start();
  remoteMoves(fx);
  const [before, policy] = [head(fx), fx.policy()];
  writeFileSync(join(fx.clone, "pending.txt"), "an uncommitted edit\n");
  const tree = dirty(fx);

  const plan = (await call<Outcome>("POST", "/api/toggle", { project: "", item: "skill:pr", agents: ALL })).body;
  expect(plan.result?.status).toBe("planned");
  expect(plan.confirm).toEqual(["deny", "skill:pr"]);
  expect(head(fx)).toBe(before);
  expect(dirty(fx)).toBe(tree);
  expect(fx.policy()).toBe(policy);
  expect(git(fx.clone, "log", "-1", "--format=%s")).toBe("seed");
});

it("a command that finds the sync lock held comes back busy at once, runs once, and waits on nothing", async () => {
  const runs: string[][] = [];
  const { call, fx } = await start(BASE_POLICY, {}, undefined, (argv, deps, o) => (runs.push(argv), runResult(argv, deps, o)));
  writeFileSync(join(fx.home, ".config", NAME, "sync.lock"), JSON.stringify({ pid: 1, host: "x", at: Date.now(), owner: "other" }));
  const policy = fx.policy();
  const stderr = vi.spyOn(process.stderr, "write");
  try {
    const started = Date.now();
    const toggled = (await call<Outcome>("POST", "/api/toggle", { project: "", item: "skill:pr", agents: ["antigravity"] })).body;
    expect(toggled.result?.status).toBe("refused");
    expect(toggled.result?.unchanged.map((u) => u.reason_code)).toEqual(["sync_busy"]);
    expect(toggled.confirm).toBeUndefined();
    expect(runs).toHaveLength(1);
    expect(runs[0]).toContain("--dry-run");

    const synced = (await call<Outcome>("POST", "/api/run", { argv: ["sync"] })).body;
    expect(synced.result?.unchanged.map((u) => u.reason_code)).toEqual(["sync_busy"]);
    expect(runs).toHaveLength(2);
    expect(Date.now() - started).toBeLessThan(20_000);
    expect(stderr).not.toHaveBeenCalled();
  } finally {
    stderr.mockRestore();
  }
  expect(fx.policy()).toBe(policy);
});

it("applies a wide change only with a plan the server issued for that exact argv, once and while it is fresh", async () => {
  const { call, fx } = await start();
  const policy = fx.policy();
  const argv = ["deny", "skill:pr"];
  const apply = (body: unknown) => call<Outcome>("POST", "/api/run", body);
  const ask = async () => (await call<Outcome>("POST", "/api/toggle", { project: "", item: "skill:pr", agents: ALL })).body;

  // yes alone is not a confirmation: a wide change still comes back as a plan
  const asked = (await apply({ argv, yes: true })).body;
  expect(asked.plan).toBeDefined();
  expect(asked.result?.status).toBe("planned");
  expect((await apply({ argv, plan: "0".repeat(32) })).status).toBe(409);
  expect(fx.policy()).toBe(policy);

  const plan = await ask();
  expect((await apply({ argv: ["deny", "skill:to-spec"], plan: plan.plan })).status).toBe(409);
  expect(fx.policy()).toBe(policy);
  // a rejected try uses the plan up
  expect((await apply({ argv, plan: plan.plan })).status).toBe(409);

  const again = await ask();
  expect((await apply({ argv, plan: again.plan })).body.result?.status).toBe("applied");
  const applied = fx.policy();
  expect(applied).not.toBe(policy);
  expect((await apply({ argv, plan: again.plan })).status).toBe(409);
  expect(fx.policy()).toBe(applied);

  const stale = await ask();
  expect(stale.plan).toBeDefined();
  const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 10 * 60_000);
  try {
    expect((await apply({ argv, plan: stale.plan })).status).toBe(409);
  } finally {
    clock.mockRestore();
  }
});

it("answers a malformed request URL with an error and keeps serving", async () => {
  const { base, call } = await start();
  const { port } = new URL(base);
  const get = (path: string) => new Promise<number>((resolve, reject) => {
    request({ host: "127.0.0.1", port: Number(port), path, method: "GET" }, (res) => {
      res.resume();
      resolve(res.statusCode ?? 0);
    }).on("error", reject).end();
  });
  for (const path of ["//", "//["]) expect(await get(path), path).toBeGreaterThanOrEqual(400);
  expect((await call("GET", "/api/overview")).status).toBe(200);
});

it("charts a sync whose render failed as failed, and keeps Last good hub sync on the last run that finished", async () => {
  const failing: Runner = async (cmd, args) => {
    if (cmd === "claude" && args[1] === "add-json") throw new Error("adapter exploded");
    return okRunner(cmd, args);
  };
  const { call, fx } = await start(`${BASE_POLICY}\n[mcp.demo]\ncommand = "demo"\n`);
  const sync = async () => (await call<Outcome>("POST", "/api/run", { argv: ["sync"] })).body;
  const trends = async () => (await call<Trends>("GET", "/api/trends?days=7")).body;

  fx.deps.run = failing;
  fx.deps.clock = () => new Date("2026-11-01T10:00:00Z");
  expect((await sync()).result?.needs_you.map((n) => n.reason_code)).toContain("render_failed");
  const broken = await trends();
  expect(broken.totals).toMatchObject({ syncRuns: 1, syncFailed: 1, lastOkSync: null });
  expect(broken.sync.at(-1)).toMatchObject({ ok: 0, failed: 1 });

  fx.deps.run = okRunner;
  fx.deps.clock = () => new Date("2026-11-01T13:00:00Z");
  expect((await sync()).result?.needs_you.map((n) => n.reason_code)).not.toContain("render_failed");
  const fixed = await trends();
  expect(fixed.totals).toMatchObject({ syncRuns: 2, syncFailed: 1, lastOkSync: "2026-11-01T13:00:00Z" });
  expect(fixed.sync.at(-1)).toMatchObject({ ok: 1, failed: 1 });
});

it("an unconfigured device has no memory repo and nothing waiting on anyone", async () => {
  const { call } = await start();
  expect((await call<MemoryView>("GET", "/api/memory")).body).toMatchObject({ installed: false, needs: [] });
});

it("reports a memory repo it cannot read as Needs you, without a path", async () => {
  const { call, fx } = await withMemory();
  writeFileSync(join(fx.home, "agent-memory", "memory.toml"), "central = \n");
  const m = (await call<MemoryView>("GET", "/api/memory")).body;
  expect(m.installed).toBe(false);
  expect(m.needs).toEqual([expect.objectContaining({ reason_code: "memory_unreadable", count: 1 })]);
  const text = JSON.stringify(m);
  for (const path of [fx.home, fx.home.replace(/\\/g, "/"), "agent-memory"]) expect(text).not.toContain(path);
});
