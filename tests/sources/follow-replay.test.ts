import { readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { run } from "../../src/cli.js";
import { parsePolicy } from "../../src/policy/parse.js";
import { sync } from "../../src/sync.js";
import { git, tempDir } from "../helpers/git.js";
import { device, remote, skillFolder, type Dev } from "../helpers/two-clone.js";
import { makeUpstream } from "../helpers/upstream.js";

const ENV_KEYS = ["HOME", "USERPROFILE", "CLAUDE_CONFIG_DIR", "CODEX_HOME", "PI_CODING_AGENT_DIR", "GIT_CONFIG_NOSYSTEM", "GIT_CONFIG_GLOBAL"];
let saved: Record<string, string | undefined>;
let root: string;

beforeEach(() => {
  saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  root = tempDir();
});

afterEach(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

const grilling = (body: string) => ({ "skills/cat/grilling/SKILL.md": `---\nname: grilling\n---\n${body}\n` });
const policy = (repo: string, pin: string) =>
  `[targets]\neverywhere = { repos = "*" }\n\n[sources.matt]\nrepo = ${JSON.stringify(repo)}\nfollow = true\npin = "${pin}"\npick = ["grilling"]\nmodes = { claude = "flat", codex = "flat", pi = "flat" }\n\n[[rule]]\ngive = ["source:matt"]\nto = "everywhere"\n`;
// device() writes the clone path raw into TOML, which a Windows path's backslashes break.
const dev = (name: string, bare: string) => {
  const d = device(root, name, bare);
  writeFileSync(join(d.home, ".config/agentcfg/device.toml"), `device = "${name}"\nrepo = ${JSON.stringify(d.clone)}\nsearch_roots = []\n`);
  return d;
};
const syncOn = (d: Dev) => (d.use(), sync({ scope: "all", quiet: false }, d.deps()));
const sh = (d: Dev, ...argv: string[]) => (d.use(), run([...argv, "--yes"], d.deps()));

type Offline = "sync" | "sync with an adoption" | "update";

describe("a followed source when two devices race", { timeout: 60_000 }, () => {
  it.each<[string, Offline, { pin: "rolledBack" | "head"; follow: boolean; beta: boolean }]>([
    ["an automatic follow move yields to a rollback", "sync", { pin: "rolledBack", follow: false, beta: false }],
    ["a sync commit drops its follow move and keeps its adoption", "sync with an adoption", { pin: "rolledBack", follow: false, beta: true }],
    ["a deliberate source update still replays over the rollback", "update", { pin: "head", follow: true, beta: false }],
  ])("%s", async (_n, offline, want) => {
    const up = makeUpstream(grilling("a"));
    const rolledBack = up.head();
    const bare = remote(root, policy(up.url, up.commit(grilling("b"))));
    const a = dev("a", bare);
    const b = dev("b", bare);
    await syncOn(a);
    await syncOn(b);
    const head = up.commit(grilling("c"));

    b.use();
    git(b.clone, "remote", "set-url", "origin", "http://127.0.0.1:9/x.git");
    if (offline === "update") expect((await sh(b, "source", "update", "matt")).code).toBe(0);
    else {
      if (offline === "sync with an adoption") skillFolder(join(b.home, ".claude/skills"), "beta");
      expect((await syncOn(b)).pushed).toBe(false);
    }
    expect(readFileSync(join(b.clone, "agentcfg.toml"), "utf8")).toContain(head);

    expect((await sh(a, "source", "update", "matt", "--to", rolledBack)).code).toBe(0);

    b.use();
    git(b.clone, "remote", "set-url", "origin", bare);
    const r = await syncOn(b);
    expect(r.needsYou.map((n) => n.reason_code)).not.toContain("diverged_clone");
    const shared = parsePolicy(git(bare, "show", "main:agentcfg.toml"), ["beta"]).policy;
    const wantPin = want.pin === "head" ? head : rolledBack;
    expect(shared.sources["matt"]).toMatchObject({ pin: wantPin, follow: want.follow });
    expect(shared.rules.some((x) => x.verb === "give" && x.items.includes("skill:beta"))).toBe(want.beta);
    expect(realpathSync(join(b.home, ".claude", "skills", "grilling"))).toContain(join("pins", wantPin));
  });
});
