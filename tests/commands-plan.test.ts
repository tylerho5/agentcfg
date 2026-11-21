import { mkdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { run } from "../src/cli.js";
import { exportPatchCommand } from "../src/commands/query.js";
import { treeHash, withStamp } from "../src/render/exports.js";
import { git } from "./helpers/git.js";
import { BASE_POLICY, setupCli, writeSkill, type Fixture } from "./helpers/cli-fixture.js";

let fx: Fixture;
const cmd = (...argv: string[]) => run(argv, fx.deps);
const BILLING = "repo:github.com/acme/billing-worker";

afterEach(() => fx?.restore());

describe("A11: sync --dry-run previews the sync and writes nothing", () => {
  beforeEach(() => {
    const policy = BASE_POLICY.replace('[exports]\nbilling = { pr = "mirror" }\n', "");
    fx = setupCli(policy);
    const dir = join(fx.home, ".claude/skills");
    writeSkill(dir, "trace-search");
    const old = new Date("2026-10-01T00:00:00Z");
    for (const p of [join(dir, "trace-search/SKILL.md"), join(dir, "trace-search")]) utimesSync(p, old, old);
  });

  it("reports the planned adoption, grant and rendered config, and writes nothing", async () => {
    const head = git(fx.bare, "rev-parse", "main");
    const r = await cmd("sync", "--dry-run", "--json");
    const out = JSON.parse(r.stdout) as {
      status: string; planned: never; effect: { item: string; agent: string; layer: string; before: string; after: string; state: string }[];
    };
    expect(out.status).toBe("planned");
    expect(out.effect).toContainEqual(expect.objectContaining({ item: "skill:trace-search", layer: "source", before: "harness folder", after: "library link", state: "planned" }));
    expect(out.effect).toContainEqual(expect.objectContaining({ item: "skill:trace-search", layer: "policy", before: "unselected", after: "given", state: "planned" }));
    expect(out.effect).toContainEqual(expect.objectContaining({ item: "skill:pr", agent: "claude", layer: "config", before: "absent", after: "linked", state: "planned" }));
    expect(git(fx.bare, "rev-parse", "main")).toBe(head);
    expect(fx.policy()).not.toContain("trace-search");
    expect(git(fx.clone, "status", "--porcelain")).toBe("");
  });

  it("keeps --here to the current checkout and to user scope outside a repo", async () => {
    const here = await run(["sync", "--dry-run", "--here", "--json"], { ...fx.deps, cwd: fx.billing });
    const config = (JSON.parse(here.stdout) as { effect: { scope: string; layer: string }[] }).effect.filter((x) => x.layer === "config");
    expect(config.length).toBeGreaterThan(0);
    for (const e of config) expect(["user", BILLING]).toContain(e.scope);

    const outside = await run(["sync", "--dry-run", "--here", "--json"], { ...fx.deps, cwd: fx.home });
    const scopes = (JSON.parse(outside.stdout) as { effect: { layer: string; scope: string }[] }).effect.filter((x) => x.layer === "config").map((x) => x.scope);
    expect(scopes.every((s) => s === "user")).toBe(true);
  });

  it("exits 2 for a preview of a change that still needs --yes, and writes nothing", async () => {
    const before = fx.policy();
    const wide = await cmd("give", "skill:humanizer", "--to", "everywhere", "--dry-run", "--json");
    expect(wide.code).toBe(2);
    expect((JSON.parse(wide.stdout) as { status: string }).status).toBe("planned");
    expect(fx.policy()).toBe(before);
  });
});

const EXPORT_POLICY = BASE_POLICY.replace("billing = { pr = \"mirror\" }", "billing-worker = { pr = \"mirror\" }");

describe("A13: export-patch produces the patch status points at", () => {
  beforeEach(() => {
    fx = setupCli(EXPORT_POLICY);
    const dir = join(fx.billing, ".claude/skills/pr");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "SKILL.md"), "---\nname: pr\ndescription: old\n---\n\nOld body.\n");
  });

  it("prints a patch that brings the exported copy up to the library master", async () => {
    const out = await exportPatchCommand({ argv: [], flags: { json: false, dryRun: false, yes: false }, deps: fx.deps }, "skill:pr", { repo: "billing-worker" });
    if ("patch" in out === false) throw new Error(`expected a patch, got ${JSON.stringify(out)}`);
    expect(out.result.status).toBe("no_change");
    expect(out.result.effect).toContainEqual(expect.objectContaining({ item: "skill:pr", scope: BILLING, layer: "source" }));
    expect(out.patch).toContain("--- a/.claude/skills/pr/SKILL.md");
    expect(out.patch).toContain("+description: test");
    expect(out.patch).toContain("+  generated-from:");
    expect(readFileSync(join(fx.billing, ".claude/skills/pr/SKILL.md"), "utf8")).toContain("Old body.");
  });

  it("names the command in the status action for a stale export", async () => {
    const dir = join(fx.billing, ".claude/skills/pr");
    const head = git(fx.clone, "rev-parse", "HEAD");
    writeFileSync(join(dir, "SKILL.md"), withStamp(readFileSync(join(dir, "SKILL.md"), "utf8"), `${head}:${treeHash(dir)}`));
    writeFileSync(join(fx.clone, "pr", "SKILL.md"), `${readFileSync(join(fx.clone, "pr", "SKILL.md"), "utf8")}\nNew line.\n`);
    git(fx.clone, "commit", "-qam", "library edit");
    const r = await cmd("status", "--json");
    const out = JSON.parse(r.stdout) as { needs_you: { reason_code: string; action: string }[] };
    const n = out.needs_you.find((x) => x.reason_code === "export_library_ahead");
    expect(n?.action).toContain("agentcfg export-patch pr --repo billing-worker");
  });
});

describe("sync --dry-run previews MCP removals", () => {
  const grant = '\n[[rule]]\ngive = ["mcp:ctx"]\nto   = "pi-only"\n';
  beforeEach(() => {
    fx = setupCli(`[mcp.ctx]\ncommand = "npx"\n\n${BASE_POLICY}${grant}`);
  });

  it("lists a server the sync would remove", async () => {
    expect((await cmd("sync", "--yes")).code).toBe(0);
    writeFileSync(join(fx.clone, "agentcfg.toml"), fx.policy().replace(grant, "\n"));
    const out = JSON.parse((await cmd("sync", "--dry-run", "--json")).stdout) as { effect: { item: string; agent: string; layer: string; before: string; after: string }[] };
    expect(out.effect).toContainEqual(expect.objectContaining({ item: "mcp:ctx", agent: "pi", layer: "config", before: "enabled", after: "absent" }));
  });
});
