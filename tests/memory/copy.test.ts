import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { conflictPath, copyIn, copyOut } from "../../src/memory/copy.js";
import type { FolderStoreSpec } from "../../src/memory/spec.js";
import { loadMemoryState, type MemoryState } from "../../src/memory/state.js";
import { tempDir } from "../helpers/git.js";

let dir: string;
let clone: string;
let env: Record<string, string>;
let spec: FolderStoreSpec;
let state: MemoryState;
const NOW = new Date("2026-11-07T15:30:00Z");
const nowhere = async () => null;

const native = (name: string) => join(dir, "pi", name);
const put = (file: string, text: string | Buffer) => {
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
    kind: "folders",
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
    expect(await copyIn(clone, [spec], state, NOW, "laptop")).toEqual({ changed, conflicts: [], linked: [] });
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
    ["two folders' index edits over a remote edit", async () => {
      const [a, a2] = await synced("a", "a2");
      put(cloneFile("MEMORY.md"), "remote");
      put(join(a!, "MEMORY.md"), "older");
      put(join(a2!, "MEMORY.md"), "newer");
      utimesSync(join(a!, "MEMORY.md"), new Date("2026-01-01"), new Date("2026-01-01"));
    }, "newer\nolder\n", { [conflict()]: "remote" }],
  ])("copy in keeps displaced clone content under .conflicts: %s", async (_name, setup, kept, filed) => {
    await setup();
    const out = await copyIn(clone, [spec], state, NOW, "laptop");
    expect(out).toEqual({ changed: ["pi/home/a/MEMORY.md"], conflicts: Object.keys(filed), linked: [] });
    expect(read(cloneFile("MEMORY.md"))).toBe(kept);
    for (const [path, text] of Object.entries(filed)) expect(read(join(clone, path))).toBe(text);
  });

  it("a collide hook decides what the clone keeps, and copy out brings it to the native file", async () => {
    const [a] = await synced("a");
    put(cloneFile("MEMORY.md"), "remote");
    put(join(a!, "MEMORY.md"), "agent");
    const seen: unknown[] = [];
    const collide = async (c: unknown) => (seen.push(c), "merged");
    expect(await copyIn(clone, [spec], state, NOW, "laptop", collide)).toEqual({ changed: ["pi/home/a/MEMORY.md"], conflicts: [], linked: [] });
    expect(seen).toEqual([{ store: "pi", key: "home/a", file: "MEMORY.md", native: "agent", nativeTime: expect.any(Number), clone: "remote" }]);

    await copyOut(clone, ["pi/home/a/MEMORY.md"], [spec], state, env, nowhere);
    expect(read(join(a!, "MEMORY.md"))).toBe("merged");
  });

  it.each([
    ["a binary native file", Buffer.from([0, 0xff, 1]), Buffer.from("text\n")],
    ["a binary clone file", Buffer.from("text\n"), Buffer.from([0xc3, 0x28, 2])],
  ])("copy in keeps %s byte for byte without the collide hook and files the clone version", async (_n, nativeData, cloneData) => {
    const folder = mapFolder("a");
    put(join(folder, "img.bin"), nativeData);
    put(cloneFile("img.bin"), cloneData);
    const collide = async () => "resolved";
    const out = await copyIn(clone, [spec], state, NOW, "laptop", collide);
    expect(out.conflicts).toEqual([".conflicts/pi/home/a/img.bin.laptop.20261107T153000Z.md"]);
    expect(readFileSync(cloneFile("img.bin"))).toEqual(nativeData);
    expect(readFileSync(join(folder, "img.bin"))).toEqual(nativeData);
    expect(readFileSync(join(clone, out.conflicts[0]!))).toEqual(cloneData);
  });

  it.each([
    ["a copy of a version the clone deleted is filed under .conflicts and removed natively", "old", null],
    ["new content under a deleted fact's name stays in place and is copied in", "new", "new"],
  ])("an unbased native file older than its path's deletion: %s", async (_n, text, kept) => {
    const folder = mapFolder("a");
    put(join(folder, "x.md"), text);
    utimesSync(join(folder, "x.md"), new Date("2026-01-01"), new Date("2026-01-01"));
    const history = {
      lastChanged: async () => Date.parse("2026-06-01"),
      hadVersion: async (_rel: string, data: Buffer) => data.toString() === "old",
    };
    const out = await copyIn(clone, [spec], state, NOW, "laptop", undefined, history);
    expect(out.conflicts).toEqual(kept === null ? [".conflicts/pi/home/a/x.laptop.20261107T153000Z.md"] : []);
    expect(read(cloneFile("x.md"))).toBe(kept);
    await copyOut(clone, out.changed, [spec], state, env, nowhere);
    expect(read(join(folder, "x.md"))).toBe(kept);
  });
});

