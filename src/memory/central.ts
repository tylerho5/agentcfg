import type { Env } from "../agents/registry.js";
import type { MemoryConfig } from "./config.js";
import { expandPath } from "./spec.js";

export function centralUrl(cfg: MemoryConfig, self: string, env: Env = process.env): string {
  if (cfg.central.kind === "remote") return cfg.central.url;
  const hub = cfg.central.device;
  const bare = cfg.devices[hub]?.bareRepo;
  if (!bare) throw new Error(`memory.toml: devices.${hub}.bare_repo is required when central is device:${hub}`);
  if (self === hub) return expandPath(bare, {}, env);
  const ssh = cfg.devices[hub]?.ssh;
  if (!ssh) throw new Error(`memory.toml: devices.${hub}.ssh is required when central is device:${hub}`);
  return `${ssh}:${bare.replace(/\\/g, "/")}`;
}
