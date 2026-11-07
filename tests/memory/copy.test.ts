import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { copyIn, copyOut } from "../../src/memory/copy.js";
import type { StoreSpec } from "../../src/memory/spec.js";
import { loadMemoryState, type MemoryState } from "../../src/memory/state.js";
import { tempDir } from "../helpers/git.js";

let dir: string;
let clone: string;
let env: Record<string, string>;
let spec: StoreSpec;
let state: MemoryState;
const NOW = new Date("2026-11-07T15:30:00Z");
const nowhere = async () => null;

const native = (name: string) => join(dir, "pi", name);
const put = (file: string, text: string) => {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
};
const read = (file: string) => (existsSync(file) ? readFileSync(file, "utf8") : null);
const cloneFile = (rel: string) => join(clone, "pi/home/a", rel);
function mapFolder(name: string, key = "home/a") {
  const folder = native(name);
  mkdirSync(folder, { recursive: true });
  state.folders[`pi:${folder}`] = { store: "pi", folder, key, status: "mapped", firstSeen: NOW.toISOString() };
  return folder;
}

beforeEach(() => {
  dir = tempDir();
  clone = join(dir, "clone");
  mkdirSync(clone);
  env = { HOME: join(dir, "home"), USERPROFILE: join(dir, "home") };
  spec = {
    id: "pi",
    root: join(dir, "pi"),
    folders: "*",
    project: { strategy: "file", path: "{folder}/.project" },
    folderFor: { template: "{root}/{slug}", slug: { replace: [["[^A-Za-z0-9]", "-"]] } },
    index: "MEMORY.md",
    exclude: ["dreams.jsonl"],
    enabled: true,
  };
  state = loadMemoryState(join(dir, "memory.json"));
});

describe("copyIn", () => {
  it.each([
    ["an edit", (f: string) => put(join(f, "MEMORY.md"), "two"), ["pi/home/a/MEMORY.md"], { "MEMORY.md": "two", "sub/fact.md": "fact" }],
    ["an addition", (f: string) => put(join(f, "sub/new.md"), "new"), ["pi/home/a/sub/new.md"], { "sub/new.md": "new", "MEMORY.md": "one" }],
    ["a deletion", (f: string) => rmSync(join(f, "sub/fact.md")), ["pi/home/a/sub/fact.md"], { "sub/fact.md": null, "MEMORY.md": "one" }],
    ["an excluded file", (f: string) => put(join(f, "dreams.jsonl"), "{}"), [], { "dreams.jsonl": null }],
    ["a temp file", (f: string) => put(join(f, ".MEMORY.md.agentcfg-123.tmp"), "half"), [], { ".MEMORY.md.agentcfg-123.tmp": null }],
  ])("copy in records agent changes: %s", async (_name, change, changed, clonePaths) => {
    const folder = mapFolder("a");
    put(join(folder, "MEMORY.md"), "one");
    put(join(folder, "sub/fact.md"), "fact");
    expect((await copyIn(clone, [spec], state, NOW, "laptop")).changed.sort()).toEqual(["pi/home/a/MEMORY.md", "pi/home/a/sub/fact.md"]);

    change(folder);
    expect(await copyIn(clone, [spec], state, NOW, "laptop")).toEqual({ changed, conflicts: [] });
    for (const [rel, text] of Object.entries(clonePaths)) expect(read(cloneFile(rel))).toBe(text);
  });
});

