import { readFileSync } from "node:fs";
import { runHook, silentFor } from "./hooks/managed/run.js";

let stdin = "";
try {
  stdin = readFileSync(0, "utf8");
} catch {
  // no stdin: the hook has nothing to read, so it shows nothing
}
let out = silentFor(process.argv[2] ?? "");
try {
  out = runHook(process.argv.slice(2), stdin);
} catch {
  // a hook never fails the tool call
}
if (out) process.stdout.write(out);
