import { createHash } from "node:crypto";
import { parse as parseToml, stringify } from "smol-toml";
import { NAME } from "../name.js";
import { VERBS, parseItemId, type External, type McpDef, type Rule, type SkillSettings, type SourceFields, type Target } from "./types.js";

const EXTERNAL_HEADER = `# 4 · External (written by ${NAME}; read-only)`;
const EXTERNAL_COMMENT = /^#\s*4\s*·\s*External/;

const FAMILY_RANK: Record<string, number> = {
  skills: 1, mcp: 1.1, bundles: 1.2, sources: 1.25, agents: 1.3, targets: 2, rule: 3, exports: 3.5, external: 4,
};

interface Block {
  family: string;
  sub?: string;
  array: boolean;
  header: number;
  end: number;
  contentEnd: number;
}

interface Entry {
  key: string;
  start: number;
  end: number;
}

type Value = string | boolean | number | Value[] | { [k: string]: Value | undefined };

function lex(line: string): { code: string; delta: number } {
  let quote = "";
  let delta = 0;
  for (let i = 0; i < line.length; i++) {
    const c = line[i]!;
    if (quote) {
      if (c === "\\" && quote === '"') i++;
      else if (c === quote) quote = "";
    } else if (c === '"' || c === "'") quote = c;
    else if (c === "#") return { code: line.slice(0, i), delta };
    else if (c === "[" || c === "{") delta++;
    else if (c === "]" || c === "}") delta--;
  }
  return { code: line, delta };
}

function splitKeyPath(path: string): string[] {
  const parts: string[] = [];
  let cur = "";
  let quote = "";
  for (const c of path) {
    if (quote) {
      if (c === quote) quote = "";
      else cur += c;
    } else if (c === '"' || c === "'") quote = c;
    else if (c === ".") { parts.push(cur.trim()); cur = ""; }
    else cur += c;
  }
  parts.push(cur.trim());
  return parts;
}

function scanBlocks(lines: string[]): Block[] {
  const blocks: Block[] = [];
  let depth = 0;
  lines.forEach((line, i) => {
    const { code, delta } = lex(line);
    const t = code.trim();
    if (depth === 0 && t.startsWith("[")) {
      const m = /^(\[\[?)\s*(.+?)\s*\]\]?$/.exec(t);
      if (m) {
        const [family, ...rest] = splitKeyPath(m[2]!);
        const prev = blocks[blocks.length - 1];
        if (prev) prev.end = i;
        blocks.push({
          family: family!, array: m[1] === "[[", header: i, end: lines.length, contentEnd: i,
          ...(rest.length ? { sub: rest.join(".") } : {}),
        });
        return;
      }
    }
    depth = Math.max(0, depth + delta);
    const cur = blocks[blocks.length - 1];
    if (cur && t !== "") cur.contentEnd = i;
  });
  return blocks;
}

