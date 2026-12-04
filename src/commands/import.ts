import { existsSync } from "node:fs";
import { join } from "node:path";
import { applyImport, importMachine } from "../importer.js";
import { NAME, POLICY_FILE } from "../name.js";
import type { Result } from "../output.js";
import { loadState } from "../state.js";
import { withCommandLock } from "../repo.js";
import { readDevice } from "../sync.js";
import { busy } from "./change.js";
import { needs, note, refused, result, type Invocation } from "./common.js";

export interface Printed {
  result: Result;
  lines?: string[];
  json?: Record<string, unknown>;
}

export async function importCommand(inv: Invocation, force: boolean): Promise<Printed | Result> {
  const loaded = readDevice();
  if (!("device" in loaded)) {
    return result("refused", { needsYou: [needs("device_missing", `Set up this device first with ${NAME} install-device`)], next: [`${NAME} install-device`] });
  }
  const device = loaded.device;
  const file = join(device.repo, POLICY_FILE);
  const exists = existsSync(file);
  const plan = async () => {
    const r = await importMachine(device, { env: inv.deps.env, state: loadState() });
    const lines = ["Plan:", ...r.plan.map((c) => `  ${c.summary}.`), `Policy (${file}):`, ...r.policyText.trimEnd().split("\n").map((l) => `  ${l}`)];
    return { r, lines, json: { plan: r.plan, policy: r.policyText } };
  };

  if (inv.flags.dryRun || !inv.flags.yes) {
    const { r, lines, json } = await plan();
    const res = result("planned", {
      changedText: "Nothing. This is a dry run.", effectNote: `${POLICY_FILE} as below; nothing renders until the first sync.`,
      unchanged: [note("dry_run", `${POLICY_FILE}, ownership state and harness files. Import writes nothing without --yes`)],
      needsYou: [...(exists && !force ? [needs("policy_exists", `${file} already exists; import --yes refuses to replace it without --force`)] : []), ...r.needsYou],
      next: [`Review the plan, then run ${NAME} import --yes`],
    });
    return { result: res, lines, json };
  }
  if (exists && !force) {
    return refused("policy_exists", {
      effectNote: "No policy was written.", unchanged: `${file} already exists`,
      needs: `Keep it, or run ${NAME} import --yes --force to replace it`, next: `Run ${NAME} status`,
    });
  }
  const done = await withCommandLock(async (): Promise<Printed> => {
    const { r: fresh, lines, json } = await plan();
    const more = await applyImport(device, fresh, { getSecret: inv.deps.getSecret, setSecret: inv.deps.setSecret });
    const res = result("applied", {
      changed: [{ operation: "import", item: POLICY_FILE, summary: `Wrote ${file} with ${fresh.plan.length} planned ${fresh.plan.length === 1 ? "step" : "steps"} and recorded ownership of existing entries` }],
      effectNote: "Nothing renders until the first sync.",
      unchanged: [note("not_committed", `${POLICY_FILE} is not committed`)],
      needsYou: [...fresh.needsYou, ...more],
      next: [`Review ${POLICY_FILE}, commit and push it, then run ${NAME} sync`],
    });
    return { result: res, lines, json };
  }, inv.deps.lockWaitMs);
  return done === "busy" ? busy() : done;
}
