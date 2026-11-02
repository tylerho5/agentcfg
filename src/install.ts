import { cpSync, existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { homedir, hostname } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { activeAgents, builtinAgents, DEFAULT_ACTIVE, loadRegistry, type AgentDef } from "./agents/registry.js";
import { adoptPath } from "./commands/skills.js";
import { configDir, discoverCheckouts, expandHome, listLibrary, loadDevice, type Device } from "./device.js";
import { runCommand } from "./exec.js";
import { editFile } from "./fsedit.js";
import { runGit } from "./git.js";
import { installSessionHook } from "./hooks/claude.js";
import { installCodexHook } from "./hooks/codex.js";
import { installGitHooks } from "./hooks/git.js";
import { addStep, emptyStep, installedLaunch, type Launch, type Step } from "./hooks/launch.js";
import { installPiExtension } from "./hooks/pi.js";
import { installServices } from "./hooks/timer.js";
import { normalizeRemote } from "./identity.js";
import { DEVICE_FILE, NAME, POLICY_FILE } from "./name.js";
import type { Result } from "./output.js";
import { parsePolicy } from "./policy/parse.js";
import { loadState, saveState, type State } from "./state.js";
import { sync, type SyncDeps } from "./sync.js";

export const BUNDLED_SKILL = "managing-agent-config";

export interface InstallDeps extends SyncDeps {
  launch?: Launch;
  platform?: NodeJS.Platform;
  hostname?: string;
  uid?: number;
  bundledSkill?: string;
}

type HookInstaller = (def: AgentDef, file: string, l: Launch, state: State, platform: NodeJS.Platform) => Promise<Step>;

const HOOKS: Record<string, HookInstaller> = {
  "claude-session-start": (def, file, l, state, platform) => installSessionHook(def.id, file, l, state, platform),
  "codex-hook": (_def, file, l, state, platform) => installCodexHook(file, l, state, platform),
  "pi-extension": (_def, file, l) => installPiExtension(file, l),
};

export const repoDirName = (url: string) => normalizeRemote(url).split(/[\\/]/).filter(Boolean).pop()!.replace(/\.git$/, "");

const deviceToml = (device: string, repo: string) =>
  `device       = ${JSON.stringify(device)}\nrepo         = ${JSON.stringify(repo)}\nsearch_roots = ["~/code"]\nlink_kind    = "symlink"\n`;

function refusedResult(reason_code: string, unchanged: string, action: string): Result {
  return {
    status: "refused", changed: [], effect: [], changedText: "Nothing.",
    unchanged: [{ items: [], reason_code, reason: unchanged }], needsYou: [{ reason_code, action }],
    next: [`Fix that, then run ${NAME} install-device again.`],
  };
}

async function ensureClone(repoUrl: string, repo: string, step: Step): Promise<Result | null> {
  if (!existsSync(repo)) {
    mkdirSync(dirname(repo), { recursive: true });
    const r = await runGit(dirname(repo), ["clone", "-q", repoUrl, repo], { timeoutMs: 300_000 })
      .catch((e: unknown) => ({ status: -1, stdout: "", stderr: (e as Error).message }));
    if (r.status !== 0) {
      return refusedResult("clone_failed", `${repoUrl} was not cloned`, `Could not clone ${repoUrl} to ${repo} (${r.stderr.trim().split("\n")[0]}); check the URL and your git access.`);
    }
    step.changed.push({ operation: "clone", item: "library", summary: `Cloned ${repoUrl} to ${repo}` });
    return null;
  }
  const origin = await runGit(repo, ["remote", "get-url", "origin"]).catch(() => null);
  if (origin?.status !== 0 || normalizeRemote(origin.stdout).toLowerCase() !== normalizeRemote(repoUrl).toLowerCase()) {
    return refusedResult("repo_mismatch", `${repo} already exists and is not a clone of ${repoUrl}`, `Move ${repo}, or set repo in ${join(configDir(), DEVICE_FILE)} to an existing clone of ${repoUrl}.`);
  }
  return null;
}

function agentsOf(repo: string, env: NodeJS.ProcessEnv | Record<string, string | undefined>) {
  try {
    const parsed = parsePolicy(readFileSync(join(repo, POLICY_FILE), "utf8"), [...listLibrary(repo).keys()]);
    if (!parsed.errors.length) {
      const registry = loadRegistry(parsed.policy, env);
      return { registry, agents: activeAgents(parsed.policy).filter((a) => registry[a]) };
    }
  } catch {
    // no readable policy yet: the built-in agents still get their hooks
  }
  return { registry: builtinAgents(env), agents: DEFAULT_ACTIVE };
}

async function placeBundledSkill(repo: string, deps: InstallDeps, step: Step) {
  if (listLibrary(repo).has(BUNDLED_SKILL)) return;
  const source = deps.bundledSkill ?? fileURLToPath(new URL(`../skills/${BUNDLED_SKILL}`, import.meta.url));
  const stageRoot = join(configDir(), "bundled");
  const staged = join(stageRoot, BUNDLED_SKILL);
  rmSync(stageRoot, { recursive: true, force: true });
  cpSync(source, staged, { recursive: true });
  try {
    const r = await adoptPath({ argv: ["adopt", staged], flags: { json: false, dryRun: false, yes: true }, deps }, staged);
    if (r.status === "refused") {
      step.needsYou.push(...(r.needsYou.length ? r.needsYou : [{ reason_code: "bundled_skill_failed", action: `Could not add skill:${BUNDLED_SKILL} to the library (${r.unchanged[0]?.reason ?? r.status}); run ${NAME} install-device again after fixing it.` }]));
      return;
    }
    step.changed.push(...r.changed.filter((c) => !c.summary.includes(stageRoot)));
    step.needsYou.push(...r.needsYou);
  } finally {
    rmSync(stageRoot, { recursive: true, force: true });
  }
}

export async function installDevice({ repoUrl }: { repoUrl: string }, deps: InstallDeps = {}): Promise<Result> {
  const step = emptyStep();
  const env = deps.env ?? process.env;
  const platform = deps.platform ?? process.platform;
  const launch = deps.launch ?? installedLaunch();
  const deviceFile = join(configDir(), DEVICE_FILE);

  let existing: Device | null = null;
  if (existsSync(deviceFile)) {
    try {
      existing = loadDevice(deviceFile);
    } catch (e) {
      return refusedResult("device_invalid", `${deviceFile} could not be read`, `Fix ${deviceFile} (${(e as Error).message}), then run ${NAME} install-device again.`);
    }
  }
  const repo = existing?.repo ?? join(homedir(), repoDirName(repoUrl));
  const cloned = await ensureClone(repoUrl, repo, step);
  if (cloned) return cloned;

  if (!existing) {
    const name = (deps.hostname ?? hostname()).split(".")[0]!;
    await editFile(deviceFile, () => deviceToml(name, repo));
    step.changed.push({ operation: "device", item: "device", summary: `Wrote ${deviceFile} for device ${name}` });
  }
  const device = loadDevice(deviceFile);

  const state = loadState();
  const { registry, agents } = agentsOf(repo, env);
  const done = new Set<string>();
  for (const id of agents) {
    const def = registry[id]!;
    const install = def.hook && HOOKS[def.hook.kind];
    if (!install || !def.hook?.file) continue;
    const file = expandHome(def.hook.file);
    if (done.has(file)) continue;
    done.add(file);
    addStep(step, await install(def, file, launch, state, platform));
  }
  const checkouts = await discoverCheckouts(device).catch(() => []);
  addStep(step, await installGitHooks(checkouts.map((c) => c.path), launch, platform));
  addStep(step, await installServices(launch, { run: deps.run ?? runCommand, state, platform, uid: deps.uid, env }));
  saveState(state);

  await placeBundledSkill(repo, deps, step);

  const first = await sync({ scope: "all", quiet: false }, deps);
  step.changed.push(...first.changed);
  step.needsYou.push(...first.needsYou);
  return {
    status: step.changed.length ? "applied" : "no_change",
    changed: step.changed,
    effect: first.effect,
    unchanged: [...step.unchanged, ...first.unchanged],
    needsYou: step.needsYou,
    next: step.needsYou.length ? [`Fix the items under Needs you, then run ${NAME} sync.`] : [],
    ...(first.commit ? { commit: first.commit } : {}),
    ...(first.pushed !== undefined ? { pushed: first.pushed } : {}),
  };
}
