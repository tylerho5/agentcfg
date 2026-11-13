import { homedir } from "node:os";
import type { Env } from "../agents/registry.js";

export type ProjectStrategy =
  | { strategy: "jsonl-field"; files: string; field: string; line: "first" | "any"; match?: "folder" }
  | { strategy: "file"; path: string }
  | { strategy: "command"; run: string[] };

export interface SlugRule {
  replace: [pattern: string, replacement: string][];
  prefix?: string;
  suffix?: string;
}

export type FolderFor = { template: string; slug: SlugRule } | { strategy: "command"; run: string[] };

export interface FolderStoreSpec {
  kind: "folders";
  id: string;
  root: string;
  folders: string;
  project: ProjectStrategy;
  folderFor: FolderFor;
  index: string;
  exclude: string[];
  adapter?: string;
  enabled: boolean;
}

export type FileStoreId = "user-instructions" | "project-instructions";

// A fixed allowlist of files per placement, taken from the agent registry rather than from TOML.
export interface FileStoreSpec {
  kind: "files";
  id: FileStoreId;
  scope: "user" | "project";
  enabled: boolean;
}

export type StoreSpec = FolderStoreSpec | FileStoreSpec;

type Table = Record<string, unknown>;

const isTable = (v: unknown): v is Table => typeof v === "object" && v !== null && !Array.isArray(v);
const isStrings = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === "string");

export function expandPath(template: string, vars: Record<string, string>, env: Env): string {
  const home = (env.HOME || env.USERPROFILE || homedir()).replace(/[\\/]+$/, "");
  let out = template.replace(/\{env:([^|}]+)(?:\|([^}]*))?\}/g, (_, name: string, fallback?: string) =>
    env[name] || fallback || "");
  out = out.replace(/^~(?=$|[\\/])/, () => home).replace(/\{home\}/g, () => home);
  return out.replace(/\{(\w+)\}/g, (m, k: string) => (k in vars ? vars[k]! : m));
}

function str(t: Table, key: string): string {
  if (typeof t[key] !== "string" || t[key] === "") throw new Error(`${key} must be a non-empty string`);
  return t[key] as string;
}

function strings(t: Table, key: string): string[] {
  if (!isStrings(t[key])) throw new Error(`${key} must be an array of strings`);
  return t[key] as string[];
}

function parseProject(v: unknown): ProjectStrategy {
  if (!isTable(v)) throw new Error("project must be a table");
  if (v.strategy === "jsonl-field") {
    const line = v.line ?? "any";
    if (line !== "first" && line !== "any") throw new Error('project.line must be "first" or "any"');
    if (v.match !== undefined && v.match !== "folder") throw new Error('project.match must be "folder"');
    return {
      strategy: "jsonl-field", files: str(v, "files"), field: str(v, "field"), line,
      ...(v.match === "folder" ? { match: "folder" as const } : {}),
    };
  }
  if (v.strategy === "file") return { strategy: "file", path: str(v, "path") };
  if (v.strategy === "command") return { strategy: "command", run: strings(v, "run") };
  throw new Error("project.strategy must be jsonl-field, file or command");
}

function parseSlug(v: unknown): SlugRule {
  if (!isTable(v) || !Array.isArray(v.replace)) throw new Error("folder_for.slug.replace must be an array");
  const replace = v.replace.map((p): [string, string] => {
    if (!Array.isArray(p) || p.length !== 2 || typeof p[0] !== "string" || typeof p[1] !== "string") {
      throw new Error("folder_for.slug.replace entries must be [pattern, replacement]");
    }
    try {
      new RegExp(p[0]);
    } catch {
      throw new Error(`folder_for.slug.replace has an invalid pattern: ${p[0]}`);
    }
    return [p[0], p[1]];
  });
  for (const k of ["prefix", "suffix"]) if (v[k] !== undefined && typeof v[k] !== "string") throw new Error(`folder_for.slug.${k} must be a string`);
  return { replace, ...(v.prefix !== undefined ? { prefix: v.prefix as string } : {}), ...(v.suffix !== undefined ? { suffix: v.suffix as string } : {}) };
}

function parseFolderFor(v: unknown): FolderFor {
  if (!isTable(v)) throw new Error("folder_for must be a table");
  if (v.strategy === "command") return { strategy: "command", run: strings(v, "run") };
  return { template: str(v, "template"), slug: parseSlug(v.slug) };
}

const MISSING = Symbol("missing");

export function parseStore(id: string, table: unknown, base?: FolderStoreSpec): FolderStoreSpec {
  if (!isTable(table)) throw new Error("store must be a table");
  const field = <T>(key: string, parse: (v: unknown) => T, fallback: T | typeof MISSING): T => {
    if (table[key] !== undefined) return parse(table[key]);
    if (fallback === MISSING) throw new Error(`${key} is required`);
    return fallback;
  };
  const text = (key: string) => (v: unknown) => str({ [key]: v }, key);
  if (table.enabled !== undefined && typeof table.enabled !== "boolean") throw new Error("enabled must be a boolean");
  const adapter = field<string | undefined>("adapter", text("adapter"), base?.adapter);
  const spec: FolderStoreSpec = {
    kind: "folders",
    id,
    root: field("root", text("root"), base?.root ?? MISSING),
    folders: field("folders", text("folders"), base?.folders ?? MISSING),
    project: field("project", parseProject, base?.project ?? MISSING),
    folderFor: field("folder_for", parseFolderFor, base?.folderFor ?? MISSING),
    index: field("index", text("index"), base?.index ?? "MEMORY.md"),
    exclude: field("exclude", (v) => strings({ exclude: v }, "exclude"), base?.exclude ?? []),
    enabled: (table.enabled as boolean | undefined) ?? base?.enabled ?? false,
  };
  if (adapter !== undefined) spec.adapter = adapter;
  return spec;
}

// A built-in file store's files and rules come from the registry, so its table can only switch it on or off.
export function parseFileStore(base: FileStoreSpec, table: unknown): FileStoreSpec {
  if (!isTable(table)) throw new Error("store must be a table");
  const extra = Object.keys(table).filter((k) => k !== "enabled");
  if (extra.length) throw new Error(`${base.id} is built in and takes only enabled, not ${extra.join(", ")}`);
  if (table.enabled !== undefined && typeof table.enabled !== "boolean") throw new Error("enabled must be a boolean");
  return { ...base, enabled: (table.enabled as boolean | undefined) ?? base.enabled };
}