describe("copyIn collisions", () => {
  const conflict = (n = "") => `.conflicts/pi/home/a/MEMORY.laptop.20261107T153000Z${n}.md`;
  async function synced(...names: string[]) {
    const folders = names.map((n) => mapFolder(n));
    put(cloneFile("MEMORY.md"), "one");
    await copyOut(clone, ["pi/home/a/MEMORY.md"], [spec], state, env, nowhere);
    return folders;
  }

  it.each([
    ["an agent edit over a remote edit", async () => {
      const [a] = await synced("a");
      put(cloneFile("MEMORY.md"), "remote");
      put(join(a!, "MEMORY.md"), "agent");
    }, "agent", { [conflict()]: "remote" }],
    ["a first sync whose native file differs from the clone", async () => {
      put(cloneFile("MEMORY.md"), "remote");
      put(join(mapFolder("a"), "MEMORY.md"), "local");
    }, "local", { [conflict()]: "remote" }],
    ["a native deletion over a remote edit", async () => {
      const [a] = await synced("a");
      put(cloneFile("MEMORY.md"), "remote");
      rmSync(join(a!, "MEMORY.md"));
    }, null, { [conflict()]: "remote" }],
    ["a two-folder winner over a remote edit", async () => {
      const [a, a2] = await synced("a", "a2");
      put(cloneFile("MEMORY.md"), "remote");
      put(join(a!, "MEMORY.md"), "older");
      put(join(a2!, "MEMORY.md"), "newer");
      utimesSync(join(a!, "MEMORY.md"), new Date("2026-01-01"), new Date("2026-01-01"));
    }, "newer", { [conflict()]: "remote", [conflict(".2")]: "older" }],
  ])("copy in keeps displaced clone content under .conflicts: %s", async (_name, setup, kept, filed) => {
    await setup();
    const out = await copyIn(clone, [spec], state, NOW, "laptop");
    expect(out).toEqual({ changed: ["pi/home/a/MEMORY.md"], conflicts: Object.keys(filed) });
    expect(read(cloneFile("MEMORY.md"))).toBe(kept);
    for (const [path, text] of Object.entries(filed)) expect(read(join(clone, path))).toBe(text);
  });

  it("a collide hook decides what the clone keeps, and copy out brings it to the native file", async () => {
    const [a] = await synced("a");
    put(cloneFile("MEMORY.md"), "remote");
    put(join(a!, "MEMORY.md"), "agent");
    const seen: unknown[] = [];
    const collide = async (c: unknown) => (seen.push(c), "merged");
    expect(await copyIn(clone, [spec], state, NOW, "laptop", collide)).toEqual({ changed: ["pi/home/a/MEMORY.md"], conflicts: [] });
    expect(seen).toEqual([{ store: "pi", key: "home/a", file: "MEMORY.md", native: "agent", clone: "remote" }]);

    await copyOut(clone, ["pi/home/a/MEMORY.md"], [spec], state, env, nowhere);
    expect(read(join(a!, "MEMORY.md"))).toBe("merged");
  });
});

