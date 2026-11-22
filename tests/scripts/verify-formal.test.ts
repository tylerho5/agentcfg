import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { git, initRepo, tempDir } from "../helpers/git.js";

const script = pathToFileURL(resolve("scripts/verify-formal.mjs")).href;
const vf = await import(script);

const tla = (src: string) => `---- MODULE M ----\n(* Sources followed:\n     ${src}\n*)\nVARIABLES x\n(* src/unrelated.ts *)\n`;
const lean = (src: string) => `/-!\nSources: ${src}\n-/\nnamespace M\nend M\n`;

function fixture(): string {
  const root = tempDir();
  mkdirSync(join(root, "tla"));
  mkdirSync(join(root, "lean/Model"), { recursive: true });
  writeFileSync(join(root, "tla/Alpha.tla"), tla("src/sync.ts:10-20 src/repo.ts:3"));
  writeFileSync(join(root, "tla/Alpha.matrix"), "spec Alpha.tla\n");
  writeFileSync(join(root, "tla/Alpha.mutations"), "");
  writeFileSync(join(root, "tla/Orphan.tla"), tla("src/sync.ts"));
  writeFileSync(join(root, "lean/Model/Beta.lean"), lean("`src/output.ts:1`"));
  writeFileSync(join(root, "lean/Model/Beta.statements"), "");
  return root;
}

describe("model discovery", () => {
  test("reads the source files a header names and stops at the end of the header", () => {
    const root = fixture();
    const models = vf.discoverModels(root);
    expect(models.map((m: { name: string }) => m.name)).toEqual(["Alpha", "Beta"]);
    expect(models[0].sources).toEqual(["src/sync.ts", "src/repo.ts"]);
    expect(models[1].sources).toEqual(["src/output.ts"]);
  });
});

describe("--changed selection", () => {
  test("picks a model whose header names a changed file", () => {
    const models = vf.discoverModels(fixture());
    expect(vf.selectChanged(models, ["src/output.ts"]).map((m: { name: string }) => m.name)).toEqual(["Beta"]);
  });

  test("picks a model when its own matrix changes", () => {
    const models = vf.discoverModels(fixture());
    expect(vf.selectChanged(models, ["tla/Alpha.matrix"]).map((m: { name: string }) => m.name)).toEqual(["Alpha"]);
  });

  test("picks nothing when no listed file changed", () => {
    const models = vf.discoverModels(fixture());
    expect(vf.selectChanged(models, ["src/cli.ts", "README.md"])).toEqual([]);
  });
});

describe("matrix tiers", () => {
  const text = "spec A.tla\nrun big | N=3\n#@ smoke\nspec A.tla\nrun small | N=1\n";

  test("the full tier is the part above the marker and smoke is the part below", () => {
    expect(vf.matrixTier(text, "full")).toBe("spec A.tla\nrun big | N=3\n");
    expect(vf.matrixTier(text, "smoke")).toBe("\nspec A.tla\nrun small | N=1\n");
  });

  test("a matrix with no smoke section fails the smoke tier", () => {
    expect(() => vf.matrixTier("spec A.tla\n", "smoke")).toThrow("smoke");
  });
});

describe("the shipped matrices", () => {
  test("each ends with a smoke section that has a run for every block and only reach lines of its own runs", () => {
    const names = readdirSync("tla").filter((f) => f.endsWith(".matrix"));
    expect(names.length).toBeGreaterThan(0);
    for (const name of names) {
      const text = readFileSync(join("tla", name), "utf8");
      const smoke = vf.matrixTier(text, "smoke") as string;
      expect(vf.matrixTier(text, "full")).not.toContain("#@");
      const blocks = smoke.split(/^spec /m).slice(1);
      expect(blocks.length, name).toBe((vf.matrixTier(text, "full") as string).split(/^spec /m).length - 1);
      for (const block of blocks) {
        const runs = [...block.matchAll(/^run (\S+) \|/gm)].map((m) => m[1]);
        expect(runs.length, name).toBe(1);
        for (const m of block.matchAll(/^reach \S+ \| (\S+)/gm)) expect(runs, name).toContain(m[1]);
      }
    }
  });
});

describe("command line", () => {
  let out: string;
  let err: string;
  beforeEach(() => {
    out = "";
    err = "";
    vi.spyOn(process.stdout, "write").mockImplementation((s) => ((out += String(s)), true));
    vi.spyOn(process.stderr, "write").mockImplementation((s) => ((err += String(s)), true));
  });
  afterEach(() => vi.restoreAllMocks());

  test("no model and no --all lists the models and exits without needing SKILL_DIR", () => {
    expect(vf.main([], {}, fixture())).toBe(0);
    expect(out).toContain("Alpha");
    expect(out).toContain("Beta");
    expect(out).toContain("--changed");
  });

  test("an unknown model is refused with the list", () => {
    expect(vf.main(["Nope"], {}, fixture())).toBe(2);
    expect(err).toContain("unknown model: Nope");
    expect(err).toContain("Alpha");
  });

  test("--mutations alone is refused", () => {
    expect(vf.main(["--mutations"], {}, fixture())).toBe(2);
    expect(err).toContain("--mutations needs a model name or --all");
  });

  test("a named model stops with a clear message when SKILL_DIR is unset", () => {
    expect(vf.main(["Alpha"], {}, fixture())).toBe(2);
    expect(out).toContain("Verifying Alpha (smoke)");
    expect(err).toContain("SKILL_DIR");
  });

  test("--full is reported in the tier", () => {
    vf.main(["Alpha", "--full"], {}, fixture());
    expect(out).toContain("Verifying Alpha (full)");
  });

  test("--changed verifies only the models whose header names a file changed against origin/main", () => {
    const root = initRepo();
    mkdirSync(join(root, "tla"));
    writeFileSync(join(root, "tla/Alpha.tla"), tla("src/sync.ts"));
    writeFileSync(join(root, "tla/Alpha.matrix"), "spec Alpha.tla\n");
    writeFileSync(join(root, "tla/Gamma.tla"), tla("src/repo.ts"));
    writeFileSync(join(root, "tla/Gamma.matrix"), "spec Gamma.tla\n");
    git(root, "add", ".");
    git(root, "commit", "-q", "-m", "models");
    git(root, "update-ref", "refs/remotes/origin/main", "HEAD");
    mkdirSync(join(root, "src"));
    writeFileSync(join(root, "src/repo.ts"), "export {};\n");
    git(root, "add", ".");

    expect(vf.main(["--changed"], {}, root)).toBe(2);
    expect(out).toContain("Verifying Gamma (smoke)");
    expect(out).not.toContain("Alpha");
  });

  test("--changed with no matching change does nothing and succeeds", () => {
    const root = initRepo();
    mkdirSync(join(root, "tla"));
    writeFileSync(join(root, "tla/Alpha.tla"), tla("src/sync.ts"));
    writeFileSync(join(root, "tla/Alpha.matrix"), "spec Alpha.tla\n");
    git(root, "add", ".");
    git(root, "commit", "-q", "-m", "models");
    git(root, "update-ref", "refs/remotes/origin/main", "HEAD");

    expect(vf.main(["--changed"], {}, root)).toBe(0);
    expect(out).toContain("Nothing to verify");
  });
});
