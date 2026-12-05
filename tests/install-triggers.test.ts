import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadDevice } from "../src/device.js";
import { installDevice } from "../src/install.js";
import { loadState } from "../src/state.js";
import { installFixture, restoreEnv, saveEnv } from "./helpers/install.js";

let saved: Record<string, string | undefined>;
beforeEach(() => {
  saved = saveEnv();
});
afterEach(() => restoreEnv(saved));

const plist = (home: string, name: string) => join(home, "Library/LaunchAgents", `com.agentcfg.${name}.plist`);
const hook = (home: string) => join(home, "code/proj/.git/hooks/post-checkout");

describe("install triggers", () => {
  it("installs nothing that runs on its own without a flag", async () => {
    const f = installFixture();
    const r = await installDevice({ repoUrl: f.bare }, f.deps);
    expect(r.status).not.toBe("refused");
    expect(loadDevice().triggers).toEqual({ timer: false, watch: false, gitHooks: false, serve: false });
    expect(existsSync(plist(f.home, "sync"))).toBe(false);
    expect(existsSync(plist(f.home, "watch"))).toBe(false);
    expect(f.calls.filter((c) => c[0] === "launchctl" && c[1] === "bootstrap")).toEqual([]);
    expect(existsSync(hook(f.home))).toBe(false);
  }, 30_000);

  it("adds a trigger with its flag, keeps it on a bare rerun and removes it with --no-<flag>", async () => {
    const f = installFixture();
    await installDevice({ repoUrl: f.bare, triggers: { watch: true } }, f.deps);
    expect(existsSync(plist(f.home, "watch"))).toBe(true);
    expect(existsSync(plist(f.home, "sync"))).toBe(false);

    await installDevice({ repoUrl: f.bare }, f.deps);
    expect(loadDevice().triggers!.watch).toBe(true);
    expect(existsSync(plist(f.home, "watch"))).toBe(true);

    f.calls.length = 0;
    const off = await installDevice({ repoUrl: f.bare, triggers: { watch: false } }, f.deps);
    expect(off.changed.map((c) => c.item)).toContain("service:watch");
    expect(f.calls).toContainEqual(["launchctl", "bootout", "gui/501/com.agentcfg.watch"]);
    expect(existsSync(plist(f.home, "watch"))).toBe(false);
    expect(loadState().keys["service:darwin:watch"]).toBeUndefined();
  }, 60_000);

  it("takes only its own block out of a git hook it chained into", async () => {
    const f = installFixture();
    mkdirSync(join(f.home, "code/proj/.git/hooks"), { recursive: true });
    writeFileSync(hook(f.home), "#!/bin/sh\necho mine\n");
    await installDevice({ repoUrl: f.bare, triggers: { gitHooks: true } }, f.deps);
    expect(readFileSync(hook(f.home), "utf8")).toContain(">>> agentcfg post-checkout >>>");

    await installDevice({ repoUrl: f.bare, triggers: { gitHooks: false } }, f.deps);
    const text = readFileSync(hook(f.home), "utf8");
    expect(text).toContain("echo mine");
    expect(text).not.toContain("agentcfg");
    expect(existsSync(join(f.home, "code/proj/.git/hooks/post-merge"))).toBe(false);
  }, 60_000);

  it("keeps every trigger on for a device file written before [triggers]", async () => {
    const f = installFixture();
    await installDevice({ repoUrl: f.bare, triggers: { timer: true, watch: true, gitHooks: true } }, f.deps);
    const file = join(f.home, ".config/agentcfg/device.toml");
    writeFileSync(file, readFileSync(file, "utf8").replace(/\n\[triggers\][\s\S]*$/, "\n"));
    await installDevice({ repoUrl: f.bare }, f.deps);
    expect(loadDevice().triggers).toEqual({ timer: true, watch: true, gitHooks: true, serve: false });
    expect(existsSync(plist(f.home, "watch"))).toBe(true);
    expect(existsSync(hook(f.home))).toBe(true);
  }, 60_000);
});