describe("copyOut", () => {
  it("a folder mapped for a key already in the clone receives every clone file", async () => {
    put(cloneFile("MEMORY.md"), "index");
    put(cloneFile("sub/fact.md"), "fact");
    const folder = mapFolder("a");
    const out = await copyOut(clone, [], [spec], state, env, nowhere);
    expect(out.written.sort()).toEqual([join(folder, "MEMORY.md"), join(folder, "sub/fact.md")]);
    expect(await copyIn(clone, [spec], state, NOW, "laptop")).toEqual({ changed: [], conflicts: [] });
    expect((await copyOut(clone, [], [spec], state, env, nowhere)).written).toEqual([]);
  });


  it.each([
    ["an edit", () => put(cloneFile("MEMORY.md"), "remote")],
    ["a deletion", () => rmSync(cloneFile("MEMORY.md"))],
  ])("copy out skips a file an agent changed after copy in: %s", async (_name, cloneChange) => {
    const folder = mapFolder("a");
    put(join(folder, "MEMORY.md"), "one");
    await copyIn(clone, [spec], state, NOW, "laptop");

    cloneChange();
    put(join(folder, "MEMORY.md"), "agent");
    const out = await copyOut(clone, ["pi/home/a/MEMORY.md"], [spec], state, env, nowhere);
    expect(out).toEqual({ written: [], skipped: [join(folder, "MEMORY.md")], held: [], failed: [] });
    expect(read(join(folder, "MEMORY.md"))).toBe("agent");

    expect((await copyIn(clone, [spec], state, NOW, "laptop")).changed).toEqual(["pi/home/a/MEMORY.md"]);
    expect(read(cloneFile("MEMORY.md"))).toBe("agent");
  });

  it("copy out writes through a temp file and applies clone deletions to unchanged native files", async () => {
    const folder = mapFolder("a");
    put(join(folder, "MEMORY.md"), "one");
    await copyIn(clone, [spec], state, NOW, "laptop");

    const big = "x".repeat(1 << 20);
    put(cloneFile("MEMORY.md"), big);
    put(cloneFile("sub/new.md"), "new");
    const out = await copyOut(clone, ["pi/home/a/MEMORY.md", "pi/home/a/sub/new.md"], [spec], state, env, nowhere);
    expect(out.written.sort()).toEqual([join(folder, "MEMORY.md"), join(folder, "sub/new.md")]);
    expect(read(join(folder, "MEMORY.md"))).toBe(big);
    expect(read(join(folder, "sub/new.md"))).toBe("new");
    expect(readdirSync(folder, { recursive: true }).filter((f) => String(f).endsWith(".tmp"))).toEqual([]);

    rmSync(cloneFile("sub/new.md"));
    await copyOut(clone, ["pi/home/a/sub/new.md"], [spec], state, env, nowhere);
    expect(existsSync(join(folder, "sub/new.md"))).toBe(false);
    expect(await copyIn(clone, [spec], state, NOW, "laptop")).toEqual({ changed: [], conflicts: [] });
  });

  it("memory for a project not on this device is held, then written when the project appears", async () => {
    put(join(clone, "pi/home/b/MEMORY.md"), "index");
    put(join(clone, "pi/home/b/fact.md"), "fact");
    const root = join(env.HOME!, "b");
    let present = false;
    const locate = async (store: string, key: string) => (present && store === "pi" && key === "home/b" ? root : null);

    expect(await copyOut(clone, ["pi/home/b/fact.md"], [spec], state, env, locate)).toEqual({ written: [], skipped: [], held: ["pi/home/b"], failed: [] });
    expect(state.held).toEqual(["pi/home/b"]);
    await copyOut(clone, [], [spec], state, env, locate);
    expect(state.held).toEqual(["pi/home/b"]);

    mkdirSync(root, { recursive: true });
    present = true;
    const folder = join(dir, "pi", root.replace(/[^A-Za-z0-9]/g, "-"));
    const out = await copyOut(clone, [], [spec], state, env, locate);
    expect(out.written.sort()).toEqual([join(folder, "MEMORY.md"), join(folder, "fact.md")]);
    expect(read(join(folder, "fact.md"))).toBe("fact");
    expect(state.held).toEqual([]);
    expect(state.folders[`pi:${folder}`]).toMatchObject({ store: "pi", folder, key: "home/b", status: "mapped", project: root });
  });

  it("two native folders for one key both receive copy out, and diverging edits keep the newer and file the other under .conflicts", async () => {
    const a = mapFolder("a");
    const a2 = mapFolder("a2");
    put(cloneFile("MEMORY.md"), "one");
    const out = await copyOut(clone, ["pi/home/a/MEMORY.md"], [spec], state, env, nowhere);
    expect(out.written.sort()).toEqual([join(a, "MEMORY.md"), join(a2, "MEMORY.md")]);

    put(join(a, "MEMORY.md"), "older");
    put(join(a2, "MEMORY.md"), "newer");
    utimesSync(join(a, "MEMORY.md"), new Date("2026-01-01"), new Date("2026-01-01"));
    const conflict = ".conflicts/pi/home/a/MEMORY.laptop.20261107T153000Z.md";
    expect(await copyIn(clone, [spec], state, NOW, "laptop")).toEqual({ changed: ["pi/home/a/MEMORY.md"], conflicts: [conflict] });
    expect(read(cloneFile("MEMORY.md"))).toBe("newer");
    expect(read(join(clone, conflict))).toBe("older");

    await copyOut(clone, ["pi/home/a/MEMORY.md"], [spec], state, env, nowhere);
    expect([read(join(a, "MEMORY.md")), read(join(a2, "MEMORY.md"))]).toEqual(["newer", "newer"]);
    expect(await copyIn(clone, [spec], state, NOW, "laptop")).toEqual({ changed: [], conflicts: [] });
  });
});
