import { runGit } from "./worktrees.js";

export function normalizeRemote(value: string): string {
  const text = value.trim();
  let host: string;
  let path: string;
  const scp = /^(?:[^@/:]+@)?([^/:]+):(.+)$/.exec(text);
  if (scp && !text.includes("://")) {
    host = scp[1]!;
    path = scp[2]!;
  } else {
    let url: URL;
    try {
      url = new URL(text);
    } catch {
      return text.replace(/\/+$/, "");
    }
    if (!url.hostname) return text.replace(/\/+$/, "");
    host = url.port ? `${url.hostname}:${url.port}` : url.hostname;
    path = decodeURIComponent(url.pathname);
  }
  let repoPath = path.split("/").filter(Boolean).join("/");
  if (repoPath.endsWith(".git")) repoPath = repoPath.slice(0, -4);
  return `${host.toLowerCase()}/${repoPath}`;
}

export async function repoIdentity(dir: string): Promise<string | null> {
  const url = await runGit(dir, ["config", "--get", "remote.origin.url"]);
  return url ? normalizeRemote(url) : null;
}

export function repoMatches(pattern: string, identity: string | null): boolean {
  const p = pattern.trim();
  if (p === "*") return true;
  if (identity === null) return false;
  if (!p.includes("*")) return normalizeRemote(p).toLowerCase() === identity.toLowerCase();
  const re = p
    .split("*")
    .map((s) => s.replace(/[.+?^${}()|[\]\\]/g, "\\$&"))
    .join(".*");
  return new RegExp(`^${re}$`, "i").test(identity);
}
