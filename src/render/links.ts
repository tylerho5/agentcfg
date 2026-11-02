import { readFileSync, realpathSync } from "node:fs";
import { lstat, mkdir, readFile, readlink, rename, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, normalize, relative, resolve, sep } from "node:path";
import { activeAgents, loadRegistry, type AgentDef, type Env, type ManualOnlyMarker } from "../agents/registry.js";
import { checkoutAt, discoverCheckouts, expandHome, listLibrary, type Checkout, type Device } from "../device.js";
import { runGit } from "../git.js";
import { mergeExclude } from "../gitexclude.js";
import { NAME } from "../name.js";
import type { Change, NeedsYou, Unchanged } from "../output.js";
import { effective } from "../policy/resolve.js";
import type { Policy } from "../policy/types.js";
import { saveState, type State } from "../state.js";
import { gitPath } from "../worktrees.js";

export type LinkScope = "all" | string;

export interface LinkAction {
  kind: "link";
  skill: string;
  target: string;
  path: string;
  agents: string[];
  scope: string;
}

export interface UnlinkAction {
  kind: "unlink";
  skill: string;
  path: string;
  target: string;
}

export interface ExcludeAction {
  kind: "exclude";
  file: string;
  worktrees: string[];
}

export type Action = LinkAction | UnlinkAction | ExcludeAction;

export interface LinkPlan {
  actions: Action[];
  needsYou: NeedsYou[];
  unchanged: Unchanged[];
}

export interface LinkResult {
  changed: Change[];
  needsYou: NeedsYou[];
  unchanged: Unchanged[];
}

export type LinkCreator = (target: string, path: string, type: "dir" | "junction") => Promise<void>;

export interface LinkOptions {
  platform?: NodeJS.Platform;
  creator?: LinkCreator;
  prefer?: "symlink" | "junction";
}

function realish(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    const parent = dirname(p);
    return parent === p ? p : join(realish(parent), basename(p));
  }
}

const inside = (dir: string, p: string) => {
  const rel = relative(dir, p);
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
};
const posixRel = (dir: string, p: string) => relative(dir, p).split(sep).join("/");

