import { mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { run } from "../../src/cli.js";
import { NAME } from "../../src/name.js";
import { resetProjectCache } from "../../src/memory/strategies.js";
import { tempDir } from "../helpers/git.js";

const PI_TOML = (root: string) => `
central = "device:hub"
[stores.claude]
enabled = false
[stores.pi]
enabled = false
root = "${root}/pi/memory"
folders = "*"
project = { strategy = "jsonl-field", files = "{root}/../sessions/{name}/*.jsonl", field = "cwd", line = "first" }
folder_for = { template = "{root}/{slug}", slug = { replace = [["^[/\\\\\\\\]", ""], ["[/\\\\\\\\:]", "-"]], prefix = "--", suffix = "--" } }
[stores.broken]
root = "x"
`;

const ENV_KEYS = ["HOME", "USERPROFILE"];
let dir: string;
let home: string;
let saved: Record<string, string | undefined>;

const slug = (p: string) => `--${p.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`;
const folder = (name: string) => join(dir, "pi/memory", name);

function session(name: string, cwd: string) {
  mkdirSync(join(dir, "pi/sessions", name), { recursive: true });
  writeFileSync(join(dir, "pi/sessions", name, "s.jsonl"), JSON.stringify({ cwd }) + "\n");
}

function snapshot(root: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (d: string) => {
    for (const e of readdirSync(d)) {
      const p = join(d, e);
      if (statSync(p).isDirectory()) {
        out[p] = "<dir>";
        walk(p);
      } else out[p] = readFileSync(p, "utf8");
    }
  };
  walk(root);
  return out;
}

beforeEach(() => {
  resetProjectCache();
  saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  dir = tempDir();
  home = join(dir, "home");
  const repo = join(dir, "memory-repo");
  mkdirSync(repo, { recursive: true });
  mkdirSync(join(home, ".config", NAME), { recursive: true });
  writeFileSync(join(repo, "memory.toml"), PI_TOML(dir));
  writeFileSync(
    join(home, ".config", NAME, "device.toml"),
    `device = "macbook"\nrepo = ${JSON.stringify(join(home, "skills"))}\nmemory_repo = ${JSON.stringify(repo)}\n`,
  );
  Object.assign(process.env, { HOME: home, USERPROFILE: home });

  const good = join(home, "good");
  mkdirSync(good, { recursive: true });
  mkdirSync(folder(slug(good)), { recursive: true });
  session(slug(good), good);
  mkdirSync(folder("--no-session--"), { recursive: true });
  const odd = join(home, "odd");
  mkdirSync(odd, { recursive: true });
  mkdirSync(folder("--wrong-name--"), { recursive: true });
  session("--wrong-name--", odd);
});

afterEach(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

const check = (...argv: string[]) => run(["memory", "check-store", ...argv, "--json"], { env: process.env, cwd: home });

describe("memory check-store", () => {
  it("reports each folder, flags unresolved and non-round-tripping ones, and writes nothing", async () => {
    const before = snapshot(dir);
    const r = await check("pi");
    expect(r.code).toBe(1);
    const out = JSON.parse(r.stdout);
    expect(out.needs_you.map((n: { reason_code: string }) => n.reason_code).sort()).toEqual([
      "memory_folder_unresolved", "memory_roundtrip_mismatch",
    ]);
    expect(out.folders).toHaveLength(3);
    expect(out.folders.find((f: { folder: string }) => f.folder === folder(slug(join(home, "good"))))).toMatchObject({
      project: join(home, "good"), key: "home/good", roundTrip: true,
    });
    expect(out.folders.find((f: { folder: string }) => f.folder === folder("--wrong-name--"))).toMatchObject({ key: "home/odd", roundTrip: false });
    expect(out.effect.map((e: { after: string }) => e.after).sort()).toEqual(["home/good", "home/odd", "unresolved"]);
    expect(snapshot(dir)).toEqual(before);
  });

  it.each([["nope"], ["broken"]])("refuses store id %s", async (id) => {
    const r = await check(id);
    expect(r.code).toBe(2);
    expect(JSON.parse(r.stdout).needs_you[0].action).toContain(id);
  });

  it("reads --config before any memory repo is installed", async () => {
    rmSync(join(home, ".config", NAME, "device.toml"));
    const r = await check("pi", "--config", join(dir, "memory-repo", "memory.toml"));
    expect(r.code).toBe(1);
    expect(JSON.parse(r.stdout).folders).toHaveLength(3);
    expect((await check("pi", "--config", join(dir, "absent.toml"))).code).toBe(2);
  });

  it("refuses with the install action when the device has no memory repo", async () => {
    writeFileSync(join(home, ".config", NAME, "device.toml"), `device = "macbook"\nrepo = ${JSON.stringify(join(home, "skills"))}\n`);
    const r = await check("pi");
    expect(r.code).toBe(2);
    expect(JSON.parse(r.stdout).needs_you[0].action).toContain("agentcfg memory install");
  });
});
