export const BUILTIN_AGENT_IDS = ["claude", "pi", "codex", "antigravity", "generic"] as const;

export type ItemKind = "skill" | "mcp" | "bundle" | "source" | "plugin";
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

// client_secret names a credential in the device store, like an env name; it never holds the value.
export interface OAuthDef {
  client_id?: string;
  callback_port?: number;
  scopes?: string[];
  client_secret?: string;
}

export interface McpDef {
  command?: string;
  args?: string[];
  url?: string;
  env?: string[];
  oauth?: OAuthDef;
  // native keys with no common model, by agent id, merged into that agent's entry only
  native?: Record<string, Record<string, unknown>>;
  skills?: string[];
  sensitive?: boolean;
}

// Native keys the common model owns in some agent's spelling, so a native table may not set them.
export const MCP_COMMON_KEYS = ["command", "args", "url", "env", "oauth", "type", "auth", "scopes"];

export interface SkillSettings {
  invocation?: string;
  lifecycle?: string;
  since?: string;
}

export interface AgentDef {
  extends?: string;
  connectors?: string;
  // ignore: native server names that capture skips, such as servers the agent manages itself
  mcp?: { file?: string; format?: string; ignore?: string[] };
  extra: Record<string, unknown>;
}

export interface External {
  owner?: string;
  agents: string[];
  scope?: string;
  provides: string[];
  control?: string;
}

export type SourceMode = "flat" | "native";
export const NATIVE_AGENTS = ["claude", "codex", "pi"] as const;

export interface SourceDef {
  repo: string;
  ref: string;
  // true moves pin to the head of ref on every sync that fetches the source
  follow: boolean;
  pin: string;
  skillsPath: string;
  pick?: string[];
  modes: Record<string, SourceMode>;
  native: Record<string, string>;
  adopt: boolean;
  skills: string[] | null;
}

export type SourceFields = Omit<SourceDef, "skills">;

export interface Policy {
  skills: Record<string, SkillSettings>;
  mcp: Record<string, McpDef>;
  bundles: Record<string, string[]>;
  sources: Record<string, SourceDef>;
  agents: Record<string, AgentDef>;
  targets: Record<string, Target>;
  rules: Rule[];
  exports: Record<string, Record<string, string>>;
}

export class PolicyError extends Error {
  constructor(message: string, readonly location: string) {
    super(message);
    this.name = "PolicyError";
  }
}

export const emptyPolicy = (): Policy => ({
  skills: {}, mcp: {}, bundles: {}, sources: {}, agents: {}, targets: {}, rules: [], exports: {},
});

export function parseItemId(id: string): { kind: ItemKind; name: string } | undefined {
  const m = /^(skill|mcp|bundle|source|plugin):(.+)$/.exec(id);
  return m ? { kind: m[1] as ItemKind, name: m[2]! } : undefined;
}
