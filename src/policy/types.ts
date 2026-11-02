export const BUILTIN_AGENT_IDS = ["claude", "pi", "codex", "generic"] as const;

export type ItemKind = "skill" | "mcp" | "bundle";
export type Verb = "give" | "only" | "deny" | "use_plugin";
export const VERBS: readonly Verb[] = ["give", "only", "deny", "use_plugin"];

export interface Target {
  repos?: "*" | string | string[];
  agents?: string[];
}

export interface Rule {
  id?: string;
  verb: Verb;
  items: string[];
  to: string | Target;
}

export interface McpDef {
  command?: string;
  args?: string[];
  url?: string;
  env?: string[];
  skills?: string[];
  sensitive?: boolean;
}

export interface SkillSettings {
  invocation?: string;
  lifecycle?: string;
  since?: string;
}

export interface AgentDef {
  extends?: string;
  connectors?: string;
  mcp?: { file?: string; format?: string };
  extra: Record<string, unknown>;
}

export interface External {
  owner?: string;
  agents: string[];
  scope?: string;
  provides: string[];
  control?: string;
}

export interface Policy {
  skills: Record<string, SkillSettings>;
  mcp: Record<string, McpDef>;
  bundles: Record<string, string[]>;
  agents: Record<string, AgentDef>;
  targets: Record<string, Target>;
  rules: Rule[];
  exports: Record<string, Record<string, string>>;
  external: Record<string, Readonly<External>>;
}

export class PolicyError extends Error {
  constructor(message: string, readonly location: string) {
    super(message);
    this.name = "PolicyError";
  }
}

export const emptyPolicy = (): Policy => ({
  skills: {}, mcp: {}, bundles: {}, agents: {}, targets: {}, rules: [], exports: {}, external: {},
});

export function parseItemId(id: string): { kind: ItemKind; name: string } | undefined {
  const m = /^(skill|mcp|bundle):(.+)$/.exec(id);
  return m ? { kind: m[1] as ItemKind, name: m[2]! } : undefined;
}
