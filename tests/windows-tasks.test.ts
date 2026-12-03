import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Runner } from "../src/exec.js";
import type { Launch } from "../src/hooks/launch.js";
import { claimWatcher, installServices } from "../src/hooks/timer.js";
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

const launch: Launch = { node: "/opt/a/node", cli: "/opt/a/cli.js" };

function fake(): { run: Runner; calls: string[][] } {
  const calls: string[][] = [];
  const run: Runner = async (cmd, args) => {
    calls.push([cmd, ...args]);
    return { status: 0, stdout: "", stderr: "" };
  };
  return { run, calls };
}

describe("windows tasks", () => {
  it("creates the tasks from XML with the battery limits off", async () => {
    const { run, calls } = fake();
    await installServices(launch, { run, platform: "win32", state: loadState(), uid: 501 });
    const creates = calls.filter((c) => c[0] === "schtasks" && c.includes("/Create"));
    expect(creates).toHaveLength(2);
    for (const c of creates) {
      expect(c).toContain("/XML");
      expect(c).not.toContain("/TR");
      const file = c[c.indexOf("/XML") + 1]!;
      const bytes = readFileSync(file);
      expect(bytes.readUInt16LE(0)).toBe(0xfeff);
      const text = bytes.toString("utf16le");
      expect(text).toContain("<DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>");
      expect(text).toContain("<StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>");
      expect(text).toContain("wscript.exe");
      expect(text).toContain(".vbs");
    }
    expect(readFileSync(join(home, ".config/agentcfg/sync.task.xml"), "utf16le")).toMatch(/<Interval>PT20M<\/Interval>/);
    expect(readFileSync(join(home, ".config/agentcfg/watch.task.xml"), "utf16le")).toContain("<LogonTrigger>");
    expect(readFileSync(join(home, ".config/agentcfg/sync.vbs"), "utf8")).toContain("/opt/a/cli.js");
    const sync = readFileSync(join(home, ".config/agentcfg/sync.vbs"), "utf8");
    expect(sync).toContain(", 0, false");
    expect(sync).not.toContain("Loop");
  });

  it("relaunches the watcher after it exits", async () => {
    const { run } = fake();
    await installServices(launch, { run, platform: "win32", state: loadState(), uid: 501 });
    const vbs = readFileSync(join(home, ".config/agentcfg/watch.vbs"), "utf8");
    expect(vbs).toMatch(/Do[\s\S]*cli\.js[\s\S]*, 0, true[\s\S]*Sleep 30000[\s\S]*Loop/);
  });

  it("ends the watcher task before recreating it", async () => {
    const { run, calls } = fake();
    await installServices(launch, { run, platform: "win32", state: loadState(), uid: 501 });
    const ops = calls.filter((c) => c.includes("agentcfg-watch")).map((c) => c[1]);
    expect(ops).toEqual(["/End", "/Create", "/Run"]);
  });

  it("stops the watcher loop when another process holds watch.pid", async () => {
    const { run } = fake();
    await installServices(launch, { run, platform: "win32", state: loadState(), uid: 501 });
    const vbs = readFileSync(join(home, ".config/agentcfg/watch.vbs"), "utf8");
    expect(vbs).toContain(join(home, ".config/agentcfg/watch.pid"));
    expect(vbs).toMatch(/Sleep 30000[\s\S]*Win32_Process[\s\S]*Exit Do[\s\S]*Loop/);
    expect(vbs).toContain('Replace(Replace(fso.OpenTextFile("');
    expect(vbs).toContain("ReadAll, vbCr, \"\"), vbLf, \"\")");
    expect(vbs).toContain("and Name like 'node%' and CommandLine like '%cli.js%watch%'");
  });

  it("loads the tasks again only when they change", async () => {
    const { run, calls } = fake();
    const state = loadState();
    await installServices(launch, { run, platform: "win32", state, uid: 501 });
    calls.length = 0;
    const again = await installServices(launch, { run, platform: "win32", state, uid: 501 });
    expect(again.changed).toEqual([]);
    expect(calls).toEqual([
      ["schtasks", "/Query", "/TN", "agentcfg-sync"],
      ["schtasks", "/Query", "/TN", "agentcfg-watch"],
    ]);
  });

  it("recreates a task deleted outside agentcfg", async () => {
    const calls: string[][] = [];
    let deleted = false;
    const run: Runner = async (cmd, args) => {
      calls.push([cmd, ...args]);
      return { status: deleted && args[0] === "/Query" && args[2] === "agentcfg-watch" ? 1 : 0, stdout: "", stderr: "" };
    };
    const state = loadState();
    await installServices(launch, { run, platform: "win32", state, uid: 501 });
    deleted = true;
    calls.length = 0;
    const again = await installServices(launch, { run, platform: "win32", state, uid: 501 });
    expect(again.changed.map((c) => c.item)).toEqual(["service:watch"]);
    expect(calls.filter((c) => c.includes("/Create")).map((c) => c[4])).toEqual(["agentcfg-watch"]);
  });

  it("removes the watcher task and its node process when the watch trigger is off", async () => {
    const { run, calls } = fake();
    const state = loadState();
    await installServices(launch, { run, platform: "win32", state, uid: 501 });
    writeFileSync(join(home, ".config/agentcfg/watch.pid"), "4242\n");
    calls.length = 0;
    const off = await installServices(launch, { run, platform: "win32", state, uid: 501, triggers: { timer: true, watch: false, serve: false } });
    expect(off.changed.map((c) => c.item)).toEqual(["service:watch"]);
    expect(calls).toEqual([
      ["schtasks", "/Query", "/TN", "agentcfg-sync"],
      ["schtasks", "/End", "/TN", "agentcfg-watch"],
      ["schtasks", "/Delete", "/F", "/TN", "agentcfg-watch"],
      ["taskkill", "/F", "/FI", "PID eq 4242", "/FI", "IMAGENAME eq node.exe"],
    ]);
    for (const f of ["watch.vbs", "watch.task.xml", "watch.pid"]) expect(existsSync(join(home, ".config/agentcfg", f))).toBe(false);
    expect(state.keys["service:win32:watch"]).toBeUndefined();

    calls.length = 0;
    const again = await installServices(launch, { run, platform: "win32", state, uid: 501, triggers: { timer: true, watch: false, serve: false } });
    expect(again.changed).toEqual([]);
    expect(calls).toEqual([["schtasks", "/Query", "/TN", "agentcfg-sync"]]);
  });

  it("limits the watcher's logon trigger to the installing user", async () => {
    const { run } = fake();
    await installServices(launch, { run, platform: "win32", state: loadState(), uid: 501, env: { USERDOMAIN: "BOX", USERNAME: "Tyler Ho" } });
    const text = readFileSync(join(home, ".config/agentcfg/watch.task.xml"), "utf16le");
    expect(text).toMatch(/<LogonTrigger>[\s\S]*<UserId>BOX\\Tyler Ho<\/UserId>[\s\S]*<\/LogonTrigger>/);
  });

  it("replaces a watcher that is still running", () => {
    const pidFile = join(tempDir(), "watch.pid");
    writeFileSync(pidFile, "4242\n");
    const killed: number[] = [];
    expect(claimWatcher(pidFile, 5252, (pid) => void killed.push(pid))).toEqual({ replaced: 4242 });
    expect(killed).toEqual([4242]);
    expect(readFileSync(pidFile, "utf8").trim()).toBe("5252");

    writeFileSync(pidFile, "6262\n");
    const gone = () => {
      throw Object.assign(new Error("kill ESRCH"), { code: "ESRCH" });
    };
    expect(claimWatcher(pidFile, 7272, gone)).toEqual({ replaced: null });
    expect(readFileSync(pidFile, "utf8").trim()).toBe("7272");
  });
});

