import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { NAME } from "../src/name.js";
import { exitCode, renderJson, renderText, type Effect, type Result, type Status } from "../src/output.js";

const fixtures: Record<string, string> = JSON.parse(
  readFileSync(new URL("./fixtures/cli-messages.json", import.meta.url), "utf8"),
);

const REPO = "repo:github.com/friend/side-project";
const fx = (
  item: string, agent: string, scope: string, layer: string, before: string, after: string,
  state: Effect["state"] = "applied", reason?: string,
): Effect => ({ item, agent, scope, layer, before, after, state, ...(reason ? { reason } : {}) });
const make = (status: Status, p: Partial<Result> = {}): Result => ({
  status, changed: [], effect: [], unchanged: [], needsYou: [], next: [], ...p,
});
const give = (summary: string) => ({ operation: "give", item: "x", summary });
const unchanged = (text: string, reason_code = "note") => ({ items: [], reason_code, reason: text, text });
const needs = (action: string, reason_code = "action_required") => ({ reason_code, action });
const unknown = (kind: string, input: string, id: string, label: string) =>
  make("refused", {
    effectNote: `The request has an unknown ${kind}. No target was resolved.`,
    unchanged: [unchanged(`agentcfg.toml and harness files. Unknown ${kind}: ${input}. Closest match: ${label}.`, `unknown_${kind}`)],
    needsYou: [needs(`Confirm the intended ${kind}.`, `unknown_${kind}`)],
    next: [`Use ${id} and retry.`],
  });
const sens = (item: string) => make("refused", {
  effect: [fx(item, "all", "everywhere", "policy", "unselected", "unselected")],
  unchanged: [unchanged(`${item} is sensitive. ${NAME} will not give it to everywhere.`)],
  needsYou: [needs("Choose named repos and agents.")],
  next: ["Replace everywhere with those targets, then retry."],
});
const readOnly = (what: string, p: Partial<Result>) =>
  make("no_change", { changedText: `Nothing. ${what} is read-only.`, ...p });

