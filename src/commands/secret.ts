import { parse as parseToml } from "smol-toml";
import { inlineSecret } from "../capture.js";
import { POLICY_FILE } from "../name.js";
import type { Result } from "../output.js";
import { nativeCredential } from "../policy/parse.js";
import { refused } from "./common.js";

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const isTable = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

export function findSecret(text: string, names?: string[]): { name: string; field: string; line: number } | null {
  let raw: unknown;
  try {
    raw = parseToml(text);
  } catch {
    return null;
  }
  const mcp = isTable(raw) && isTable(raw.mcp) ? raw.mcp : {};
  const lines = text.split("\n");
  for (const [name, def] of Object.entries(mcp)) {
    if ((names && !names.includes(name)) || !isTable(def)) continue;
    const args = Array.isArray(def.args) ? def.args.filter((a): a is string => typeof a === "string") : [];
    const url = typeof def.url === "string" ? def.url : undefined;
    let field: string | null = null;
    if (isTable(def.env)) field = `env.${Object.keys(def.env)[0] ?? ""}`;
    else if (Array.isArray(def.env) && def.env.some((v) => typeof v !== "string" || !ENV_NAME.test(v))) field = "env";
    else if (inlineSecret(url, [])) field = "url";
    else if (inlineSecret(undefined, args)) field = "args";
    else if (isTable(def.oauth) && def.oauth.client_secret !== undefined &&
      (typeof def.oauth.client_secret !== "string" || !ENV_NAME.test(def.oauth.client_secret))) field = "oauth.client_secret";
    else if (isTable(def.native) && nativeCredential(def.native)) field = "native";
    if (!field) continue;
    const header = lines.findIndex((l) => new RegExp(`^\\s*\\[\\s*mcp\\.["']?${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}["']?\\s*\\]`).test(l));
    const key = field.split(".")[0]!;
    const rel = header < 0 ? -1 : lines.slice(header + 1).findIndex((l) => new RegExp(`^\\s*${key}\\s*=`).test(l));
    return { name, field, line: header < 0 ? 0 : rel < 0 ? header + 1 : header + rel + 2 };
  }
  return null;
}

export function secretRefusal(hit: { name: string; field: string; line: number }, agents: string[], scope: string): Result {
  return refused("secret_value", {
    effect: agents.map((agent) => ({ item: `mcp:${hit.name}`, agent, scope, layer: "definition", before: "absent", after: "absent", state: "unchanged" as const })),
    unchanged: `${POLICY_FILE}${hit.line ? `:${hit.line}` : ""} contains a secret value in ${hit.field}. The value is hidden`,
    needs: "Replace the value with a local credential reference", next: `Remove the secret from ${POLICY_FILE}, then retry`,
  });
}

