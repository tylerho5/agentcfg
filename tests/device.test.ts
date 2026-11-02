import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { listLibrary, loadDevice } from "../src/device.js";
import { tempDir } from "./helpers/git.js";

let saved: [string | undefined, string | undefined];
let home: string;
beforeEach(() => {
  saved = [process.env.HOME, process.env.USERPROFILE];
  home = tempDir();
  process.env.HOME = process.env.USERPROFILE = home;
});
afterEach(() => {
  for (const [k, v] of [["HOME", saved[0]], ["USERPROFILE", saved[1]]] as const) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

describe("device", () => {
  it("loads device.toml from the config dir, expanding ~ and {home}", () => {
    mkdirSync(join(home, ".config/agentcfg"), { recursive: true });
    writeFileSync(join(home, ".config/agentcfg/device.toml"),
      `device = "mac"\nrepo = "{home}/skills"\nsearch_roots = ["~/code", "/srv/dev"]\n`);
    expect(loadDevice()).toEqual({
      device: "mac", repo: join(home, "skills"), searchRoots: [join(home, "code"), resolve("/srv/dev")], linkKind: "symlink",
    });
  });

  it("lists top-level and installed/<author> skills; a top-level name wins", () => {
    const lib = join(home, "lib");
    for (const d of ["pr", "installed/acme/pr", "installed/acme/tool", "notes"]) mkdirSync(join(lib, d), { recursive: true });
    for (const d of ["pr", "installed/acme/pr", "installed/acme/tool"]) writeFileSync(join(lib, d, "SKILL.md"), "");
    expect(Object.fromEntries(listLibrary(lib))).toEqual({ pr: join(lib, "pr"), tool: join(lib, "installed/acme/tool") });
  });
});
