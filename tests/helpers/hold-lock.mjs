// A separate process that takes the sync lock, so a test can interleave with a real owner. It imports
// the built CLI code (test globalSetup builds dist/) and patches only reads of sync.lock: the patches
// widen a window the algorithm already has instead of changing what it does.
//
//   node hold-lock.mjs <dir> hold <holdingFile> <goFile>
//     enters the protected section, reports it, waits for go, then returns "held"
//   node hold-lock.mjs <dir> barrier <readyFile> <goFile>
//     returns at once; its release reports just after reading the lock it owns, waits for go,
//     then deletes (or releases) with the body that read returned
//   node hold-lock.mjs <dir> vanish
//     tries to take a lock whose first read reports ENOENT, the way a contender sees it just after
//     the file was released and re-created; prints {result, renamed} on stdout, where renamed says
//     whether the attempt carried sync.lock aside
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const [dir, mode, signal, go] = process.argv.slice(2);
const TIMEOUT_MS = 10_000;

const waitFor = (file) => {
  const deadline = Date.now() + TIMEOUT_MS;
  while (!fs.existsSync(file)) {
    if (Date.now() > deadline) throw new Error(`timeout waiting for ${file}`);
  }
};

const realReadFile = fs.readFileSync;
const realRename = fs.renameSync;
let armed = mode === "barrier";
let vanish = mode === "vanish";
let renamed = false;
fs.renameSync = (from, to) => {
  if (String(from).endsWith("sync.lock")) renamed = true;
  return realRename(from, to);
};
fs.readFileSync = (path, ...rest) => {
  if (vanish && typeof path === "string" && path.endsWith("sync.lock")) {
    // reported as gone: the holder released it and a newer owner has already re-created it
    vanish = false;
    throw Object.assign(new Error("ENOENT: no such file or directory"), { code: "ENOENT" });
  }
  const out = realReadFile(path, ...rest);
  if (armed && typeof path === "string" && path.endsWith("sync.lock")) {
    armed = false;
    fs.writeFileSync(signal, "ready");
    waitFor(go);
  }
  return out;
};
syncBuiltinESMExports();

const dist = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "dist", "repo.js");
const { withLock } = await import(pathToFileURL(dist).href);

const section =
  mode === "hold"
    ? () => {
        fs.writeFileSync(signal, "holding");
        waitFor(go);
        return "held";
      }
    : () => "released";

if (mode === "vanish") {
  const result = await withLock(() => "took it", { dir, staleMs: 0 });
  process.stdout.write(JSON.stringify({ result, renamed }));
} else {
  process.stdout.write(String(await withLock(section, { dir })));
}
