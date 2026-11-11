import { chmodSync, existsSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Runner } from "../../src/exec.js";
import { readJournal } from "../../src/journal.js";
import { NAME } from "../../src/name.js";
import { exitCode } from "../../src/output.js";
import { ensurePinTree, fetchSource, pinTree } from "../../src/sources/cache.js";
import { status } from "../../src/status.js";
import { sync, type SyncResult } from "../../src/sync.js";
import { BASE_POLICY, setupCli, type Fixture } from "../helpers/cli-fixture.js";
import { git } from "../helpers/git.js";
import { makeUpstream, type Upstream } from "../helpers/upstream.js";

let fx: Fixture;
let ssh: string | undefined;

beforeEach(() => {
  ssh = process.env.GIT_SSH_COMMAND;
});

afterEach(() => {
  if (ssh === undefined) delete process.env.GIT_SSH_COMMAND;
  else process.env.GIT_SSH_COMMAND = ssh;
  fx?.restore();
});

const grilling = (body = "a") => ({ "skills/cat/grilling/SKILL.md": `---\nname: grilling\n---\n${body}\n`, "skills/cat/other/SKILL.md": "---\nname: other\n---\n" });
const GIVE = '\n[[rule]]\ngive = ["source:matt"]\nto = "everywhere"\n';

function flatPolicy(repo: string, pin: string) {
  return `${BASE_POLICY}\n[sources.matt]\nrepo = ${JSON.stringify(repo)}\npin = "${pin}"\npick = ["grilling"]\nmodes = { claude = "flat", codex = "flat", pi = "flat" }\n${GIVE}`;
}

const sync_ = (): Promise<SyncResult> => sync({ scope: "all", quiet: false }, fx.deps);
const needs = (r: { needsYou: { reason_code: string }[] }) => r.needsYou.map((n) => n.reason_code);

function failingSsh(message: string) {
  const script = join(fx.home, "ssh.sh");
  writeFileSync(script, `#!/bin/sh\necho "${message}" >&2\nexit 255\n`);
  chmodSync(script, 0o755);
  process.env.GIT_SSH_COMMAND = `sh ${script}`;
}

describe("sources in sync and status", { timeout: 30_000 }, () => {
  let up: Upstream;
  let head0: string;

  beforeEach(() => {
    up = makeUpstream(grilling());
    head0 = up.head();
  });

  it("sync links the pinned source and holds the pin", async () => {
    fx = setupCli(flatPolicy(up.url, head0));
    const first = await sync_();
    expect(needs(first)).toEqual([]);
    const link = join(fx.home, ".claude", "skills", "grilling");
    expect(realpathSync(link)).toContain(join("pins", head0));
    up.commit(grilling("b"));
    await sync_();
    expect(realpathSync(link)).toContain(join("pins", head0));
    expect(fx.policy()).toContain(`pin = "${head0}"`);
  });

  it("status reports a source that is behind", async () => {
    fx = setupCli(flatPolicy(up.url, head0));
    await sync_();
    up.commit(grilling("b"));
    await sync_();
    const r = await status(fx.deps);
    expect(exitCode(r)).toBe(1);
    const behind = r.needsYou.find((n) => n.reason_code === "source_behind");
    expect(behind?.action).toContain("1 commit");
    expect(behind?.action).toContain("grilling");
    expect(r.next).toContain(`${NAME} source diff matt`);
    expect(r.effect).toContainEqual(expect.objectContaining({ item: "source:matt", agent: "all", layer: "source", before: head0.slice(0, 7), after: head0.slice(0, 7) }));
  });

  it("a pin the upstream no longer holds keeps serving and is reported", async () => {
    fx = setupCli(flatPolicy(up.url, head0));
    await sync_();
    const rewritten = makeUpstream(grilling("rewritten"));
    git(up.bare, "fetch", "-q", rewritten.bare, "+main:refs/heads/main");
    const link = join(fx.home, ".claude", "skills", "grilling");
    const r = await sync_();
    expect(needs(r)).toContain("source_pin_missing");
    expect(r.needsYou.find((n) => n.reason_code === "source_pin_missing")?.action).toContain(`${NAME} source update matt --to`);
    expect(realpathSync(link)).toContain(join("pins", head0));
  });

  it("offline keeps the last good state", async () => {
    fx = setupCli(flatPolicy("ssh://offline.invalid/o/matt.git", head0));
    expect((await fetchSource("matt", up.url)).state).toBe("ok");
    await ensurePinTree("matt", head0);
    failingSsh("ssh: Could not resolve hostname offline.invalid");
    const r = await sync_();
    expect(r.needsYou.filter((n) => n.reason_code.startsWith("source_"))).toEqual([]);
    expect(r.unchanged.map((u) => u.reason_code)).toContain("source_offline");
    expect(realpathSync(join(fx.home, ".claude", "skills", "grilling"))).toContain(join("pins", head0));
  });

  it("auth failure names the URL, never a token", async () => {
    fx = setupCli(flatPolicy("ssh://git@github.com/o/private.git", head0));
    failingSsh("git@github.com: Permission denied (publickey).");
    const r = await sync_();
    const auth = r.needsYou.filter((n) => n.reason_code === "source_auth");
    expect(auth).toHaveLength(1);
    expect(auth[0]!.action).toContain("github.com/o/private");
    expect(auth[0]!.action).not.toContain("git@");
    expect(existsSync(pinTree("matt", head0))).toBe(false);
  });

  it("native render runs through the runner", async () => {
    const sp = makeUpstream({ ".claude-plugin/plugin.json": '{ "name": "superpowers" }\n', "skills/brainstorming/SKILL.md": "---\nname: brainstorming\n---\n" });
    const policy = `${BASE_POLICY}\n[sources.superpowers]\nrepo = ${JSON.stringify(sp.url)}\npin = "${sp.head()}"\nmodes = { claude = "native" }\n\n[[rule]]\ngive = ["source:superpowers"]\nto = "everywhere"\n`;
    fx = setupCli(policy);
    const calls: string[] = [];
    const run: Runner = async (cmd, args) => {
      calls.push([cmd, ...args].join(" "));
      return { status: 0, stdout: "", stderr: "" };
    };
    const r = await sync({ scope: "all", quiet: false }, { ...fx.deps, run });
    expect(calls).toContain("claude plugin install superpowers@agentcfg-superpowers");
    expect(r.render).toContainEqual(expect.objectContaining({ destination: "native:claude:superpowers", state: "applied" }));
    const applied = readJournal().filter((e) => e.event === "applied" && e.item === "source:superpowers");
    expect(applied.length).toBeGreaterThan(0);
    expect(readFileSync(join(fx.home, ".cache", NAME, "sources", "superpowers", ".claude-plugin", "marketplace.json"), "utf8")).toContain(`./pins/${sp.head()}`);
  });
});