describe("dashboard server task", () => {
  it("runs the server as its own logon task guarded by serve.pid, and removes it with its node process", async () => {
    const { run, calls } = fake();
    const state = loadState();
    const on = await installServices(launch, { run, platform: "win32", state, uid: 501, triggers: { timer: false, watch: false, serve: true } });
    expect(on.changed.map((c) => c.item)).toEqual(["service:serve"]);
    expect(calls.filter((c) => c.includes("/Create")).map((c) => c[4])).toEqual(["agentcfg-serve"]);
    const vbs = readFileSync(join(home, ".config/agentcfg/serve.vbs"), "utf8");
    expect(vbs).toContain(`""/opt/a/cli.js"" ""serve""`);
    expect(vbs).toContain("serve.pid");
    expect(vbs).toContain("CommandLine like '%cli.js%serve%'");
    expect(readFileSync(join(home, ".config/agentcfg/serve.task.xml"), "utf16le")).toContain("<Description>agentcfg dashboard server</Description>");

    writeFileSync(join(home, ".config/agentcfg/serve.pid"), "5151\n");
    calls.length = 0;
    const off = await installServices(launch, { run, platform: "win32", state, uid: 501, triggers: { timer: false, watch: false, serve: false } });
    expect(off.changed.map((c) => c.summary)).toEqual(["Stopped and removed the agentcfg dashboard server"]);
    expect(calls).toContainEqual(["taskkill", "/F", "/FI", "PID eq 5151", "/FI", "IMAGENAME eq node.exe"]);
    for (const f of ["serve.vbs", "serve.task.xml", "serve.pid"]) expect(existsSync(join(home, ".config/agentcfg", f))).toBe(false);
  });

  it("leaves the server out when no triggers are given", async () => {
    const { run, calls } = fake();
    await installServices(launch, { run, platform: "win32", state: loadState(), uid: 501 });
    expect(calls.filter((c) => c.includes("/Create")).map((c) => c[4])).toEqual(["agentcfg-sync", "agentcfg-watch"]);
  });
});
