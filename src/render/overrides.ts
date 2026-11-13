import { lstatSync, readdirSync, existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { CodexRegionError, codexPartHash, codexRawPartHash, disabledOutsideRegion, readCodexRegion, replaceCodexPart, SKILLS_PART, skillsConfigBody } from "../agents/codex.js";
import { activeAgents, loadRegistry, type Env } from "../agents/registry.js";
import { expandHome, listLibrary, type Checkout, type Device } from "../device.js";
import { editFile, TrackedCheckError, TrackedPathError } from "../fsedit.js";
import { setMember } from "../jsonedit.js";
import { NAME } from "../name.js";
import type { Change, NeedsYou, Unchanged } from "../output.js";
import { deviceExternal } from "../inventory.js";
import { pluginProvider } from "../policy/parse.js";
import { effective } from "../policy/resolve.js";
import type { Policy } from "../policy/types.js";
import { saveState, type State } from "../state.js";
import { gitPath } from "../worktrees.js";
import { inside, realish, trackedPaths, writeExclude, type ExcludeAction } from "./links.js";
import type { RenderOutcome } from "./outcome.js";

export * from "./exports.js";

const PART = SKILLS_PART;
const HAND = `${SKILLS_PART}-hand`;

export interface JsonOverride {
  kind: "json";
  file: string;
  key: string;
  shape: "list" | "map";
  entries: string[];
  tracked: string;
  scope: string;
  agent: string;
}

export interface CodexOverride {
  kind: "codex";
  file: string;
  entries: string[];
  // worktrees this file belongs to; scopeId is the repo scope reported in effects
  scope: string[];
  scopeId: string;
}

export type OverrideAction = JsonOverride | CodexOverride | ExcludeAction;

export interface OverridePlan {
  actions: OverrideAction[];
  needsYou: NeedsYou[];
  unchanged: Unchanged[];
}

export interface OverrideResult {
  changed: Change[];
  needsYou: NeedsYou[];
  unchanged: Unchanged[];
  outcomes: RenderOutcome[];
}

const ownedKey = (file: string, key: string) => `override:${file}:${key}`;
const readOwned = (state: State, file: string, key: string): string[] => {
  try {
    return JSON.parse(state.keys[ownedKey(file, key)] ?? "[]") as string[];
  } catch {
    return [];
  }
};
const writeOwned = (state: State, file: string, key: string, owned: string[]) => {
  if (owned.length) state.keys[ownedKey(file, key)] = JSON.stringify([...owned].sort());
  else delete state.keys[ownedKey(file, key)];
};

const realDir = (p: string) => {
  try {
    return lstatSync(p).isDirectory();
  } catch {
    return false;
  }
};

function duplicateFolders(root: string, visible: Set<string>): string[] {
  let names: string[];
  try {
    names = readdirSync(root);
  } catch {
    return [];
  }
  return names.filter((n) => visible.has(n) && realDir(join(root, n)) && existsSync(join(root, n, "SKILL.md"))).sort();
}

export async function planOverrides(
  policy: Policy, device: Device, co: Checkout, state: State, env: Env = process.env,
): Promise<OverridePlan> {
  const registry = loadRegistry(policy, env);
  const agents = activeAgents(policy).filter((a) => registry[a]);
  const library = listLibrary(device.repo);
  const plan: OverridePlan = { actions: [], needsYou: [], unchanged: [] };
  const external = deviceExternal(device);
  const scopeId = `repo:${co.identity ?? co.path}`;
  const visible = (a: string) =>
    new Set([...effective(policy, a, co.identity).skills, ...effective(policy, a, null).skills].filter((s) => library.has(s)));

  const userVisible = (a: string) => new Set(effective(policy, a, null).skills);
  const hideable = (a: string, wt: string, folders: string[]): string[] => {
    const def = registry[a]!;
    const placed = (f: string) =>
      Object.keys(state.links).some((p) => basename(p) === f && inside(wt, p) && def.skillRoots.project.some((r) => join(wt, r.path) === dirname(p)));
    const ok = folders.filter((f) => userVisible(a).has(f) || placed(f));
    for (const f of folders.filter((x) => !ok.includes(x))) {
      plan.needsYou.push({
        reason_code: "personal_copy_unreachable", agent: a, scope: scopeId,
        action: `${f} is visible to ${a} only through the repo copy in ${wt}, and the personal copy is not linked for ${a} there. Give ${f} at user scope or remove the repo copy through repo review.`,
      });
    }
    return ok;
  };

  const codexDef = agents.map((a) => registry[a]!).find((d) => d.hideRepoCopy?.kind === "codex-skills-config");
  const codexFile = codexDef?.hideRepoCopy ? expandHome(codexDef.hideRepoCopy.file) : null;
  const codexEntries: string[] = [];
  let sawJson = false;
  const jsonFiles: string[] = [];

  // A repo-scoped deny of a skill linked at user scope: an agent with a skill lever turns the copy off there,
  // and one without a lever has already been demoted to the checkout by planLinks.
  const hidden = (a: string): string[] => {
    const at = new Set(effective(policy, a, co.identity).skills);
    return effective(policy, a, null).skills.filter((s) => !at.has(s) && library.has(s)).sort();
  };
  // A project copy that duplicates a link the agent really has at user scope is hidden by its own lever.
  // Rule-level visibility is not enough: an agent demoted to the checkout has no user copy to prefer.
  const ownedFolders = (a: string, root: string): string[] => {
    const roots = registry[a]!.skillRoots.user.map((r) => realish(expandHome(r.path)));
    const atUser = new Set(Object.keys(state.links).filter((p) => roots.includes(dirname(p))).map((p) => basename(p)));
    return Object.keys(state.links)
      .filter((p) => dirname(p) === realish(root) || dirname(p) === root)
      .map((p) => basename(p))
      .filter((n) => atUser.has(n) && existsSync(join(root, n)));
  };

  interface Want { file: string; key: string; shape: "list" | "map"; entries: Set<string>; hide: Set<string>; tracked: string; agent: string }
  const wants = new Map<string, Want>();
  const pluginSaid = new Set<string>();
  const want = (file: string, key: string, shape: Want["shape"], tracked: string, agent: string): Want => {
    const id = `${file}\0${key}`;
    if (!wants.has(id)) wants.set(id, { file, key, shape, entries: new Set(), hide: new Set(), tracked, agent });
    return wants.get(id)!;
  };

  for (const wt of co.worktrees) {
    for (const a of agents) {
      const def = registry[a]!;
      const hide = def.hideRepoCopy;
      if (hide?.kind === "pi-settings-filter") {
        const dups = def.skillRoots.project
          .filter((r) => r.kind === "family")
          .flatMap((r) => [...duplicateFolders(join(wt, r.path), visible(a)), ...ownedFolders(a, join(wt, r.path))]);
        const w = want(join(wt, hide.file), hide.key, "list", "no_local_lever", a);
        for (const f of hideable(a, wt, [...new Set(dups)])) w.entries.add(`!${f}`);
      } else if (hide?.kind === "codex-skills-config") {
        for (const r of def.skillRoots.project.filter((x) => x.kind === "family")) {
          for (const f of hideable(a, wt, duplicateFolders(join(wt, r.path), visible(a)))) codexEntries.push(join(wt, r.path, f, "SKILL.md"));
        }
      }
      if (def.pluginOverride) {
        // A2/R46: the rule prefers a plugin's copy, so the override names the skill and only exists while a
        // plugin entry provides it. Without one, the personal copy stays; hiding it would leave no copy at all.
        const w = want(join(wt, def.pluginOverride.file), def.pluginOverride.key, "map", "tracked_settings", a);
        for (const i of effective(policy, a, co.identity).usePlugin.filter((x) => x.startsWith("skill:"))) {
          if (!pluginProvider(external, i)) {
            if (!pluginSaid.has(i)) {
              plan.needsYou.push({
                reason_code: "dependency_missing", agent: a, scope: scopeId,
                action: `${i} is set to use the plugin copy, but no [external] plugin entry provides it. Install that plugin or replace the use_plugin rule with give.`,
              });
              pluginSaid.add(i);
            }
            continue;
          }
          w.entries.add(i.split(":").at(-1)!);
        }
      }
      if (def.skillHide) {
        const w = want(join(wt, def.skillHide.file), def.skillHide.key, "map", "cannot_enforce", a);
        for (const n of hidden(a)) {
          w.entries.add(n);
          w.hide.add(n);
        }
      }
    }
  }

  for (const wt of co.worktrees) {
    for (const w of wants.values()) {
      if (!inside(wt, w.file)) continue;
      const entries = [...w.entries].sort();
      if (entries.length === 0 && readOwned(state, w.file, w.key).length === 0) continue;
      const tracked = await trackedPaths(wt, [w.file]);
      if (!tracked) {
        plan.needsYou.push({ reason_code: "tracked_check_failed", scope: scopeId, action: `git ls-files failed in ${wt}; fix the checkout, then sync again.` });
        continue;
      }
      if (tracked.size) {
        // An entry agentcfg wrote stays in a tracked file until someone edits that file, so a rule that no
        // longer wants it is an enforcement gap, not a change the next sync can make.
        // Entries already gone from the file are not a gap; the stored record of them is dropped.
        const owned = readOwned(state, w.file, w.key);
        const present = await readEntries(w.file, w.key);
        if (present && owned.some((e) => !present.includes(e))) writeOwned(state, w.file, w.key, owned.filter((e) => present.includes(e)));
        const stale = owned.filter((entry) => !entries.includes(entry) && (present === null || present.includes(entry)));
        if (entries.length || stale.length) {
          const names = (stale.length ? stale : entries).map((e) => e.replace(/^!/, "")).join(", ");
          plan.needsYou.push({
            reason_code: w.hide.size || stale.length ? "cannot_enforce" : w.tracked, scope: scopeId,
            action: stale.length
              ? `${w.file} is tracked by git, so ${NAME} cannot clear ${names} there. ${names} stays as it is in this repo until the file stops being tracked or the rules change.`
              : w.tracked === "no_local_lever"
                ? `${w.file} is tracked by git, so Pi has no local way to hide the repo copy of ${names}. ${NAME} does not edit tracked files; remove the repo copy through repo review.`
                : w.hide.size
                  ? `${w.file} is tracked by git, so ${NAME} cannot hide ${names} in this repo. ${names} stays visible there until the file stops being tracked or the rules change.`
                  : `${w.file} is tracked by git; ${NAME} does not edit it. Turn off ${names} there through repo review.`,
          });
        }
        if (stale.length && entries.length) {
          const names = entries.map((e) => e.replace(/^!/, "")).join(", ");
          plan.needsYou.push({
            reason_code: w.hide.size ? "cannot_enforce" : w.tracked, scope: scopeId,
            action: `${w.file} is tracked by git; ${NAME} cannot update ${names} there. Review the entries in the repo.`,
          });
        }
        continue;
      }
      sawJson = true;
      jsonFiles.push(w.file);
      plan.actions.push({ kind: "json", file: w.file, key: w.key, shape: w.shape, entries, tracked: w.tracked, scope: scopeId, agent: w.agent });
    }
  }

  if (codexFile) {
    const entries = [...new Set(codexEntries)].sort();
    const ownedHere = [...readOwned(state, codexFile, PART), ...readOwned(state, codexFile, HAND)].filter((p) => co.worktrees.some((w) => inside(w, p)));
    if (entries.length || ownedHere.length) plan.actions.push({ kind: "codex", file: codexFile, entries, scope: co.worktrees, scopeId });
  }

  if (sawJson && co.worktrees.length) {
    plan.actions.push({ kind: "exclude", file: await gitPath(co.path, "info/exclude"), worktrees: co.worktrees, paths: jsonFiles });
  }
  return plan;
}

async function readText(path: string): Promise<string | null> {
  try {
    return await readFile(path, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw e;
  }
}

export interface AdoptOverridesResult {
  changed: Change[];
  needsYou: NeedsYou[];
}

function jsonEntries(text: string, key: string): string[] {
  const doc: unknown = JSON.parse(text);
  const v = typeof doc === "object" && doc !== null ? (doc as Record<string, unknown>)[key] : undefined;
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string")
    : typeof v === "object" && v !== null ? Object.keys(v).filter((k) => (v as Record<string, unknown>)[k] === "off") : [];
}

const readEntries = async (file: string, key: string): Promise<string[] | null> => {
  try {
    const text = await readText(file);
    return text === null ? [] : jsonEntries(text, key);
  } catch {
    return null;
  }
};

// Pi entries already present become owned; Codex entries outside the region stay hand-written and are only remembered.
export async function adoptOverrides(actions: OverrideAction[], state: State): Promise<AdoptOverridesResult> {
  const out: AdoptOverridesResult = { changed: [], needsYou: [] };
  for (const a of actions) {
    if (a.kind === "exclude") continue;
    let present: string[];
    try {
      const text = await readText(a.file);
      if (text === null) continue;
      if (a.kind === "codex") present = disabledOutsideRegion(text);
      else present = jsonEntries(text, a.key);
    } catch (e) {
      out.needsYou.push({ reason_code: "override_failed", action: `Could not read ${a.file} (${e instanceof SyntaxError ? "not valid JSON" : errCode(e)}); fix it, then import again.` });
      continue;
    }
    const key = a.kind === "codex" ? HAND : a.key;
    const owned = readOwned(state, a.file, key);
    const adopt = a.entries.filter((e) => present.includes(e) && !owned.includes(e));
    if (!adopt.length) continue;
    writeOwned(state, a.file, key, [...owned, ...adopt]);
    for (const e of adopt) {
      out.changed.push({
        operation: "own", item: `skill:${folderOf(e)}`,
        summary: a.kind === "codex" ? `Keep the hand-written ${e} in ${a.file}; it already hides the repo copy` : `Take ownership of ${e} in ${a.file}`,
      });
    }
  }
  return out;
}

const errCode = (e: unknown) => (e as NodeJS.ErrnoException).code ?? (e as Error).message;
const folderOf = (entry: string) => (entry.endsWith("SKILL.md") ? basename(dirname(entry)) : entry.replace(/^!/, ""));

interface JsonEdit {
  transform: (cur: string | null) => string | null | undefined;
  owned: string[];
  hand: string[];
}

function editJson(a: JsonOverride, owned: string[]): JsonEdit {
  const edit: JsonEdit = { transform: () => undefined, owned, hand: [] };
  edit.transform = (cur) => {
    let obj: Record<string, unknown> = {};
    if (cur !== null && cur.trim() !== "") {
      const parsed: unknown = JSON.parse(cur);
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new Error("not a JSON object");
      obj = parsed as Record<string, unknown>;
    }
    const had = obj[a.key];
    let next: unknown;
    if (a.shape === "list") {
      if (had !== undefined && !Array.isArray(had)) throw new Error(`${a.key} is not an array`);
      const arr = (had as string[] | undefined) ?? [];
      const hand = a.entries.filter((e) => owned.includes(e) && !arr.includes(e));
      const out = arr.filter((e) => !(owned.includes(e) && !a.entries.includes(e)));
      for (const e of a.entries) if (!out.includes(e) && !hand.includes(e)) out.push(e);
      edit.hand = hand;
      edit.owned = [...a.entries.filter((e) => !hand.includes(e) && (owned.includes(e) || !arr.includes(e))), ...hand];
      next = out.length ? out : undefined;
    } else {
      if (had !== undefined && (typeof had !== "object" || had === null || Array.isArray(had))) throw new Error(`${a.key} is not an object`);
      const m = (had as Record<string, unknown> | undefined) ?? {};
      const hand = a.entries.filter((e) => owned.includes(e) && m[e] !== "off");
      const out = { ...m };
      for (const o of owned) if (!a.entries.includes(o) && out[o] === "off") delete out[o];
      for (const e of a.entries) if (!(e in out) && !hand.includes(e)) out[e] = "off";
      edit.hand = hand;
      edit.owned = [...a.entries.filter((e) => !hand.includes(e) && ((owned.includes(e) && m[e] === "off") || !(e in m))), ...hand];
      next = Object.keys(out).length ? out : undefined;
    }
    if (JSON.stringify(had) === JSON.stringify(next)) return undefined;
    const rest = Object.keys(obj).filter((k) => k !== a.key);
    if (next === undefined && rest.length === 0) return cur === null || owned.length === 0 ? undefined : null;
    if (cur === null || cur.trim() === "") return `${JSON.stringify({ [a.key]: next }, null, 2)}\n`;
    return setMember(cur, a.key, next);
  };
  return edit;
}

export async function applyOverrides(actions: OverrideAction[], state: State): Promise<OverrideResult> {
  const out: OverrideResult = { changed: [], needsYou: [], unchanged: [], outcomes: [] };
  const fail = (path: string, e: unknown, agent = "all", scope = "user") => {
    if (e instanceof TrackedCheckError) {
      out.needsYou.push({ reason_code: "tracked_check_failed", action: `${path}: git could not check tracked status; nothing was written. Fix the checkout, then sync again.` });
    } else if (e instanceof TrackedPathError) {
      out.needsYou.push({ reason_code: "tracked_path", action: `${path} is tracked by git; ${NAME} never writes tracked paths.` });
      out.outcomes.push({ item: "", agent, scope, layer: "config", before: "unchanged", after: "unchanged", state: "failed", reason_code: "tracked_path", file: path });
    } else {
      out.needsYou.push({ reason_code: "override_failed", action: `Could not update ${path} (${errCode(e)}); fix it, then sync again.` });
      out.outcomes.push({ item: "", agent, scope, layer: "config", before: "unchanged", after: "unchanged", state: "failed", reason_code: "override_failed", file: path });
    }
  };
  const report = (file: string, agent: string, before: string[], after: string[], scope: string) => {
    for (const e of after.filter((x) => !before.includes(x))) {
      out.changed.push({ operation: "override", item: `skill:${folderOf(e)}`, summary: `Set ${e} in ${file}` });
      out.outcomes.push({ item: `skill:${folderOf(e)}`, agent, scope, layer: "config", before: "shown", after: "hidden", state: "applied", file });
    }
    for (const e of before.filter((x) => !after.includes(x))) {
      out.changed.push({ operation: "unoverride", item: `skill:${folderOf(e)}`, summary: `Removed ${e} from ${file}` });
      out.outcomes.push({ item: `skill:${folderOf(e)}`, agent, scope, layer: "config", before: "hidden", after: "shown", state: "applied", file });
    }
  };

  const excludes = actions.filter((a): a is ExcludeAction => a.kind === "exclude");
  const blocked: string[] = [];
  for (const x of excludes) {
    for (const p of x.paths) state.keys[`exclude:${p}`] = "1";
    try {
      await writeExclude(x, state);
    } catch (e) {
      blocked.push(...x.worktrees);
      for (const p of x.paths) delete state.keys[`exclude:${p}`];
      out.needsYou.push({ reason_code: "exclude_failed", action: `Could not update ${x.file} (${errCode(e)}); fix it, then sync again.` });
    }
  }

  try {
    for (const a of actions) {
      if (a.kind === "exclude") continue;
      if (a.kind === "json") {
        if (blocked.some((w) => inside(w, a.file))) continue;
        try {
          const owned = readOwned(state, a.file, a.key);
          const edit = editJson(a, owned);
          await editFile(a.file, edit.transform);
          writeOwned(state, a.file, a.key, edit.owned);
          if (edit.owned.length === 0) delete state.keys[`exclude:${a.file}`];
          report(a.file, a.agent, owned, edit.owned, a.scope);
          if (edit.hand.length) {
            out.needsYou.push({
              reason_code: "hand_edited",
              action: `${a.file} no longer has ${edit.hand.join(", ")} as ${NAME} wrote it; ${NAME} left it. Restore the entry or drop the rule, then sync again.`,
            });
          }
        } catch (e) {
          fail(a.file, e);
        }
        continue;
      }
      try {
        const before = readOwned(state, a.file, PART);
        const handBefore = readOwned(state, a.file, HAND);
        const inScope = (p: string) => a.scope.some((w) => inside(w, p));
        const wanted = [...before.filter((p) => !inScope(p)), ...a.entries].sort();
        const hashKey = `codex:${a.file}:${PART}`;
        let handEdited = false;
        let outside = new Set<string>();
        let written: string[] = wanted;
        await editFile(a.file, (cur) => {
          outside = new Set(disabledOutsideRegion(cur ?? ""));
          written = wanted.filter((p) => !outside.has(p));
          const body = readCodexRegion(cur ?? "")[PART];
          const stamp = state.hashes[hashKey];
          if (body !== undefined && codexPartHash(body) !== stamp && codexRawPartHash(body) !== stamp) {
            if (body === skillsConfigBody(written)) return undefined;
            handEdited = true;
            return undefined;
          }
          return replaceCodexPart(cur ?? "", PART, skillsConfigBody(written));
        });
        if (handEdited) {
          out.needsYou.push({
            reason_code: "hand_edited",
            action: `${a.file} has hand edits inside the ${NAME} region (${PART}). Delete that part to let ${NAME} rewrite it, then sync again.`,
          });
          continue;
        }
        writeOwned(state, a.file, PART, written);
        writeOwned(state, a.file, HAND, [...handBefore.filter((p) => !inScope(p)), ...a.entries.filter((p) => outside.has(p))]);
        if (written.length) state.hashes[hashKey] = codexPartHash(skillsConfigBody(written));
        else delete state.hashes[hashKey];
        report(a.file, "codex", before, written, a.scopeId);
        for (const p of a.entries.filter((x) => outside.has(x) && !handBefore.includes(x))) {
          out.unchanged.push({ items: [`skill:${folderOf(p)}`], reason_code: "hand_override", reason: `${p} is already disabled by hand in ${a.file}` });
        }
        for (const p of handBefore.filter((x) => inScope(x) && !a.entries.includes(x) && outside.has(x))) {
          out.needsYou.push({
            reason_code: "hand_override_left",
            action: `${a.file} still disables ${p} by hand, but the policy no longer hides that repo copy; remove it by hand from ${a.file}.`,
          });
        }
      } catch (e) {
        if (e instanceof CodexRegionError) {
          out.needsYou.push({ reason_code: "hand_edited", action: `${a.file}: ${e.message}. Fix the ${NAME} region by hand or delete it, then sync again.` });
        } else fail(a.file, e, "codex", a.scopeId);
      }
    }
  } finally {
    for (const x of excludes) {
      if (blocked.some((w) => x.worktrees.includes(w))) continue;
      try {
        await writeExclude(x, state);
      } catch (e) {
        out.needsYou.push({ reason_code: "exclude_failed", action: `Could not update ${x.file} (${errCode(e)}); fix it, then sync again.` });
      }
    }
    const blockedStore = saveState(state);
    if (blockedStore) out.needsYou.push(blockedStore);
  }
  return out;
}