const cases: Record<string, Result> = {
  Applied: make("applied", {
    changed: [give("Gave skill:datadog-search to Pi in side-project")],
    effect: [fx("skill:datadog-search", "pi", REPO, "config", "absent", "enabled")],
    unchanged: [unchanged("Claude and Codex. Neither is a target of this rule.", "not_targeted")],
  }),
  "Applied, restart needed": make("applied", {
    changed: [give("Disabled mcp:datadog for Codex in side-project")],
    effect: [fx("mcp:datadog", "codex", REPO, "config", "enabled", "disabled")],
    unchanged: [unchanged("The running Codex session still has its previous config.")],
    needsYou: [needs("Restart Codex in side-project.", "restart_required")],
    next: ["Restart Codex, then check its MCP list."],
  }),
  "No change needed": make("no_change", {
    effect: [fx("skill:grill-with-docs", "pi", REPO, "config", "personal", "personal", "unchanged")],
    unchanged: [unchanged("The personal copy already wins. The repo copy stays untouched.", "already_matches")],
  }),
  "Plan, waiting for --yes": make("planned", {
    changedText: "Nothing. This is a plan.",
    effect: [
      fx("skill:grill-with-docs", "pi", REPO, "config", "repo", "personal", "planned"),
      fx("skill:grill-with-docs", "codex", REPO, "config", "personal + repo", "personal", "planned"),
    ],
    unchanged: [unchanged("agentcfg.toml and harness files. This change needs --yes.")],
    needsYou: [needs("Review these 2 effects.", "confirmation_required")],
    next: ["agentcfg sync --yes"],
  }),
  "Refused by a rule": make("refused", {
    effect: [fx("mcp:datadog", "claude", REPO, "policy", "denied", "denied")],
    unchanged: [unchanged("agentcfg.toml:42 denies mcp:datadog for this target.", "rule_denied")],
    needsYou: [needs("Change that deny rule if you want to allow it.")],
    next: ["Update agentcfg.toml:42, then retry."],
  }),
  "Refused by an external entry": make("refused", {
    effect: [fx("skill:org-skills:executing-plans", "claude", REPO, "external", "org-enabled", "org-enabled")],
    unchanged: [unchanged("agentcfg.toml [external] records this org plugin. agentcfg cannot change it.", "external_read_only")],
    needsYou: [needs("Ask the org administrator to change the plugin policy.")],
    next: ["Change the org policy, then run agentcfg sync."],
  }),
  "Refused, sensitive server to everywhere": sens("mcp:datadog"),
  "Refused, secret value": make("refused", {
    effect: [fx("mcp:datadog", "pi", REPO, "definition", "absent", "absent")],
    unchanged: [unchanged("agentcfg.toml:18 contains a secret value in env.DATADOG_TOKEN. The value is hidden.", "secret_value")],
    needsYou: [needs("Replace the value with a local credential reference.")],
    next: ["Remove the secret from agentcfg.toml, then retry."],
  }),
  "Conflict, harness server differs": make("conflict", {
    effect: [fx("mcp:datadog", "codex", REPO, "config", "command=python", "command=python")],
    unchanged: [unchanged(`agentcfg.toml defines command=node. The Codex config defines command=python. ${NAME} kept both files.`, "definition_conflict")],
    needsYou: [needs("Choose which definition to keep for mcp:datadog.")],
    next: ["Resolve the command difference, then run agentcfg sync."],
  }),
  "Skill adopted from a harness folder": make("applied", {
    changed: [{ operation: "adopt", item: "skill:mcp-builder", summary: "Adopted skill:mcp-builder from Pi into the library" }],
    effect: [fx("skill:mcp-builder", "pi", "user", "source", "harness folder", "library link")],
    unchanged: [unchanged("The skill content and Pi selection. Adoption keeps both.")],
    next: ["Edit the library copy to update this skill."],
  }),
  "Harness addition captured": make("applied", {
    changed: [give("Captured Pi’s addition of mcp:datadog as a give rule in agentcfg.toml")],
    effect: [fx("mcp:datadog", "pi", REPO, "policy", "unselected", "given")],
    unchanged: [unchanged("The existing Pi server config. It already matches the new rule.")],
  }),
  "Harness removal kept on this device": make("applied", {
    effect: [fx("mcp:datadog", "pi", REPO, "config", "enabled", "removed here")],
    unchanged: [unchanged("agentcfg.toml and other devices.")],
    needsYou: [needs("Pi removed mcp:datadog on this device, so agentcfg leaves it off for Pi here. Run agentcfg restore mcp:datadog --agent pi to bring it back.", "removed_locally")],
  }),
  "Retired, tracked copies remain": make("applied", {
    changed: [{ operation: "retire", item: "skill:writing-skills", summary: "Retired skill:writing-skills and removed its managed user links" }],
    effect: ["claude", "pi", "codex"].map((a) => fx("skill:writing-skills", a, "user", "config", "enabled", "absent")),
    unchanged: [unchanged(`side-project’s tracked copy. ${NAME} does not edit team-committed skills.`)],
    needsYou: [needs("Remove the tracked copy through repo review.", "tracked_copy_remains")],
    next: ["Open the removal change in side-project."],
  }),
  "Retired, complete": make("applied", {
    changed: [{ operation: "retire", item: "skill:legacy-datadog", summary: "Retired skill:legacy-datadog and removed its managed link" }],
    effect: [fx("skill:legacy-datadog", "pi", REPO, "config", "enabled", "absent")],
    unchanged: [unchanged("mcp:datadog. This change retires only the skill.")],
  }),
  "Sync summary": make("applied", {
    changed: [{ operation: "sync", item: "library", summary: "Pulled 2 commits. Adopted 1 skill. Captured 1 change. Rendered 2 files. Pushed 1 commit." }],
    effect: [
      fx("skill:mcp-builder", "pi", "user", "source", "harness folder", "library link"),
      fx("mcp:datadog", "pi", REPO, "policy", "unselected", "given"),
    ],
    unchanged: [unchanged("winbox is 3 commits behind the pushed revision, based on its last sync receipt.", "device_behind")],
    needsYou: [needs("Sync winbox.", "device_behind")],
    next: ["Run agentcfg sync on winbox."],
  }),
  "Sync, all devices current": make("no_change", {
    changedText: "Pulled 0 commits. Adopted 0 skills. Captured 0 changes. Rendered 0 files. Pushed 0 commits.",
    effect: [fx("skill:grill-with-docs", "pi", REPO, "config", "personal", "personal", "unchanged")],
    unchanged: [unchanged("macbook and winbox report the current revision. All checked configs match agentcfg.toml.")],
  }),
  "Status, healthy": readOnly("Status", {
    effect: [fx("skill:grill-with-docs", "pi", REPO, "config", "personal", "personal", "unchanged")],
    unchanged: [unchanged("Checked 1 skill and 0 MCP servers. Config matches agentcfg.toml. Live state was not checked.")],
  }),
  "Status, needs attention": readOnly("Status", {
    effect: [fx("mcp:datadog", "pi", REPO, "config", "enabled", "enabled", "unchanged")],
    unchanged: [unchanged("agentcfg.toml requires disabled. Pi’s config still enables the server.", "config_drift")],
    needsYou: [needs("Render the current policy.", "config_drift")],
    next: ["agentcfg sync"],
  }),
  Explain: readOnly("Explain", {
    effect: [fx("mcp:datadog", "claude", REPO, "policy", "denied", "denied", "unchanged")],
    unchanged: [unchanged("agentcfg.toml:42 denies this target. That deny takes precedence over the give at agentcfg.toml:17.")],
  }),
  "Matrix headers": readOnly("Matrix", {
    effectView: "table",
    effect: [fx("skill:grill-with-docs", "pi", REPO, "config", "personal", "personal", "unchanged", "Personal copy wins.")],
    unchanged: [unchanged("This row matches agentcfg.toml.")],
  }),
  "Log query result": readOnly("Log", {
    effectNote: "None. This command reads history.",
    unchanged: [unchanged("Current state. The log records earlier changes.")],
  }),
  "Error, dirty clone": make("refused", {
    effect: [fx("library", "all", "device:macbook", "git", "dirty", "dirty")],
    unchanged: [unchanged(`The clone has 2 modified files and 1 untracked file. ${NAME} did not pull, render, or push.`, "dirty_clone")],
    needsYou: [needs("Commit or move your local changes.")],
    next: ["Resolve the local changes, then run agentcfg sync."],
  }),
  "Error, diverged clone": make("refused", {
    effect: [fx("library", "all", "device:macbook", "git", "ahead 1, behind 2", "ahead 1, behind 2")],
    unchanged: [unchanged(`The local and remote branches have different commits. ${NAME} did not merge, render, or push.`, "diverged_clone")],
    needsYou: [needs("Reconcile the branches.")],
    next: ["Resolve the Git history, then run agentcfg sync."],
  }),
  "Error, push rejected after local work": make("applied", {
    changed: [{ operation: "sync", item: "library", summary: "Captured 1 change. Rendered 1 file. Created local commit a1b2c3d. Push failed." }],
    effect: [fx("mcp:datadog", "pi", REPO, "config", "enabled", "disabled")],
    unchanged: [unchanged("The remote did not accept a1b2c3d. The local commit and rendered config remain.", "push_rejected")],
    needsYou: [needs("Fetch the remote and reconcile the branch.", "push_rejected")],
    next: ["Resolve the rejected push, then run agentcfg sync."],
  }),
  "Refused, retired skill": make("refused", { unchanged: [unchanged("agentcfg.toml [skills] retires skill:old. agentcfg wrote nothing.", "item_retired")], needsYou: [needs("Give the skill a lifecycle that is not retired.", "item_retired")] }),
  "Refused, no plugin copy": make("refused", { unchanged: [unchanged("No [external] plugin entry provides skill:pr.", "plugin_missing")], needsYou: [needs("Install the plugin that provides it, or give the skill instead.", "plugin_missing")] }),
  "Needs you, cannot enforce": make("refused", { unchanged: [unchanged("The requested selection cannot be enforced; nothing was written.", "cannot_enforce")], needsYou: [needs("The project config is tracked; agentcfg cannot hide mcp:ctx there.", "cannot_enforce")] }),
  "Needs you, Pi untrusted": make("no_change", { unchanged: [unchanged("Pi does not load project resources from /repo.", "pi_untrusted")], needsYou: [needs("Open Pi in /repo and trust that folder.", "pi_untrusted")] }),
  "Needs you, bundled skill outdated": make("no_change", { unchanged: [unchanged("The bundled library skill has local edits.", "bundled_skill_outdated")], needsYou: [needs("Update managing-agent-config by hand or delete it, then run agentcfg install-device again.", "bundled_skill_outdated")] }),
  "Needs you, bundled refresh failed": make("no_change", { unchanged: [unchanged("The bundled skill could not be refreshed.", "bundled_skill_refresh_failed")], needsYou: [needs("Update managing-agent-config by hand, then run agentcfg install-device again.", "bundled_skill_refresh_failed")] }),
  "Needs you, nested git clone": make("no_change", { unchanged: [unchanged("The skill folder is its own git clone and was left in place.", "intake_nested_repo")], needsYou: [needs("Remove /skills/pr/.git yourself if you want to adopt /skills/pr.", "intake_nested_repo")] }),
  "Needs you, skill missing": make("no_change", { unchanged: [unchanged("agentcfg.toml names skill:pr, which the library does not have. Write stages were skipped.", "skill_missing")], needsYou: [needs("Pull or restore the missing skill, then sync again.", "skill_missing")] }),
  "Refused, credential in arguments": make("no_change", { unchanged: [unchanged("The MCP definition contains a credential in its arguments. The value is hidden.", "capture_secret_inline")], needsYou: [needs("Move the credential into an environment variable and reference its name in env.", "capture_secret_inline")] }),
  "Status, blocked bundle grant": make("no_change", { unchanged: [unchanged("agentcfg.toml:8 gives skill:pr through bundle:core, but an only rule holds it off for Pi in this repo.", "blocked_grant")] }),
  "Status, checkout gone": make("no_change", { unchanged: [unchanged("The checkout /repo is gone; agentcfg forgot its local ownership.", "checkout_gone")] }),
  "Plan, skill adoption": make("planned", { unchanged: [unchanged("agentcfg would adopt skill:pr into the library and give it to everywhere.", "planned_adoption")] }),
  "Export patch ready": make("no_change", { unchanged: [unchanged("The patch below brings skill:pr in side-project up to the library master.", "export_patch")] }),
  "Refused, no export": make("refused", { unchanged: [unchanged("agentcfg.toml [exports] has no copy of skill:pr.", "export_missing")], needsYou: [needs("Choose a skill that has an exported copy.", "export_missing")] }),
  "Refused, export repo missing": make("refused", { unchanged: [unchanged("No checkout under the search roots has identity github.com/friend/side-project.", "export_repo_missing")], needsYou: [needs("Clone that repo under a search root.", "export_repo_missing")] }),
  "Needs you, tracked store": make("no_change", { unchanged: [unchanged("Device data was not written.", "tracked_config")], needsYou: [needs("owned.json is tracked by git; agentcfg did not write device data there. Untrack it, then sync again.", "tracked_config")] }),
  "Error, unknown item": unknown("item", "skill:grlil-with-docs", "skill:grill-with-docs", "skill:grill-with-docs"),
  "Error, unknown agent": unknown("agent", "cluade", "Claude", "Claude"),
  "Error, unknown repo": unknown("repo", "github.com/friend/flight-dekc", "github.com/friend/side-project", "github.com/friend/side-project"),
};

