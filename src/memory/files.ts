import { join } from "node:path";

// A native rel as one clone path segment (".claude/CLAUDE.md" <-> ".claude%2FCLAUDE.md"), so a clone path splits at its last "/".
export const toCloneName = (rel: string): string => rel.replace(/%/g, "%25").replace(/\//g, "%2F");
export const toNativeRel = (name: string): string => name.replace(/%(2F|25)/gi, (m) => (m.toUpperCase() === "%2F" ? "/" : "%"));
export const nativeOf = (folder: string, name: string): string => join(folder, ...toNativeRel(name).split("/"));
