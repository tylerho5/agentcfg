import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";

const WILD = /[*]/;

const segmentRe = (seg: string) =>
  new RegExp(`^${seg.split("*").map((s) => s.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join("[^/]*")}$`);

const split = (p: string) => p.replace(/\\/g, "/").split("/").filter((s) => s !== "");

function matchSegments(pat: string[], rel: string[]): boolean {
  if (pat.length === 0) return rel.length === 0;
  const [head, ...rest] = pat as [string, ...string[]];
  if (head === "**") return matchSegments(rest, rel) || (rel.length > 0 && matchSegments(pat, rel.slice(1)));
  if (rel.length === 0) return false;
  const ok = WILD.test(head) ? segmentRe(head).test(rel[0]!) : head === rel[0];
  return ok && matchSegments(rest, rel.slice(1));
}

export function matchGlob(pattern: string, relPath: string): boolean {
  return matchSegments(split(pattern), split(relPath));
}

function walk(dir: string, segs: string[], out: Set<string>): void {
  if (segs.length === 0) {
    out.add(dir);
    return;
  }
  const [head, ...rest] = segs as [string, ...string[]];
  if (!WILD.test(head)) {
    const next = join(dir, head);
    if (existsSync(next)) walk(next, rest, out);
    return;
  }
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  if (head === "**") walk(dir, rest, out);
  const re = head === "**" ? null : segmentRe(head);
  for (const e of entries) {
    if (re ? re.test(e.name) : e.isDirectory()) walk(join(dir, e.name), re ? rest : segs, out);
  }
}

export function globPaths(pattern: string): string[] {
  const segs = split(pattern);
  const lead = pattern.replace(/\\/g, "/").startsWith("/") ? "/" : "";
  let i = 0;
  while (i < segs.length && !WILD.test(segs[i]!)) i++;
  let base = lead + segs.slice(0, i).join("/");
  if (/^[A-Za-z]:$/.test(base)) base += "/";
  const out = new Set<string>();
  if (i === segs.length) {
    if (existsSync(base)) out.add(join(base));
  } else {
    walk(base || ".", segs.slice(i), out);
  }
  return [...out].sort();
}
