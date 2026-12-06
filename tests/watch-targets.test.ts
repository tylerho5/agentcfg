import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { watchTargets } from "../src/hooks/watch.js";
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

it("watches the device file, so a [homes] edit starts a sync while the watcher is idle", async () => {
  const cfg = join(home, ".config/agentcfg");
  mkdirSync(cfg, { recursive: true });
  writeFileSync(join(cfg, "device.toml"), `device = "mac"\nrepo = "~/skills"\n`);
  const targets = (await watchTargets({ HOME: home, USERPROFILE: home })).map((t) => t.path);
  expect(targets).toContain(join(cfg, "device.toml"));
});

it("keeps watching a device file that fails to parse, so the edit that repairs it starts a sync", async () => {
  const cfg = join(home, ".config/agentcfg");
  mkdirSync(cfg, { recursive: true });
  writeFileSync(join(cfg, "device.toml"), `device = "mac"\nrepo = "~/skills"\n\n[homes]\nclaude = "relative"\n`);
  const targets = (await watchTargets({ HOME: home, USERPROFILE: home })).map((t) => t.path);
  expect(targets).toEqual([join(cfg, "device.toml")]);
});
