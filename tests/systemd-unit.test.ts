import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Runner } from "../src/exec.js";
import type { Launch } from "../src/hooks/launch.js";
import { installServices } from "../src/hooks/timer.js";
import { loadState } from "../src/state.js";
import { tempDir } from "./helpers/git.js";

const ENV_KEYS = ["HOME", "USERPROFILE", "XDG_CONFIG_HOME"];
let saved: Record<string, string | undefined>;
let home: string;

beforeEach(() => {
  saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  home = join(tempDir(), "home");
  delete process.env.XDG_CONFIG_HOME;
  Object.assign(process.env, { HOME: home, USERPROFILE: home });
});

afterEach(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

describe("systemd units", () => {
  it("escapes $ so ExecStart passes the literal path", async () => {
    const run: Runner = async () => ({ status: 0, stdout: "", stderr: "" });
    const launch: Launch = { node: "/opt/$lodge/node", cli: "/opt/a/cli.js" };
    await installServices(launch, { run, platform: "linux", state: loadState(), uid: 501 });
    const unit = readFileSync(join(home, ".config/systemd/user/agentcfg-sync.service"), "utf8");
    expect(unit).toContain(`ExecStart="/opt/$$lodge/node"`);
    expect(unit).not.toContain(`"/opt/$lodge/node"`);
  });
});
