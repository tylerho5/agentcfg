import type { Device } from "../device.js";
import { NAME } from "../name.js";
import { refused } from "../commands/common.js";
import type { Result } from "../output.js";
import { readDevice } from "../sync.js";
import { loadMemoryConfig, type MemoryConfig } from "./config.js";

export interface MemoryReady {
  device: Device;
  repo: string;
  cfg: MemoryConfig;
}

const install = (unchanged: string) =>
  refused("memory_not_installed", { unchanged, needs: `Run ${NAME} memory install`, next: `Run ${NAME} memory install` });

export function memoryReady(): MemoryReady | Result {
  const loaded = readDevice();
  if (!("device" in loaded)) return install(`Memory sync. This device has no usable ${NAME} device file`);
  const { device } = loaded;
  const repo = device.memoryRepo;
  if (!repo) return install("Memory sync. This device has no memory repo");
  try {
    return { device, repo, cfg: loadMemoryConfig(repo) };
  } catch (e) {
    return install(`Memory sync. ${repo}/memory.toml could not be read (${e instanceof Error ? e.message : String(e)})`);
  }
}

export const isReady = (r: MemoryReady | Result): r is MemoryReady => "cfg" in r;
