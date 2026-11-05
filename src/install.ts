import { cpSync, existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { homedir, hostname } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { SYNC_INTERVAL_MIN } from "./hooks/timer.js";
import { activeAgents, builtinAgents, DEFAULT_ACTIVE, loadRegistry, type AgentDef } from "./agents/registry.js";
import { adoptPath } from "./commands/skills.js";
import { configDir, discoverCheckouts, expandHome, listLibrary, loadDevice, type Device } from "./device.js";
import { runCommand } from "./exec.js";
import { editFile } from "./fsedit.js";
import { runGit } from "./git.js";
import { installSessionHook } from "./hooks/claude.js";
import { installCodexHook } from "./hooks/codex.js";
import { installGitHooks, POST_CHECKOUT } from "./hooks/git.js";
import { addStep, emptyStep, installedLaunch, type Launch, type Step } from "./hooks/launch.js";
import { installPiExtension } from "./hooks/pi.js";
import { installServices } from "./hooks/timer.js";
import { normalizeRemote } from "./identity.js";
import { DEVICE_FILE, NAME, POLICY_FILE } from "./name.js";
import type { Effect, Result } from "./output.js";
import { parsePolicy } from "./policy/parse.js";
import { loadState, saveState, type State } from "./state.js";
import { sync, type SyncDeps } from "./sync.js";

export const BUNDLED_SKILL = "managing-agent-config";

export interface InstallDeps extends SyncDeps {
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

export interface InstallRequest {
  repoUrl: string;
  dryRun?: boolean;
}

export const repoDirName = (url: string) => normalizeRemote(url).split(/[\\/]/).filter(Boolean).pop()!.replace(/\.git$/, "");

// Never echo a credential: a URL's userinfo carries a token as often as a password, and git errors quote the URL.
export function redactUrl(url: string): string {
  return url
    .replace(/([a-z][a-z0-9+.-]*:\/\/)[^/\s?#]*@/gi, "$1[redacted]@")
    .replace(/([?&][^=&#\s]*(?:token|secret|password|passwd|key|auth|credential|sig)[^=&#\s]*=)[^&#\s]*/gi, "$1[redacted]");
}

const deviceToml = (device: string, repo: string) =>
  `device       = ${JSON.stringify(device)}\nrepo         = ${JSON.stringify(repo)}\nsearch_roots = ["~/code"]\nlink_kind    = "symlink"\n`;

function refusedResult(reason_code: string, unchanged: string, action: string): Result {
  return {
    status: "refused", changed: [], effect: [], changedText: "Nothing.",
    unchanged: [{ items: [], reason_code, reason: unchanged }], needsYou: [{ reason_code, action }],
    next: [`Fix that, then run ${NAME} install-device again.`],
  };
}

const originMatches = async (repo: string, repoUrl: string): Promise<boolean> => {
  const origin = await runGit(repo, ["remote", "get-url", "origin"]).catch(() => null);
  return origin?.status === 0 && normalizeRemote(origin.stdout).toLowerCase() === normalizeRemote(repoUrl).toLowerCase();
};

async function ensureClone(repoUrl: string, safeUrl: string, repo: string, step: Step): Promise<Result | null> {
  if (!existsSync(repo)) {
    mkdirSync(dirname(repo), { recursive: true });
    const r = await runGit(dirname(repo), ["clone", "-q", repoUrl, repo], { timeoutMs: 300_000 })
      .catch((e: unknown) => ({ status: -1, stdout: "", stderr: (e as Error).message }));
    if (r.status !== 0) {
      const why = redactUrl(r.stderr.trim().split("\n")[0] ?? "");
      return refusedResult("clone_failed", `${safeUrl} was not cloned`, `Could not clone ${safeUrl} to ${repo} (${why}); check the URL and your git access.`);
    }
    step.changed.push({ operation: "clone", item: "library", summary: `Cloned ${safeUrl} to ${repo}` });
    return null;
  }
  if (!(await originMatches(repo, repoUrl))) {
    return refusedResult("repo_mismatch", `${repo} already exists and is not a clone of ${safeUrl}`, `Move ${repo}, or set repo in ${join(configDir(), DEVICE_FILE)} to an existing clone of ${safeUrl}.`);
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

// ---- planning -----------------------------------------------------------------------------------------------

interface PlanContext {
  repo: string;
  repoUrl: string;
  existing: Device | null;
  deviceFile: string;
  device: string;
  env: NodeJS.ProcessEnv | Record<string, string | undefined>;
}

async function planInstall(p: PlanContext): Promise<Result> {
  const effect: Effect[] = [];
  const scope = `device:${p.device}`;
  const add = (item: string, layer: string, before: string, after: string) =>
    effect.push({ item, agent: "all", scope, layer, before, after, state: "planned" });

  if (!existsSync(p.repo)) {
    add("library", "git", "absent", `clone of ${redactUrl(p.repoUrl)}`);
  } else if (!(await originMatches(p.repo, p.repoUrl))) {
    return refusedResult("repo_mismatch", `${p.repo} already exists and is not a clone of ${redactUrl(p.repoUrl)}`, `Move ${p.repo}, or set repo in ${p.deviceFile} to an existing clone of ${redactUrl(p.repoUrl)}.`);
  }
  if (!p.existing) add("device", "config", "absent", p.deviceFile);

  const { registry, agents } = agentsOf(p.repo, p.env);
  const files = new Set<string>();
  for (const id of agents) {
    const file = registry[id]?.hook?.file;
    if (file) files.add(expandHome(file));
  }
  for (const file of files) add(file, "config", "absent", "hook entry");

  const searchRoots = p.existing?.searchRoots ?? [expandHome("~/code")];
  const checkouts = await discoverCheckouts({ device: p.device, repo: p.repo, searchRoots, linkKind: p.existing?.linkKind ?? "symlink" }).catch(() => []);
  if (checkouts.length) add(`git:${POST_CHECKOUT}`, "config", "absent", `${checkouts.length} checkout hook${checkouts.length === 1 ? "" : "s"}`);

  add("service:sync", "config", "absent", `every ${SYNC_INTERVAL_MIN} minutes`);
  add("service:watch", "config", "absent", "at login");
  add(`skill:${BUNDLED_SKILL}`, "source", "absent", "library");
  add("sync", "config", "absent", "first run");

  return {
    status: "planned",
    changed: [],
    effect,
    changedText: "Nothing. This is a dry run.",
    unchanged: [{ items: [], reason_code: "dry_run", reason: `${p.deviceFile}, the harness files and the clone. --dry-run writes nothing` }],
    needsYou: [],
    next: [`Run the same command without --dry-run.`],
  };
}

export async function installDevice(req: InstallRequest, deps: InstallDeps = {}): Promise<Result> {
  const step = emptyStep();
  const env = deps.env ?? process.env;
  const platform = deps.platform ?? process.platform;
  const launch = deps.launch ?? installedLaunch();
  const deviceFile = join(configDir(), DEVICE_FILE);
  const safeUrl = redactUrl(req.repoUrl);

  let existing: Device | null = null;
  if (existsSync(deviceFile)) {
    try {
      existing = loadDevice(deviceFile);
    } catch (e) {
      return refusedResult("device_invalid", `${deviceFile} could not be read`, `Fix ${deviceFile} (${redactUrl((e as Error).message)}), then run ${NAME} install-device again.`);
    }
  }
  const repo = existing?.repo ?? join(homedir(), repoDirName(req.repoUrl));
  const deviceName = existing?.device ?? (deps.hostname ?? hostname()).split(".")[0]!;
  if (req.dryRun) return planInstall({ repo, repoUrl: req.repoUrl, existing, deviceFile, device: deviceName, env });

  const cloned = await ensureClone(req.repoUrl, safeUrl, repo, step);
  if (cloned) return cloned;

  if (!existing) {
    await editFile(deviceFile, () => deviceToml(deviceName, repo));
    step.changed.push({ operation: "device", item: "device", summary: `Wrote ${deviceFile} for device ${deviceName}` });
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