const expected = (title: string) => (fixtures[title] ?? "").replaceAll("{NAME}", NAME) + "\n";

describe("renderText", () => {
  it("has a case for every filled example in the catalog", () => {
    expect(Object.keys(cases).sort()).toEqual(Object.keys(fixtures).sort());
    expect(Object.keys(fixtures)).toHaveLength(43);
  });

  it.each(Object.keys(cases))("matches the catalog example: %s", (title) => {
    expect(renderText(cases[title]!)).toBe(expected(title));
  });

  it("renders five labeled lines in order", () => {
    const lines = renderText(make("no_change")).trimEnd().split("\n");
    expect(lines.map((l) => l.split(":")[0])).toEqual(["Changed", "Effect", "Unchanged", "Needs you", "Next"]);
  });

  it("prints Nothing. for empty changed, needs-you and next", () => {
    const text = renderText(make("no_change"));
    expect(text).toContain("Changed: Nothing.\n");
    expect(text).toContain("Needs you: Nothing.\n");
    expect(text).toContain("Next: Nothing.\n");
    expect(text).toContain("Unchanged: Nothing else was in scope.\n");
  });
});

describe("exitCode", () => {
  it.each<[string, Result, 0 | 1 | 2 | 3]>([
    ["applied", make("applied"), 0],
    ["applied with needsYou", make("applied", { needsYou: [needs("x")] }), 1],
    ["no_change", make("no_change"), 0],
    ["no_change with needsYou", make("no_change", { needsYou: [needs("x")] }), 1],
    ["planned", make("planned"), 2],
    ["refused", make("refused", { needsYou: [needs("x")] }), 2],
    ["conflict", make("conflict", { needsYou: [needs("x")] }), 3],
  ])("%s", (_name, r, code) => {
    expect(exitCode(r)).toBe(code);
  });
});

describe("renderJson", () => {
  it("emits the spec keys and snake_case entry fields", () => {
    const r = cases["Applied, restart needed"]!;
    const json = JSON.parse(renderJson({ ...r, commit: "a1b2c3d", pushed: false }));
    expect(Object.keys(json)).toEqual(["status", "changed", "effect", "unchanged", "needs_you", "next", "commit", "pushed"]);
    expect(json.status).toBe("applied");
    expect(json.needs_you[0]).toEqual({ reason_code: "restart_required", action: "Restart Codex in side-project." });
    expect(json.effect[0]).toEqual({
      item: "mcp:datadog", agent: "codex", scope: REPO, layer: "config", before: "enabled", after: "disabled", state: "applied",
    });
    expect(json.unchanged[0]).toEqual({ items: [], reason_code: "note", reason: "The running Codex session still has its previous config." });
    expect(json.next).toEqual(["Restart Codex, then check its MCP list."]);
    expect(json.commit).toBe("a1b2c3d");
    expect(json.pushed).toBe(false);
  });

  it("uses null for an absent commit and pushed", () => {
    const json = JSON.parse(renderJson(make("no_change")));
    expect(json.commit).toBeNull();
    expect(json.pushed).toBeNull();
  });
});