function scanEntries(lines: string[], block: Block): Entry[] {
  const entries: Entry[] = [];
  let depth = 0;
  let open: Entry | undefined;
  for (let i = block.header + 1; i < block.end; i++) {
    const { code, delta } = lex(lines[i]!);
    if (depth === 0) {
      const m = /^\s*("[^"]*"|'[^']*'|[A-Za-z0-9_.-]+)\s*=/.exec(code);
      if (m) {
        open = { key: m[1]!.replace(/^["']|["']$/g, ""), start: i, end: i };
        entries.push(open);
      } else open = undefined;
    }
    if (open) open.end = i;
    depth = Math.max(0, depth + delta);
  }
  return entries;
}

const commentRunStart = (lines: string[], idx: number) => {
  while (idx > 0 && lines[idx - 1]!.trim().startsWith("#")) idx--;
  return idx;
};

const bareKey = (k: string) => (/^[A-Za-z0-9_-]+$/.test(k) ? k : JSON.stringify(k));
const scalar = (v: string | boolean | number) => stringify({ v }).replace(/^v = /, "").trimEnd();

function render(v: Value): string {
  if (Array.isArray(v)) return `[${v.map(render).join(", ")}]`;
  if (typeof v === "object") {
    const parts = Object.entries(v).filter(([, x]) => x !== undefined).map(([k, x]) => `${bareKey(k)} = ${render(x!)}`);
    return parts.length ? `{ ${parts.join(", ")} }` : "{}";
  }
  return scalar(v);
}

function canonicalTarget(to: string | Target): unknown {
  if (typeof to === "string") return ["name", to];
  const repos = to.repos === undefined ? undefined : [...(Array.isArray(to.repos) ? to.repos : [to.repos])].sort();
  const agents = to.agents === undefined ? undefined : [...to.agents].sort();
  return ["inline", repos ?? null, agents ?? null];
}

const canonical = (r: Rule) => JSON.stringify([r.verb, [...r.items].sort(), canonicalTarget(r.to)]);

export function ruleId(rule: Rule): string {
  return `r-${createHash("sha1").update(canonical(rule)).digest("hex").slice(0, 8)}`;
}

interface RuleBlock {
  block: Block;
  rule: Rule | undefined;
}

function readRules(lines: string[], blocks: Block[]): RuleBlock[] {
  return blocks.filter((b) => b.array && b.family === "rule").map((block) => {
    try {
      const raw = parseToml(lines.slice(block.header + 1, block.end).join("\n")) as Record<string, unknown>;
      const verb = VERBS.find((v) => raw[v] !== undefined);
      const items = verb && raw[verb];
      const to = raw.to;
      if (!verb || !Array.isArray(items) || !(typeof to === "string" || (typeof to === "object" && to !== null))) {
        return { block, rule: undefined };
      }
      const rule: Rule = { verb, items: items as string[], to: to as string | Target };
      if (typeof raw.id === "string") rule.id = raw.id;
      return { block, rule };
    } catch {
      return { block, rule: undefined };
    }
  });
}

class Doc {
  lines: string[];
  private readonly cr: string;

  constructor(text: string) {
    this.lines = text.split("\n");
    this.cr = text.includes("\r\n") ? "\r" : "";
  }

  get text() { return this.lines.join("\n"); }
  mk(...ls: string[]) { return ls.map((l) => l + this.cr); }
  blocks() { return scanBlocks(this.lines); }
  splice(at: number, remove: number, ...ls: string[]) { this.lines.splice(at, remove, ...this.mk(...ls)); }

  private eof() {
    return this.lines[this.lines.length - 1] === "" ? this.lines.length - 1 : this.lines.length;
  }

  insertTable(rank: number, tableLines: string[], same: (b: Block) => boolean) {
    const blocks = this.blocks();
    const sameBlocks = blocks.filter(same);
    const last = sameBlocks[sameBlocks.length - 1];
    if (last) {
      const blankBefore = last.header > 0 && this.lines[last.header - 1]!.trim() === "";
      this.splice(last.contentEnd + 1, 0, ...(blankBefore ? [""] : []), ...tableLines);
      return;
    }
    const starts = blocks
      .filter((b) => (FAMILY_RANK[b.family] ?? 0) > rank)
      .map((b) => commentRunStart(this.lines, b.header));
    if (rank < 4) {
      const ext = this.lines.findIndex((l) => EXTERNAL_COMMENT.test(l));
      if (ext >= 0) starts.push(ext);
    }
    const before = starts.length > 0;
    const at = before ? Math.min(...starts) : this.eof();
    const lead = at > 0 && this.lines[at - 1]!.trim() !== "";
    this.splice(at, 0, ...(lead ? [""] : []), ...tableLines, ...(before ? [""] : []));
  }

  tableBlock(family: string, sub?: string) {
    return this.blocks().find((b) => !b.array && b.family === family && b.sub === sub);
  }

  upsertEntry(family: string, key: string, value: string) {
    const block = this.tableBlock(family);
    if (!block) {
      this.insertTable(FAMILY_RANK[family]!, [`[${family}]`, `${bareKey(key)} = ${value}`], (b) => !b.array && b.family === family && b.sub === undefined);
      return;
    }
    const entries = scanEntries(this.lines, block);
    this.setKey(block, entries, key, value);
  }

  setKey(block: Block, entries: Entry[], key: string, value: string) {
    const existing = entries.find((e) => e.key === key);
    if (existing) {
      const first = this.lines[existing.start]!;
      const prefix = /^\s*(?:"[^"]*"|'[^']*'|[A-Za-z0-9_.-]+)\s*=\s*/.exec(first)![0];
      const lastLine = this.lines[existing.end]!;
      const code = lex(lastLine).code;
      const comment = code.length < lastLine.length ? lastLine.slice(code.trimEnd().length).replace(/\r$/, "") : "";
      this.lines.splice(existing.start, existing.end - existing.start + 1, ...this.mk(`${prefix}${value}${comment}`));
      return;
    }
    const ref = entries[entries.length - 1];
    const col = ref ? /^\s*(?:"[^"]*"|'[^']*'|[A-Za-z0-9_.-]+)\s*(?==)/.exec(this.lines[ref.start]!)![0].length : 0;
    const k = bareKey(key);
    const at = block.contentEnd + 1;
    this.splice(at, 0, `${k.length < col ? k.padEnd(col) : `${k} `}= ${value}`);
  }

  removeLines(start: number, end: number) {
    this.lines.splice(start, end - start + 1);
    if (start > 0 && this.lines[start - 1]!.trim() === "" && this.lines[start]?.trim() === "") this.lines.splice(start, 1);
  }
}

export function addRule(text: string, rule: Rule): { text: string; id: string } {
  const doc = new Doc(text);
  const wanted = canonical(rule);
  const found = readRules(doc.lines, doc.blocks());
  for (const { rule: r } of found) {
    if (r && canonical(r) === wanted) return { text, id: r.id ?? ruleId(r) };
  }
  const id = rule.id ?? ruleId(rule);
  if (found.some(({ rule: r }) => r?.id === id)) throw new Error(`rule id "${id}" is already used by a different rule`);
  const to = typeof rule.to === "string" ? scalar(rule.to) : render({ repos: rule.to.repos, agents: rule.to.agents });
  doc.insertTable(
    3,
    ["[[rule]]", `id = ${scalar(id)}`, `${rule.verb} = ${render(rule.items)}`, `to = ${to}`],
    (b) => b.array && b.family === "rule",
  );
  return { text: doc.text, id };
}

export function removeRule(text: string, id: string): string {
  const doc = new Doc(text);
  const hit = readRules(doc.lines, doc.blocks()).find(({ rule }) => rule && (rule.id === id || ruleId(rule) === id));
  if (!hit) throw new Error(`no rule with id "${id}"`);
  doc.removeLines(hit.block.header, hit.block.contentEnd);
  return doc.text;
}

export function upsertTarget(text: string, name: string, target: Target): string {
  const doc = new Doc(text);
  doc.upsertEntry("targets", name, render({ repos: target.repos, agents: target.agents }));
  return doc.text;
}

export function defineItem(text: string, id: string, def: SkillSettings | string[] | McpDef): string {
  const parsed = parseItemId(id);
  if (!parsed) throw new Error(`bad item id "${id}"; use skill:, mcp: or bundle:`);
  if (parsed.kind === "source") throw new Error("a source is defined with writeSource");
  const doc = new Doc(text);
  if (parsed.kind === "skill") doc.upsertEntry("skills", parsed.name, render(def as Value));
  else if (parsed.kind === "bundle") {
    if (!Array.isArray(def)) throw new Error("a bundle definition is an array of skill names");
    doc.upsertEntry("bundles", parsed.name, render(def));
  } else defineMcp(doc, parsed.name, def as McpDef);
  return doc.text;
}

function defineMcp(doc: Doc, name: string, def: McpDef) {
  const { native, ...rest } = def;
  const want = Object.entries(rest).filter(([, v]) => v !== undefined) as [string, Value][];
  const subtables = Object.entries(native ?? {}).flatMap(([agent, t]) => [
    "", `[mcp.${bareKey(name)}.native.${bareKey(agent)}]`, ...Object.entries(t).map(([k, v]) => `${bareKey(k)} = ${render(v as Value)}`),
  ]);
  // Sub-tables are rewritten from the definition; a hand-written [mcp.<name>.oauth] would also clash with the inline value.
  for (const b of doc.blocks().filter((b) => !b.array && b.family === "mcp" && b.sub?.startsWith(`${name}.`)).reverse()) {
    doc.removeLines(b.header, b.contentEnd);
  }
  const block = doc.tableBlock("mcp", name);
  if (!block) {
    const header = `[mcp.${bareKey(name)}]`;
    doc.insertTable(1.1, [header, ...want.map(([k, v]) => `${k} = ${render(v)}`), ...subtables], (b) => !b.array && b.family === "mcp");
    return;
  }
  const keep = new Set(want.map(([k]) => k));
  for (const e of scanEntries(doc.lines, block).reverse()) {
    if (!keep.has(e.key)) doc.lines.splice(e.start, e.end - e.start + 1);
  }
  const fresh = () => doc.blocks().find((b) => !b.array && b.family === "mcp" && b.sub === name)!;
  for (const [k, v] of want) doc.setKey(fresh(), scanEntries(doc.lines, fresh()), k, render(v));
  if (subtables.length) doc.splice(fresh().contentEnd + 1, 0, ...subtables);
}

export function removeMcp(text: string, name: string): string {
  const doc = new Doc(text);
  const hits = doc.blocks().filter((b) => !b.array && b.family === "mcp" && (b.sub === name || b.sub?.startsWith(`${name}.`)));
  for (const b of hits.reverse()) doc.removeLines(b.header, b.contentEnd);
  const table = doc.tableBlock("mcp");
  const inline = table && scanEntries(doc.lines, table).find((e) => e.key === name);
  if (inline) doc.removeLines(inline.start, inline.end);
  return doc.text;
}

// Sets [agents.<id>.mcp] ignore; an empty list removes the key, and the table too when dropEmpty and nothing else is in it.
export function setMcpIgnore(text: string, agent: string, names: string[], dropEmpty: boolean): string {
  const doc = new Doc(text);
  const parent = doc.tableBlock("agents", agent);
  if (parent && scanEntries(doc.lines, parent).some((e) => e.key === "mcp" || e.key.startsWith("mcp."))) {
    throw new Error(`[agents.${agent}] sets mcp inline; add ignore there by hand`);
  }
  const sub = `${agent}.mcp`;
  const block = doc.tableBlock("agents", sub);
  if (!names.length) {
    if (!block) return text;
    const entry = scanEntries(doc.lines, block).find((e) => e.key === "ignore");
    if (entry) doc.lines.splice(entry.start, entry.end - entry.start + 1);
    const left = doc.tableBlock("agents", sub)!;
    if (dropEmpty && !scanEntries(doc.lines, left).length) doc.removeLines(left.header, left.contentEnd);
    return doc.text;
  }
  if (!block) {
    doc.insertTable(FAMILY_RANK["agents"]!, [`[agents.${bareKey(agent)}.mcp]`, `ignore = ${render(names)}`], (b) => !b.array && b.family === "agents");
    return doc.text;
  }
  doc.setKey(block, scanEntries(doc.lines, block), "ignore", render(names));
  return doc.text;
}

const SOURCE_KEYS = ["repo", "ref", "pin", "skills_path", "pick", "modes", "native", "adopt"] as const;

function sourceEntries(def: SourceFields): [string, Value][] {
  const value: Record<(typeof SOURCE_KEYS)[number], Value | undefined> = {
    repo: def.repo, ref: def.ref, pin: def.pin, skills_path: def.skillsPath, pick: def.pick,
    modes: Object.keys(def.modes).length ? def.modes : undefined,
    native: Object.keys(def.native).length ? def.native : undefined,
    adopt: def.adopt ? true : undefined,
  };
  return SOURCE_KEYS.flatMap((k) => (value[k] === undefined ? [] : [[k, value[k]] as [string, Value]]));
}

export function writeSource(text: string, alias: string, def: SourceFields | null): string {
  const doc = new Doc(text);
  const block = doc.tableBlock("sources", alias);
  if (!def) {
    if (block) doc.removeLines(block.header, block.contentEnd);
    return doc.text;
  }
  const want = sourceEntries(def);
  const find = () => doc.blocks().find((b) => !b.array && b.family === "sources" && b.sub === alias)!;
  if (!block) {
    const width = Math.max(...want.map(([k]) => k.length));
    doc.insertTable(
      FAMILY_RANK["sources"]!,
      [`[sources.${bareKey(alias)}]`, ...want.map(([k, v]) => `${k.padEnd(width)} = ${render(v)}`)],
      (b) => !b.array && b.family === "sources",
    );
    return doc.text;
  }
  const keep = new Set(want.map(([k]) => k));
  for (const e of scanEntries(doc.lines, block).reverse()) {
    if (!keep.has(e.key)) doc.lines.splice(e.start, e.end - e.start + 1);
  }
  for (const [k, v] of want) doc.setKey(find(), scanEntries(doc.lines, find()), k, render(v));
  return doc.text;
}

export function dropItem(text: string, item: string): string {
  const doc = new Doc(text);
  for (;;) {
    const hit = readRules(doc.lines, doc.blocks()).find(({ rule }) => rule?.items.includes(item));
    if (!hit?.rule) return doc.text;
    const left = hit.rule.items.filter((i) => i !== item);
    if (left.length === 0) doc.removeLines(hit.block.header, hit.block.contentEnd);
    else doc.setKey(hit.block, scanEntries(doc.lines, hit.block), hit.rule.verb, render(left));
  }
}

export function setExport(text: string, repo: string, skills: Record<string, string>): string {
  const doc = new Doc(text);
  doc.upsertEntry("exports", repo, render(skills));
  return doc.text;
}

const EXTERNAL_FIELDS = ["owner", "agents", "scope", "provides", "control"] as const;

export function writeExternal(text: string, entries: Record<string, Readonly<External>>): string {
  const doc = new Doc(text);
  const blocks = doc.blocks();
  const comment = doc.lines.findIndex((l) => EXTERNAL_COMMENT.test(l));
  const firstExternal = blocks.find((b) => b.family === "external");
  const start = comment >= 0 ? comment : firstExternal ? commentRunStart(doc.lines, firstExternal.header) : -1;
  const header = comment >= 0 ? doc.lines[comment]!.replace(/\r$/, "") : EXTERNAL_HEADER;

  const body: string[] = [header];
  for (const key of Object.keys(entries).sort()) {
    const e = entries[key]!;
    body.push("", `[external.${bareKey(key)}]`);
    for (const f of EXTERNAL_FIELDS) {
      const v = e[f];
      if (v !== undefined) body.push(`${f.padEnd(8)} = ${render(v)}`);
    }
  }

  if (start < 0) {
    const end = doc.lines[doc.lines.length - 1] === "" ? doc.lines.length - 1 : doc.lines.length;
    const lead = end > 0 && doc.lines[end - 1]!.trim() !== "";
    doc.lines.splice(end, doc.lines.length - end, ...doc.mk(...(lead ? [""] : []), ...body), "");
    return doc.text;
  }

  const after = blocks.filter((b) => b.header >= start);
  let runEnd = start + (comment >= 0 ? 1 : 0);
  let inRun = 0;
  while (after[inRun]?.family === "external") runEnd = after[inRun++]!.contentEnd + 1;
  for (const b of after.slice(inRun).filter((x) => x.family === "external").reverse()) doc.removeLines(b.header, b.contentEnd);
  doc.lines.splice(start, runEnd - start, ...doc.mk(...body));
  const idx = start + body.length;
  if (idx < doc.lines.length && doc.lines[idx]!.trim() !== "") doc.splice(idx, 0, "");
  return doc.text;
}
