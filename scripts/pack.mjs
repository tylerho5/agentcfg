// Packs as <version>-dev.<commits>.g<sha> unless HEAD carries the v<version> tag.
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";

const git = (...args) => execFileSync("git", args, { encoding: "utf8" }).trim();
const raw = readFileSync("package.json", "utf8");
const base = JSON.parse(raw).version;
const tagged = git("tag", "--points-at", "HEAD").split("\n").includes(`v${base}`);
const dirty = git("status", "--porcelain", "--untracked-files=no") !== "";
const version = tagged && !dirty
  ? base
  : `${base}-dev.${git("rev-list", "--count", "HEAD")}.g${git("rev-parse", "--short=7", "HEAD")}${dirty ? ".dirty" : ""}`;

writeFileSync("package.json", raw.replace(`"version": "${base}"`, `"version": "${version}"`));
try {
  execFileSync(process.execPath, [process.env.npm_execpath, "pack", ...process.argv.slice(2)], { stdio: "inherit" });
} finally {
  writeFileSync("package.json", raw);
}
