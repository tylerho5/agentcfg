import { readFileSync, statSync } from "node:fs";

export function packageVersion(): string {
  try {
    return (JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version?: string }).version ?? "0.0.0";
  } catch {
    return "0.0.0";
  }
}

// An install changes the version; a rebuild in place changes cli.js. npm pack stamps every file with one fixed mtime, so the version has to be read.
const BUILD_PARTS: (() => string)[] = [
  // Not packageVersion(): it swallows read errors as "0.0.0", which would look like a changed build mid-install.
  () => (JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version?: string }).version ?? "0.0.0",
  () => {
    const s = statSync(new URL("./cli.js", import.meta.url));
    return `${s.size}:${s.mtimeMs}`;
  },
];

export function buildIdentity(): string | null {
  try {
    return BUILD_PARTS.map((part) => part()).join("|");
  } catch {
    return null;
  }
}
