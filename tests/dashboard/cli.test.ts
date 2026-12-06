import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { run } from "../../src/cli.js";
import { deviceTokenFile, readOrCreateToken, tokenHash } from "../../src/dashboard/hub.js";
import { BASE_POLICY, setupCli, type Fixture } from "../helpers/cli-fixture.js";
import { git } from "../helpers/git.js";

vi.setConfig({ testTimeout: 120_000 });

const HUB = (hub: string) => `${BASE_POLICY}\n[dashboard]\nhub = "${hub}"\nurl = "http://${hub}.example.ts.net:47811"\n`;
let fx: Fixture | undefined;

afterEach(() => {
  vi.restoreAllMocks();
  fx?.restore();
  fx = undefined;
});

it("sync records this device's token hash and pushes it once a hub is named", async () => {
  fx = setupCli(HUB("desk"));
  expect((await run(["sync"], fx.deps)).code).toBe(0);
  const file = deviceTokenFile("macbook");
  expect(readFileSync(join(fx.clone, file), "utf8")).toBe(`${tokenHash(readOrCreateToken())}\n`);
  expect(git(fx.bare, "show", `main:${file}`).trim()).toBe(tokenHash(readOrCreateToken()));
});

it("sync records no token without a hub", async () => {
  fx = setupCli();
  expect((await run(["sync"], fx.deps)).code).toBe(0);
  expect(existsSync(join(fx.clone, deviceTokenFile("macbook")))).toBe(false);
});

it("ui --print on another device prints the hub's url with this device's token, and says when the hub cannot know it yet", async () => {
  fx = setupCli(HUB("desk"));
  const out: string[] = [];
  vi.spyOn(process.stdout, "write").mockImplementation((s) => (out.push(String(s)), true));
  expect((await run(["ui", "--print"], fx.deps)).code).toBe(0);
  const link = `http://desk.example.ts.net:47811/#token=${readOrCreateToken()}\n`;
  expect(out).toEqual([expect.stringContaining("run agentcfg sync here"), link]);

  vi.restoreAllMocks();
  expect((await run(["sync"], fx.deps)).code).toBe(0);
  out.length = 0;
  vi.spyOn(process.stdout, "write").mockImplementation((s) => (out.push(String(s)), true));
  expect((await run(["ui", "--print"], fx.deps)).code).toBe(0);
  expect(out).toEqual([link]);
});
