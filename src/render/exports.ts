import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync, mkdirSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative, sep } from "node:path";
import { NAME } from "../name.js";
import { runGit } from "../git.js";
import type { NeedsYou } from "../output.js";
import type { Checkout } from "../device.js";
import type { Policy } from "../policy/types.js";

export type ExportState = "in_sync" | "library_ahead" | "edited_in_repo" | "both_changed" | "fork_changed";

export interface ExportEntry {
  skill: string;
  mode: string;
  path?: string;
}

export interface ResolvedExport {
  skill: string;
  master: string;
  dir: string;
  repo: string;
}

const SKIP = new Set([".DS_Store", "__pycache__"]);
export const EXPORT_ROOTS = [".agents/skills", ".claude/skills"];
const FRONTMATTER = /^---\r?\n([\s\S]*?)\r?\n---/;

export function stampOf(skillMd: string): string | undefined {
  const fm = FRONTMATTER.exec(skillMd);
  const m = fm && /^[ \t]+generated-from[ \t]*:[ \t]*(.*?)[ \t]*$/m.exec(fm[1]!);
  return m?.[1]!.replace(/^(["'])(.*)\1$/, "$2") || undefined;
}

export function stripStamp(skillMd: string): string {
  const fm = FRONTMATTER.exec(skillMd);
  if (!fm || stampOf(skillMd) === undefined) return skillMd;
  const eol = skillMd.includes("\r\n") ? "\r\n" : "\n";
  const lines = fm[1]!.split(/\r?\n/).filter((l) => !/^[ \t]+generated-from[ \t]*:/.test(l));
  const kept = lines.filter((l, i) => !(/^metadata[ \t]*:[ \t]*$/.test(l) && !/^[ \t]/.test(lines[i + 1] ?? "x")));
  return `---${eol}${kept.join(eol)}${eol}---${skillMd.slice(fm[0].length)}`;
}

export function withStamp(skillMd: string, stamp: string): string {
  const fm = FRONTMATTER.exec(stripStamp(skillMd));
  if (!fm) throw new Error("SKILL.md has no frontmatter");
  const base = stripStamp(skillMd);
  const eol = base.includes("\r\n") ? "\r\n" : "\n";
  const lines = fm[1]!.split(/\r?\n/);
  const entry = `  generated-from: "${stamp}"`;
  const at = lines.findIndex((l) => /^metadata[ \t]*:[ \t]*$/.test(l));
  if (at >= 0) lines.splice(at + 1, 0, entry);
  else lines.push("metadata:", entry);
  return `---${eol}${lines.join(eol)}${eol}---${base.slice(fm[0].length)}`;
}

function files(dir: string, rel = ""): string[] {
  const out: string[] = [];
  for (const e of readdirSync(join(dir, rel), { withFileTypes: true })) {
    if (SKIP.has(e.name)) continue;
    const p = rel ? `${rel}/${e.name}` : e.name;
    if (e.isDirectory()) out.push(...files(dir, p));
    else if (e.isFile()) out.push(p);
  }
  return out.sort();
}

const content = (dir: string, rel: string) => {
  const text = readFileSync(join(dir, rel));
  return rel === "SKILL.md" ? Buffer.from(stripStamp(text.toString("utf8"))) : text;
};

export function treeHash(dir: string): string {
  const h = createHash("sha256");
  for (const rel of files(dir)) {
    const body = content(dir, rel);
    h.update(`${rel}\0${body.length}\0`).update(body);
  }
  return h.digest("hex");
}

function exportDir(entry: ExportEntry, repo: string): string | undefined {
  const rels = entry.path ? [entry.path] : EXPORT_ROOTS.map((r) => `${r}/${entry.skill}`);
  return rels.map((r) => join(repo, r)).find((d) => existsSync(join(d, "SKILL.md")));
}

export function resolveExport(entry: ExportEntry, library: Map<string, string>, repo: string): ResolvedExport | null {
  const master = library.get(entry.skill);
  const dir = exportDir(entry, repo);
  return master && dir ? { skill: entry.skill, master, dir, repo } : null;
}

async function inHistory(master: string, commit: string): Promise<boolean> {
  if (!/^[0-9a-f]{7,64}$/i.test(commit)) return false;
  const r = await runGit(master, ["merge-base", "--is-ancestor", commit, "HEAD"]).catch(() => null);
  return r?.status === 0;
}

// fork_changed: no stamp, or the stamp names a commit that is not an ancestor of the library HEAD.
export async function checkExport(entry: ExportEntry, library: Map<string, string>, repo: string): Promise<ExportState> {
  const r = resolveExport(entry, library, repo);
  if (!r) return "fork_changed";
  const mine = treeHash(r.dir);
  const theirs = treeHash(r.master);
  if (mine === theirs) return "in_sync";
  const stamp = stampOf(readFileSync(join(r.dir, "SKILL.md"), "utf8"));
  const [commit, tree] = stamp?.split(":") ?? [];
  if (!commit || !tree || !(await inHistory(r.master, commit))) return "fork_changed";
  if (mine === tree) return "library_ahead";
  if (theirs === tree) return "edited_in_repo";
  return "both_changed";
}

function copyTree(from: string, to: string, stamp?: string) {
  for (const rel of files(from)) {
    const dest = join(to, ...rel.split("/"));
    mkdirSync(dirname(dest), { recursive: true });
    const raw = readFileSync(join(from, rel));
    writeFileSync(dest, stamp && rel === "SKILL.md" ? withStamp(raw.toString("utf8"), stamp) : raw);
  }
}

// Patch for the repo holding the export: brings it up to the library master, new stamp included.
export async function exportPatch(r: ResolvedExport): Promise<string> {
  const top = await runGit(r.dir, ["rev-parse", "--show-toplevel"]).catch(() => null);
  const root = realpathSync(top?.status === 0 ? top.stdout : r.repo);
  const rel = relative(root, realpathSync(r.dir)).split(sep).join("/");
  const head = await runGit(r.master, ["rev-parse", "HEAD"]).catch(() => null);
  const stamp = head?.status === 0 ? `${head.stdout}:${treeHash(r.master)}` : undefined;
  const tmp = mkdtempSync(join(tmpdir(), `${NAME}-patch-`));
  try {
    copyTree(r.dir, join(tmp, "a", rel));
    copyTree(r.master, join(tmp, "b", rel), stamp);
    const d = await runGit(tmp, ["-c", "core.quotepath=off", "diff", "--no-prefix", "--no-index", "--no-color", "--", "a", "b"]);
    return d.stdout === "" ? "" : `${d.stdout}\n`;
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

export interface ExportCheck {
  repo: string;
  skill: string;
  state: ExportState;
}

export interface ExportPlan {
  states: ExportCheck[];
  needsYou: NeedsYou[];
}

const matches = (name: string, co: Checkout) =>
  basename(co.path) === name || co.identity === name || co.identity?.split("/").pop() === name;

export async function planExports(policy: Policy, library: Map<string, string>, checkouts: Checkout[]): Promise<ExportPlan> {
  const plan: ExportPlan = { states: [], needsYou: [] };
  for (const [repoName, skills] of Object.entries(policy.exports)) {
    for (const co of checkouts.filter((c) => matches(repoName, c))) {
      for (const [skill, mode] of Object.entries(skills)) {
        const entry = { skill, mode };
        const dir = exportDir(entry, co.path);
        if (policy.skills[skill]?.lifecycle === "retired") {
          if (dir) {
            plan.needsYou.push({
              reason_code: "export_retired", scope: repoName,
              action: `Open a PR in ${repoName} to remove ${relative(co.path, dir)}; ${skill} is retired and ${NAME} never edits a shared repo.`,
            });
          }
          continue;
        }
        if (dir) plan.states.push({ repo: repoName, skill, state: await checkExport(entry, library, co.path) });
      }
    }
  }
  return plan;
}