describe("copyOut", () => {
  it("a folder mapped for a key already in the clone receives every clone file", async () => {
    put(cloneFile("MEMORY.md"), "index");
    put(cloneFile("sub/fact.md"), "fact");
    const folder = mapFolder("a");
    const out = await copyOut(clone, [], [spec], state, env, nowhere);
    expect(out.written.sort()).toEqual([join(folder, "MEMORY.md"), join(folder, "sub/fact.md")]);
    expect(await copyIn(clone, [spec], state, NOW, "laptop")).toEqual({ changed: [], conflicts: [], linked: [] });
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
    expect(out).toEqual({ written: [], skipped: [join(folder, "MEMORY.md")], held: [], failed: [], mismatched: [], linked: [] });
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
    expect(await copyIn(clone, [spec], state, NOW, "laptop")).toEqual({ changed: [], conflicts: [], linked: [] });
  });

  it("memory for a project not on this device is held, then written when the project appears", async () => {
    put(join(clone, "pi/home/b/MEMORY.md"), "index");
    put(join(clone, "pi/home/b/fact.md"), "fact");
    const root = join(env.HOME!, "b");
    let present = false;
    const locate = async (store: string, key: string) => (present && store === "pi" && key === "home/b" ? root : null);

    expect(await copyOut(clone, ["pi/home/b/fact.md"], [spec], state, env, locate)).toEqual({ written: [], skipped: [], held: ["pi/home/b"], failed: [], mismatched: [], linked: [] });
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

  it.each([
    ["a fact keeps the newer edit and files the other under .conflicts", "x.md", "newer", { ".conflicts/pi/home/a/x.laptop.20261107T153000Z.md": "older" }],
    ["the index merges both edits line by line", "MEMORY.md", "newer\nolder\n", {}],
  ])("two native folders for one key both receive copy out, and on diverging edits %s", async (_n, file, kept, filed) => {
    const a = mapFolder("a");
    const a2 = mapFolder("a2");
    put(cloneFile(file), "one");
    const out = await copyOut(clone, [`pi/home/a/${file}`], [spec], state, env, nowhere);
    expect(out.written.sort()).toEqual([join(a, file), join(a2, file)]);

    put(join(a, file), "older");
    put(join(a2, file), "newer");
    utimesSync(join(a, file), new Date("2026-01-01"), new Date("2026-01-01"));
    expect(await copyIn(clone, [spec], state, NOW, "laptop")).toEqual({ changed: [`pi/home/a/${file}`], conflicts: Object.keys(filed), linked: [] });
    expect(read(cloneFile(file))).toBe(kept);
    for (const [path, text] of Object.entries(filed)) expect(read(join(clone, path))).toBe(text);

    await copyOut(clone, [`pi/home/a/${file}`], [spec], state, env, nowhere);
    expect([read(join(a, file)), read(join(a2, file))]).toEqual([kept, kept]);
    expect(await copyIn(clone, [spec], state, NOW, "laptop")).toEqual({ changed: [], conflicts: [], linked: [] });
  });

  it("a file deleted in one of two native folders for a key is deleted from the clone and then the other folder", async () => {
    const a = mapFolder("a");
    const a2 = mapFolder("a2");
    put(cloneFile("x.md"), "x");
    await copyOut(clone, ["pi/home/a/x.md"], [spec], state, env, nowhere);
    rmSync(join(a, "x.md"));
    expect(await copyIn(clone, [spec], state, NOW, "laptop")).toEqual({ changed: ["pi/home/a/x.md"], conflicts: [], linked: [] });
    expect(read(cloneFile("x.md"))).toBeNull();
    await copyOut(clone, ["pi/home/a/x.md"], [spec], state, env, nowhere);
    expect(existsSync(join(a2, "x.md"))).toBe(false);
  });

  it("a clone key whose folder is already mapped to another key is held and reported, and the folder keeps its key", async () => {
    const root = join(env.HOME!, "proj");
    mkdirSync(root, { recursive: true });
    const folder = mapFolder(root.replace(/[^A-Za-z0-9]/g, "-"), "github.com/o/proj");
    put(join(clone, "pi/home/proj/a.md"), "from a");
    const locate = async (_s: string, key: string) => (key === "home/proj" ? root : null);
    const out = await copyOut(clone, ["pi/home/proj/a.md"], [spec], state, env, locate);
    expect(out.mismatched).toEqual([{ key: "home/proj", folder, other: "github.com/o/proj" }]);
    expect(state.folders[`pi:${folder}`]!.key).toBe("github.com/o/proj");
    expect(state.held).toEqual(["pi/home/proj"]);
    expect(existsSync(join(folder, "a.md"))).toBe(false);
  });

  it("a re-keyed folder's files go into its new key beside what that key holds, and it then receives the whole key", async () => {
    const folder = mapFolder("a", "home/b");
    state.folders[`pi:${folder}`]!.rekeyed = true;
    put(join(folder, "x.md"), "native");
    put(join(folder, "z.md"), "native z");
    put(join(clone, "pi/home/b/x.md"), "clone");
    put(join(clone, "pi/home/b/y.md"), "y");

    const filed = { ".conflicts/pi/home/b/x.laptop.20261107T153000Z.md": "clone" };
    expect(await copyIn(clone, [spec], state, NOW, "laptop")).toEqual({ changed: ["pi/home/b/x.md", "pi/home/b/z.md"], conflicts: Object.keys(filed), linked: [] });
    const out = await copyOut(clone, [], [spec], state, env, nowhere);
    expect(out.written).toEqual([join(folder, "y.md")]);
    expect(readdirSync(folder).sort()).toEqual(["x.md", "y.md", "z.md"]);
    expect(read(join(clone, Object.keys(filed)[0]!))).toBe("clone");
    expect(state.folders[`pi:${folder}`]!.rekeyed).toBeUndefined();
  });

  it("a nested key's file arriving before its index goes to the nested project, not into the parent key's folder", async () => {
    const parent = mapFolder("h", "home");
    put(join(clone, "pi/home/MEMORY.md"), "index");
    put(join(clone, "pi/home/dev/x.md"), "x");
    const root = join(env.HOME!, "dev");
    mkdirSync(root, { recursive: true });
    const locate = async (_s: string, key: string) => (key === "home/dev" ? root : null);
    await copyOut(clone, ["pi/home/MEMORY.md", "pi/home/dev/x.md"], [spec], state, env, locate);
    expect(existsSync(join(parent, "dev"))).toBe(false);
    expect(read(join(dir, "pi", root.replace(/[^A-Za-z0-9]/g, "-"), "x.md"))).toBe("x");
  });
});

describe("clone paths", () => {
  it("a conflict copy's device part cannot leave its folder", () => {
    const rel = conflictPath(clone, "pi", "home/a", "x.md", "../../a\\b/..", NOW);
    expect(rel).toMatch(/^\.conflicts\/pi\/home\/a\/x\.[^/\\]+\.20261107T153000Z\.md$/);
    expect(rel).not.toContain("..");
  });

  it.each([
    ["a symlinked key folder in the clone", () => {
      const outside = join(dir, "outside");
      mkdirSync(outside);
      mkdirSync(join(clone, "pi/home"), { recursive: true });
      symlinkSync(outside, join(clone, "pi/home/a"));
      return { leaked: () => readdirSync(outside).length > 0, link: join(clone, "pi/home/a/x.md") };
    }],
    ["a symlinked clone file", () => {
      const secret = join(dir, "secret");
      writeFileSync(secret, "secret");
      mkdirSync(join(clone, "pi/home/a"), { recursive: true });
      symlinkSync(secret, cloneFile("x.md"));
      return { leaked: () => read(secret) !== "secret" || read(join(native("a"), "x.md")) === "secret", link: cloneFile("x.md") };
    }],
  ])("copy in and copy out skip %s and report it", async (_n, setup) => {
    const folder = mapFolder("a");
    put(join(folder, "x.md"), "native");
    const { leaked, link } = setup();
    expect((await copyIn(clone, [spec], state, NOW, "laptop")).linked).toEqual([link]);
    rmSync(join(folder, "x.md"));
    expect((await copyOut(clone, ["pi/home/a/x.md"], [spec], state, env, nowhere)).linked).toEqual([link]);
    expect(leaked()).toBe(false);
  });
});