function yamlGet(text: string, dotted: string): string | undefined {
  const keys = dotted.split(".");
  const indents: number[] = [];
  for (const line of text.split(/\r?\n/)) {
    const m = /^(\s*)([^\s#:][^:]*?)\s*:\s*(.*?)\s*$/.exec(line);
    if (!m) continue;
    const ind = m[1]!.length;
    while (indents.length && ind <= indents[indents.length - 1]!) indents.pop();
    if (m[2] !== keys[indents.length]) continue;
    if (indents.length === keys.length - 1) return m[3]!.replace(/\s+#.*$/, "").replace(/^(["'])(.*)\1$/, "$2");
    indents.push(ind);
  }
  return undefined;
}

function hasMarker(dir: string, m: ManualOnlyMarker): boolean {
  const read = (f: string) => {
    try {
      return readFileSync(join(dir, f), "utf8");
    } catch {
      return "";
    }
  };
  if (m.kind === "yaml") return yamlGet(read(m.file), m.key) === m.value;
  const fm = /^---\r?\n([\s\S]*?)\r?\n---/.exec(read("SKILL.md"));
  return fm !== null && yamlGet(fm[1]!, m.key) === m.value;
}

const markerAction = (dir: string, m: ManualOnlyMarker) =>
  m.kind === "yaml"
    ? `Set ${m.key}: ${m.value} in ${join(dir, m.file)}.`
    : `Add "${m.key}: ${m.value}" to the frontmatter of ${join(dir, "SKILL.md")}.`;

async function trackedPaths(worktree: string, paths: string[]): Promise<Set<string>> {
  if (paths.length === 0) return new Set();
  const rels = paths.map((p) => posixRel(worktree, p));
  const r = await runGit(worktree, ["ls-files", "-z", "--", ...rels]);
  const files = r.status === 0 ? r.stdout.split("\0").filter(Boolean) : [];
  return new Set(paths.filter((_, i) => files.some((f) => f === rels[i] || f.startsWith(`${rels[i]}/`))));
}

export async function planLinks(
  policy: Policy, device: Device, scope: LinkScope, state: State, env: Env = process.env,
): Promise<LinkPlan> {
  const registry = loadRegistry(policy, env);
  const agents = activeAgents(policy).filter((a) => registry[a]);
  const library = listLibrary(device.repo);
  const plan: LinkPlan = { actions: [], needsYou: [], unchanged: [] };
  const desired = new Map<string, LinkAction>();
  const reported = new Set<string>();
  const needs = (key: string, n: NeedsYou) => {
    if (!reported.has(key)) plan.needsYou.push(n), reported.add(key);
  };
  const userSkills = Object.fromEntries(agents.map((a) => [a, effective(policy, a, null).skills]));

  const add = (root: string, skill: string, seers: string[], scopeId: string) => {
    const target = library.get(skill);
    if (!target) {
      needs(`missing\0${skill}`, { reason_code: "skill_missing", action: `Add ${skill} to the library at ${device.repo}.` });
      return;
    }
    const path = join(root, skill);
    const prev = desired.get(path);
    if (prev) prev.agents = [...new Set([...prev.agents, ...seers])].sort();
    else desired.set(path, { kind: "link", skill, target, path, agents: [...seers].sort(), scope: scopeId });
  };

  const place = (scopeId: string, base: string | null, sets: Record<string, string[]>) => {
    const rootsOf = (a: string) => {
      const def: AgentDef = registry[a]!;
      const roots = base === null ? def.skillRoots.user : def.skillRoots.project;
      return roots.map((r) => ({ kind: r.kind, path: realish(base === null ? expandHome(r.path) : join(base, r.path)) }));
    };
    const readers = new Map<string, Set<string>>();
    for (const a of agents) for (const r of rootsOf(a)) readers.set(r.path, (readers.get(r.path) ?? new Set()).add(a));
    const done = new Set<string>();
    for (const a of agents) {
      for (const root of rootsOf(a).filter((r) => r.kind === "family")) {
        for (const skill of sets[a]!) {
          if (done.has(`${root.path}\0${skill}`)) continue;
          done.add(`${root.path}\0${skill}`);
          const rd = [...readers.get(root.path)!];
          const seers = rd.filter((b) => sets[b]!.includes(skill));
          if (seers.length === rd.length) {
            add(root.path, skill, seers, scopeId);
            continue;
          }
          for (const b of seers) {
            const own = rootsOf(b).find((r) => r.kind === "specific" && [...readers.get(r.path)!].every((c) => seers.includes(c)));
            if (own) add(own.path, skill, [b], scopeId);
            else needs(`root\0${b}\0${skill}\0${scopeId}`, {
              reason_code: "no_agent_root", agent: b, scope: scopeId,
              action: `${skill} is visible to ${b} but not to every agent reading ${root.path}, and ${b} has no folder of its own there. Change the rules so they agree.`,
            });
          }
        }
      }
    }
  };

  const covered: string[] = [];
  if (scope === "all") place("user", null, userSkills);
  const checkouts: Checkout[] = scope === "all" ? await discoverCheckouts(device) : [await checkoutAt(scope)];
  for (const co of checkouts) {
    const scopeId = `repo:${co.identity ?? co.path}`;
    const sets = Object.fromEntries(agents.map((a) => {
      const user = new Set(userSkills[a]);
      return [a, effective(policy, a, co.identity).skills.filter((s) => !user.has(s))];
    }));
    for (const wt of co.worktrees) {
      covered.push(wt);
      place(scopeId, wt, sets);
      const here = [...desired.keys()].filter((p) => inside(wt, p));
      for (const p of await trackedPaths(wt, here)) {
        desired.delete(p);
        plan.unchanged.push({
          items: [`skill:${basename(p)}`], reason_code: "tracked_path",
          reason: `${p} is tracked by git; ${NAME} never writes tracked paths`,
        });
      }
    }
    if (co.worktrees.length) plan.actions.push({ kind: "exclude", file: await gitPath(co.path, "info/exclude"), worktrees: co.worktrees });
  }

  for (const link of desired.values()) {
    for (const a of link.agents) {
      const m = registry[a]!.manualOnly;
      if (!m || policy.skills[link.skill]?.invocation !== "manual" || hasMarker(link.target, m)) continue;
      needs(`manual\0${a}\0${link.skill}`, { reason_code: "manual_marker_missing", agent: a, action: markerAction(link.target, m) });
    }
  }

  const unlinks: UnlinkAction[] = Object.entries(state.links)
    .filter(([p]) => !desired.has(p) && (scope === "all" || covered.some((w) => inside(w, p))))
    .map(([path, target]) => ({ kind: "unlink", skill: basename(path), path, target }));
  const links = [...desired.values()].sort((a, b) => a.path.localeCompare(b.path));
  plan.actions = [...links, ...unlinks, ...plan.actions];
  return plan;
}

const stripLong = (p: string) => p.replace(/^\\\\\?\\/, "");
const sameTarget = (link: string, current: string, expected: string) =>
  normalize(resolve(dirname(link), stripLong(current))) === normalize(resolve(stripLong(expected)));

async function lstatOrNull(p: string) {
  try {
    return await lstat(p);
  } catch {
    return null;
  }
}

const defaultCreator: LinkCreator = (target, path, type) => symlink(target, path, type);

export async function createDirLink(
  target: string, link: string, opts: LinkOptions = {},
): Promise<"symlink" | "junction" | "failed"> {
  const platform = opts.platform ?? process.platform;
  const create = opts.creator ?? defaultCreator;
  const tmp = `${link}.${NAME}-${process.pid}-${Date.now()}`;
  const attempts: ("dir" | "junction")[] =
    platform !== "win32" ? ["dir"] : opts.prefer === "junction" ? ["junction", "dir"] : ["dir", "junction"];
  let made: "symlink" | "junction" | null = null;
  for (const type of attempts) {
    try {
      await create(target, tmp, type);
      made = type === "dir" ? "symlink" : "junction";
      break;
    } catch {
      await rm(tmp, { force: true }).catch(() => {});
    }
  }
  if (!made) return "failed";
  try {
    await rename(tmp, link);
    return made;
  } catch {
    const bak = `${tmp}.old`;
    try {
      await rename(link, bak);
    } catch {
      await unlink(tmp).catch(() => {});
      return "failed";
    }
    try {
      await rename(tmp, link);
    } catch {
      await rename(bak, link).catch(() => {});
      await unlink(tmp).catch(() => {});
      return "failed";
    }
    await unlink(bak).catch(() => {});
    return made;
  }
}

async function writeExclude(a: ExcludeAction, state: State) {
  const lines = Object.keys(state.links).flatMap((p) =>
    a.worktrees.filter((w) => inside(w, p)).map((w) => `/${posixRel(w, p)}`),
  );
  let current = "";
  try {
    current = await readFile(a.file, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
  }
  const next = mergeExclude(current, lines, NAME);
  if (next === current) return;
  await mkdir(dirname(a.file), { recursive: true });
  const tmp = `${a.file}.${NAME}-${process.pid}`;
  await writeFile(tmp, next);
  await rename(tmp, a.file);
}

export async function applyLinks(actions: Action[], state: State, opts: LinkOptions = {}): Promise<LinkResult> {
  const out: LinkResult = { changed: [], needsYou: [], unchanged: [] };
  const collision = (path: string) =>
    out.needsYou.push({ reason_code: "collision", action: `Move or remove ${path}; ${NAME} does not replace what it did not create.` });

  const make = async (a: LinkAction, verb: string) => {
    await mkdir(dirname(a.path), { recursive: true });
    const kind = await createDirLink(a.target, a.path, opts);
    if (kind === "failed") {
      out.needsYou.push({ reason_code: "link_failed", action: `Allow symlinks or junctions at ${dirname(a.path)}, then sync again.` });
      return;
    }
    state.links[a.path] = a.target;
    out.changed.push({ operation: "link", item: `skill:${a.skill}`, summary: `${verb} skill:${a.skill} in ${dirname(a.path)}` });
  };

  for (const a of actions) {
    if (a.kind === "exclude") continue;
    const st = await lstatOrNull(a.path);
    const owned = state.links[a.path];
    const current = st?.isSymbolicLink() ? await readlink(a.path) : null;
    const ownedIntact = owned !== undefined && current !== null && sameTarget(a.path, current, owned);
    if (owned !== undefined && !ownedIntact) delete state.links[a.path];

    if (a.kind === "unlink") {
      if (ownedIntact) {
        await unlink(a.path);
        delete state.links[a.path];
        out.changed.push({ operation: "unlink", item: `skill:${a.skill}`, summary: `Removed skill:${a.skill} from ${dirname(a.path)}` });
      } else if (st) {
        out.unchanged.push({ items: [`skill:${a.skill}`], reason_code: "modified_link", reason: `${a.path} was changed by hand; ${NAME} left it` });
      }
      continue;
    }

    if (!st) await make(a, "Linked");
    else if (ownedIntact) {
      if (!sameTarget(a.path, current!, a.target)) await make(a, "Relinked");
    } else if (current !== null && owned === undefined && sameTarget(a.path, current, a.target)) {
      out.unchanged.push({ items: [`skill:${a.skill}`], reason_code: "unowned_link", reason: `${a.path} already links to the library but was not made by ${NAME}` });
    } else collision(a.path);
  }

  for (const a of actions) if (a.kind === "exclude") await writeExclude(a, state);
  saveState(state);
  return out;
}
