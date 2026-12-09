import { existsSync, readFileSync, rmdirSync, rmSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { activeAgents, builtinAgents, DEFAULT_ACTIVE, loadRegistry, type AgentDef } from "./agents/registry.js";
import { parkChanges } from "./commands/park.js";
import { busy } from "./commands/change.js";
import { needs, note, result } from "./commands/common.js";
import { secretNames } from "./commands/secret.js";
import { configDir, loadDevice, type Checkout, type Device } from "./device.js";
import { runCommand, type Runner } from "./exec.js";
import { installedGitHooks, removeGitHooks } from "./hooks/git.js";
import { addStep, emptyStep, installedLaunch, type Launch, type Step } from "./hooks/launch.js";
import { removeSessionHooks, sessionHookFiles } from "./hooks/session.js";
import { removeServices, SERVE_PID, serviceFootprints, WATCH_PID } from "./hooks/timer.js";
import { DEVICE_FILE, NAME, POLICY_FILE } from "./name.js";
import type { Change, Effect, NeedsYou, Result, Unchanged } from "./output.js";
import { overlayFiles, parkOverlays, readOverlay } from "./overlay.js";
import { emptyPolicy, type Policy } from "./policy/types.js";
import { applyLinks, inside, planLinks } from "./render/links.js";
import { applyMcp, planMcp } from "./render/mcp.js";
import { applyOverrides, planOverrides, planUserOverrides } from "./render/overrides.js";
import { pluginStates, type PluginStates } from "./render/plugin-state.js";
import { planPlugins } from "./render/plugins.js";
import { withCommandLock } from "./repo.js";
import { secretsFile } from "./secrets.js";
import { parsePolicyAt } from "./sources/catalog.js";
import { sourceCacheDir } from "./sources/cache.js";
import { applyNative, planNative } from "./sources/native.js";
import { loadState, saveState, stateFile, type State } from "./state.js";
import { planningInputs } from "./sync.js";
import type { InstallDeps } from "./install.js";
import { journalFile } from "./journal.js";
import { memoryStateFile } from "./memory/state.js";
import { tokenFile } from "./dashboard/hub.js";

export interface UninstallRequest {
  // Also remove the skill links, MCP entries, plugins and settings the CLI owns in agent configs.
  purge?: boolean;
  dryRun?: boolean;
  yes?: boolean;
}

export interface UninstallPrinted {
  result: Result;
  json: Record<string, unknown>;
}

// What a run reads once: the device, its ownership state and the agents' registry.
interface Ctx {
  purge: boolean;
  platform: NodeJS.Platform;
  uid: number | undefined;
  env: NodeJS.ProcessEnv | Record<string, string | undefined>;
  launch: Launch;
  run: Runner;
  cwd: string;
  device: Device | null;
  state: State;
  policy: Policy | null;
  registry: Record<string, AgentDef>;
  agents: string[];
  notes: Unchanged[];
  // The policy with no item in it: the planners then take out everything the state says enplace owns.
  emptied: Policy;
  scoped: () => Promise<{ device: Device; checkouts: Checkout[] }>;
  plugins: () => PluginStates;
}

// One thing install or sync can leave on a device. detect says what is there now, or null when it is gone;
// remove must tolerate finding it gone, so a rerun after a partial failure finishes the job.
interface Artifact {
  id: string;
  layer: string;
  // Only with --purge: these are what the agents keep using unless the run is asked to take them out.
  purge?: boolean;
  // Config and state: kept when an earlier artifact could not be removed, so a rerun still finds what is left.
  last?: boolean;
  detect: (c: Ctx) => Promise<string | null> | string | null;
  remove: (c: Ctx) => Promise<Step>;
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;
const count = (o: Record<string, unknown>, ...prefixes: string[]) =>
  Object.keys(o).filter((k) => prefixes.some((p) => k.startsWith(p))).length;
const detail = (n: number, word: string) => (n ? plural(n, word) : null);

// A persisted change: the planners' own removal code runs, and the state file keeps what they did.
function persist(c: Ctx, step: Step): Step {
  const blocked = saveState(c.state);
  if (blocked) step.needsYou.push(blocked);
  return step;
}

const asStep = (r: { changed: Change[]; needsYou: NeedsYou[]; unchanged?: Unchanged[] }): Step =>
  ({ changed: r.changed, needsYou: r.needsYou, unchanged: r.unchanged ?? [] });

const fileArtifact = (id: string, layer: string, path: () => string, label: string): Artifact => ({
  id, layer, last: true,
  detect: () => (existsSync(path()) ? path() : null),
  remove: async () => {
    rmSync(path(), { recursive: true, force: true });
    return { ...emptyStep(), changed: [{ operation: "remove", item: id, summary: `Removed ${label} ${path()}` }] };
  },
});

const SERVICES = [
  { name: "sync", when: "every 20 minutes" },
  { name: "watch", when: "at login" },
  { name: "serve", when: "at login" },
] as const;

// The order is the order of removal: triggers first, then what they wrote, then config and state.
const ARTIFACTS: Artifact[] = [
  ...SERVICES.map((s): Artifact => ({
    id: `service:${s.name}`, layer: "trigger",
    detect: (c) => {
      const f = serviceFootprints(c.launch, c).find((x) => x.name === s.name)!;
      return f.files.some((p) => existsSync(p)) || c.state.keys[f.key] !== undefined ? s.when : null;
    },
    remove: (c) => removeServices(c.launch, { run: c.run, state: c.state, platform: c.platform, uid: c.uid, env: c.env }, [s.name]),
  })),
  {
    id: "git-hooks", layer: "trigger",
    detect: async (c) => {
      const files = await installedGitHooks((await c.scoped()).checkouts.map((x) => x.path), c.launch, c.platform);
      return files.length ? plural(files.length, "hook file") : null;
    },
    remove: async (c) => removeGitHooks((await c.scoped()).checkouts.map((x) => x.path), c.launch, c.platform),
  },
  {
    id: "session-hooks", layer: "config",
    detect: (c) => {
      const files = sessionHookFiles(c.registry, c.state);
      return files.length ? `an earlier build's hook in ${files.join(", ")}` : null;
    },
    remove: (c) => removeSessionHooks(c.registry, c.state, true).then((s) => persist(c, s)),
  },
  {
    id: "skill-links", layer: "link", purge: true,
    detect: (c) => detail(Object.keys(c.state.links).length, "owned skill link"),
    remove: async (c) => {
      const { device } = await c.scoped();
      const plan = await planLinks(c.emptied, device, "all", c.state, c.env, c.plugins());
      const res = await applyLinks(plan.actions.filter((a) => a.kind !== "link"), c.state, { prefer: device.linkKind });
      return asStep({ ...res, needsYou: [...plan.needsYou, ...res.needsYou] });
    },
  },
  {
    id: "native-sources", layer: "source", purge: true,
    detect: (c) => detail(count(c.state.keys, "native:", "native-adopted:"), "plugin or package installed from a source"),
    remove: async (c) => {
      const plan = planNative(c.emptied, c.state, c.env);
      const res = await applyNative(plan.actions, c.state, c.run, c.env);
      return persist(c, asStep({ changed: res.changed, needsYou: [...plan.needsYou, ...res.needsYou] }));
    },
  },
  {
    id: "skill-settings", layer: "config", purge: true,
    detect: (c) => detail(count(c.state.keys, "override:"), "skill visibility setting"),
    remove: async (c) => {
      const step = emptyStep();
      const { device, checkouts } = await c.scoped();
      addStep(step, asStep(await applyOverrides(planUserOverrides(c.emptied, c.state, c.env), c.state)));
      for (const co of checkouts) {
        const plan = await planOverrides(c.emptied, device, co, c.state, c.env, c.plugins());
        addStep(step, asStep({ changed: [], needsYou: plan.needsYou, unchanged: plan.unchanged }));
        addStep(step, asStep(await applyOverrides(plan.actions, c.state)));
      }
      return persist(c, step);
    },
  },
  {
    id: "mcp-entries", layer: "config", purge: true,
    detect: (c) => detail(count(c.state.hashes, "mcp:"), "owned MCP entry"),
    remove: async (c) => {
      const step = emptyStep();
      const { device } = await c.scoped();
      const plan = await planMcp(c.emptied, device, "all", c.state, { env: c.env, getSecret: async () => null });
      step.needsYou.push(...plan.needsYou);
      const excludes = plan.actions.filter((a) => a.kind === "exclude");
      for (const a of plan.actions.filter((x) => x.kind !== "exclude")) {
        const mine = a.kind === "connectors" ? [] : excludes.filter((x) => x.kind === "exclude" && x.worktrees.some((w) => a.kind !== "claude" && inside(w, a.file)));
        addStep(step, asStep(await applyMcp([a, ...mine], c.state, { run: c.run })));
      }
      return persist(c, step);
    },
  },
  {
    id: "plugin-settings", layer: "config", purge: true,
    detect: (c) => detail(count(c.state.keys, "pluginwrote:"), "plugin setting"),
    remove: async (c) => {
      const step = emptyStep();
      const { checkouts } = await c.scoped();
      for (const checkout of [null, ...checkouts]) {
        const plan = await planPlugins({ policy: c.emptied, inventory: c.plugins().inventory, registry: c.registry, agents: c.agents, state: c.state, checkout, env: c.env });
        step.needsYou.push(...plan.needsYou);
        if (plan.actions.length) addStep(step, asStep(await applyOverrides(plan.actions, c.state)));
      }
      return persist(c, step);
    },
  },
  {
    id: "tracked-overlays", layer: "overlay",
    detect: (c) => detail(overlayFiles(c.state).filter((f) => !readOverlay(c.state, f)?.parked).length, "overlay"),
    remove: async (c) => {
      const res = await parkOverlays(c.state, () => true, false);
      return persist(c, { ...emptyStep(), changed: parkChanges(res) });
    },
  },
  { ...fileArtifact("source-cache", "cache", sourceCacheDir, "the source cache"), purge: true },
  fileArtifact("watch-pid", "state", () => join(configDir(), WATCH_PID), "the watcher's pid file"),
  fileArtifact("serve-pid", "state", () => join(configDir(), SERVE_PID), "the dashboard server's pid file"),
  fileArtifact("dashboard-token", "state", tokenFile, "the dashboard token"),
  fileArtifact("bundled-staging", "state", () => join(configDir(), "bundled"), "the staging folder"),
  fileArtifact("memory-state", "state", memoryStateFile, "the memory sync state"),
  fileArtifact("journal", "state", journalFile, "the journal"),
  fileArtifact("state", "state", stateFile, "the ownership state"),
  fileArtifact("device", "config", () => join(configDir(), DEVICE_FILE), "the device config"),
];

// A removal that reports one of these did not finish, so config and state stay for the rerun.
const incomplete = (s: Step) => s.needsYou.some((n) => /_failed$/.test(n.reason_code));

function credentialHelp(platform: NodeJS.Platform): string {
  if (platform === "darwin") return `security delete-generic-password -s ${NAME} -a <name>`;
  if (platform === "linux") return `secret-tool clear service ${NAME} account <name>`;
  return `powershell -NoProfile -Command "[void][Windows.Security.Credentials.PasswordVault,Windows.Security.Credentials,ContentType=WindowsRuntime]; $v=New-Object Windows.Security.Credentials.PasswordVault; $v.Remove($v.Retrieve('${NAME}','<name>'))"`;
}

// Credentials are never touched: this names the ones the policy reads and how to delete them.
function credentialNeeds(c: Ctx): NeedsYou[] {
  const names = c.policy ? [...secretNames(c.policy).keys()].sort() : [];
  const file = secretsFile();
  const out: NeedsYou[] = [];
  if (names.length) {
    out.push(needs("credentials_kept", `${NAME} left its stored credentials in place. It reads ${names.join(", ")}. To delete one from the credential store, run ${credentialHelp(c.platform)}`));
  }
  if (existsSync(file)) {
    out.push(needs("credentials_file_kept", `${file} holds credential values ${NAME} stored when the platform credential store was unavailable. It was not touched; delete the file, or the lines you no longer need`));
  }
  return out;
}

async function load(req: UninstallRequest, deps: InstallDeps): Promise<Ctx | Result> {
  const env = deps.env ?? process.env;
  const platform = deps.platform ?? process.platform;
  const notes: Unchanged[] = [];
  let state: State;
  try {
    state = loadState();
  } catch (e) {
    return result("refused", {
      effectNote: "None. Nothing was removed.", unchanged: [note("state_unreadable", `${NAME}'s ownership state could not be read (${(e as Error).message})`)],
      needsYou: [needs("state_unreadable", `Fix or delete ${join(configDir(), "owned.json")}, then run ${NAME} uninstall again`)], next: [`Run ${NAME} uninstall again after fixing it.`],
    });
  }
  let device: Device | null = null;
  const deviceFile = join(configDir(), DEVICE_FILE);
  if (existsSync(deviceFile)) {
    try {
      device = loadDevice(deviceFile);
    } catch (e) {
      notes.push(note("device_invalid", `${deviceFile} could not be read (${(e as Error).message}), so git hooks outside what state records were not searched for`));
    }
  }
  let policy: Policy | null = null;
  if (device) {
    try {
      const parsed = parsePolicyAt(device.repo, readFileSync(join(device.repo, POLICY_FILE), "utf8"));
      if (!parsed.errors.length) policy = parsed.policy;
    } catch {
      // no readable policy: the built-in agents still get cleaned
    }
    if (!policy) notes.push(note("policy_unreadable", `${join(device.repo, POLICY_FILE)} could not be read, so the built-in agents were used and credential names are not listed`));
  }
  const registry = policy ? loadRegistry(policy, env) : builtinAgents(env);
  const agents = policy ? activeAgents(policy).filter((a) => registry[a]) : DEFAULT_ACTIVE;
  const emptied: Policy = { ...(policy ?? emptyPolicy()), skills: {}, mcp: {}, sources: {}, reach: {}, exports: {}, repoCopy: {}, repoOnly: [] };
  const cwd = deps.cwd ?? process.cwd();
  // With no device file there is no repo or search root; the planners still run against what the state records.
  const base: Device = device ?? { device: (deps.hostname ?? hostname()).split(".")[0]!, repo: join(configDir(), "no-repo"), searchRoots: [], linkKind: "symlink" };
  let found: Promise<{ device: Device; checkouts: Checkout[] }> | undefined;
  let plugins: PluginStates | undefined;
  return {
    purge: !!req.purge, platform, uid: deps.uid, env, launch: deps.launch ?? installedLaunch(), run: deps.run ?? runCommand, cwd,
    device, state, policy, registry, agents, notes, emptied,
    scoped: () => (found ??= planningInputs({ opts: { scope: "all", quiet: true }, cwd }, base, state, notes).then((r) => ({ device: r.scoped, checkouts: r.checkouts }))),
    plugins: () => (plugins ??= pluginStates(emptied, base, state, env)),
  };
}

interface Found {
  artifact: Artifact;
  detail: string;
}

async function inspect(c: Ctx): Promise<Found[]> {
  const out: Found[] = [];
  for (const artifact of ARTIFACTS.filter((a) => c.purge || !a.purge)) {
    const found = await Promise.resolve(artifact.detect(c)).catch(() => null);
    if (found !== null) out.push({ artifact, detail: found });
  }
  return out;
}

const KEPT_LINKS = (c: Ctx) =>
  `Rendered skill links and MCP entries stay in your agents so they keep working (${plural(Object.keys(c.state.links).length, "owned link")}, ${plural(count(c.state.hashes, "mcp:"), "owned MCP entry")} recorded). ` +
  `Their ownership records go with the state, so ${NAME} cannot tell them from your own afterwards; run ${NAME} uninstall --purge to take them out in the same run`;

function untouched(c: Ctx): Unchanged {
  const kept = [c.device?.repo && `The skills repo ${c.device.repo}`, c.device?.memoryRepo && `the memory repo ${c.device.memoryRepo}`].filter(Boolean);
  return note("not_touched", kept.length ? `${kept.join(", ")} and stored credentials were not touched` : "Stored credentials were not touched");
}

function plan(c: Ctx, found: Found[], req: UninstallRequest): UninstallPrinted {
  const scope = `device:${c.device?.device ?? "unknown"}`;
  const effect: Effect[] = found.map((f) => ({ item: f.artifact.id, agent: "all", scope, layer: f.artifact.layer, before: f.detail, after: "absent", state: "planned" }));
  const again = `${NAME} uninstall${req.purge ? " --purge" : ""} --yes`;
  const r = result("planned", {
    plannedExit: req.dryRun ? 0 : 2,
    effect,
    changedText: req.dryRun ? "Nothing. This is a dry run." : `Nothing. This is a plan; nothing changes until you pass --yes.`,
    unchanged: [
      ...(c.purge ? [] : [note("links_kept", KEPT_LINKS(c))]),
      untouched(c), ...c.notes,
    ],
    needsYou: credentialNeeds(c),
    next: [req.dryRun ? `Run ${again} to apply it.` : `Run ${again}.`],
  });
  return { result: r, json: { purge: c.purge, artifacts: found.map((f) => ({ id: f.artifact.id, layer: f.artifact.layer, detail: f.detail })) } };
}

export async function uninstallDevice(req: UninstallRequest, deps: InstallDeps = {}): Promise<UninstallPrinted> {
  const c = await load(req, deps);
  if ("status" in c) return { result: c, json: {} };
  const found = await inspect(c);
  if (!found.length) {
    return {
      result: result("no_change", { changedText: "Nothing.", effectNote: "None. Nothing it set up is left on this device.", unchanged: [note("already_gone", `Nothing ${NAME} set up was found on this device`), ...c.notes] }),
      json: { purge: c.purge, artifacts: [] },
    };
  }
  if (req.dryRun || !req.yes) return plan(c, found, req);

  const done = await withCommandLock(async (): Promise<UninstallPrinted> => {
    // The plan and the run can be minutes apart: read the device again under the lock.
    const fresh = await load(req, deps);
    if ("status" in fresh) return { result: fresh, json: {} };
    return apply(fresh);
  }, deps.lockWaitMs);
  // The lock file sat in the config folder; with the credentials file gone or absent, the folder is empty now.
  try {
    rmdirSync(configDir());
  } catch {
    // not empty or already gone
  }
  return done === "busy" ? { result: busy(), json: {} } : done;
}

async function apply(c: Ctx): Promise<UninstallPrinted> {
  const step = emptyStep();
  const removed: string[] = [];
  const kept: string[] = [];
  let stuck = false;
  const effect: Effect[] = [];
  const scope = `device:${c.device?.device ?? "unknown"}`;
  for (const artifact of ARTIFACTS.filter((a) => c.purge || !a.purge)) {
    const before = await Promise.resolve(artifact.detect(c)).catch(() => null);
    if (before === null) continue;
    if (artifact.last && stuck) {
      kept.push(artifact.id);
      continue;
    }
    let s: Step;
    try {
      s = await artifact.remove(c);
    } catch (e) {
      s = { ...emptyStep(), needsYou: [{ reason_code: "uninstall_failed", action: `Could not remove ${artifact.id} (${(e as Error).message}); fix it, then run ${NAME} uninstall again.` }] };
    }
    addStep(step, s);
    if (incomplete(s)) {
      stuck = true;
      effect.push({ item: artifact.id, agent: "all", scope, layer: artifact.layer, before, after: before, state: "unchanged", reason: "could not be removed" });
    } else {
      removed.push(artifact.id);
      effect.push({ item: artifact.id, agent: "all", scope, layer: artifact.layer, before, after: "absent", state: "applied" });
    }
  }

  const unchanged: Unchanged[] = [...step.unchanged];
  if (!c.purge) unchanged.push(note("links_kept", KEPT_LINKS(c)));
  unchanged.push(untouched(c));
  if (kept.length) unchanged.push(note("kept_for_rerun", `${kept.join(", ")} stayed, so a rerun can find what is left`));
  unchanged.push(...c.notes);
  const needsYou = [...step.needsYou, ...credentialNeeds(c)];
  const seen = new Set<string>();
  const unique = needsYou.filter((n) => (seen.has(n.action) ? false : (seen.add(n.action), true)));
  return {
    result: result(removed.length ? "applied" : "no_change", {
      changed: step.changed, effect, unchanged, needsYou: unique,
      next: stuck ? [`Fix the items under Needs you, then run ${NAME} uninstall${c.purge ? " --purge" : ""} --yes again.`] : [`Remove the program itself with npm uninstall -g ${NAME}.`],
    }),
    json: { purge: c.purge, artifacts: effect.map((e) => ({ id: e.item, layer: e.layer, removed: e.state === "applied" })) },
  };
}

