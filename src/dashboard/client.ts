// Runs in the browser. tsc compiles it to dist/dashboard/client.js, which the server sends as /client.js.
import type { Cell, CommandJson, DeviceView, Grid, LogEvent, MemoryView, Outcome, Overview, Project, Row, SourceDiffOutcome, SourceView, Trends } from "./api.js";

// Reach answers what each agent gets and changes it; Sources keeps upstream skills current; Health shows whether the
// hub's config and memory sync are working and whether the other devices have caught up.
type Tab = "health" | "reach" | "sources";
type Child = Node | string | null | undefined | false;

interface Opened extends Project {
  opened: true;
}

// The outcome of the last action, shown above the view until dismissed or replaced.
interface Notice {
  title: string;
  tone: "ok" | "attn" | "error";
  outcome?: Outcome;
  message?: string;
}

const TABS: [Tab, string][] = [["health", "Health"], ["reach", "Reach"], ["sources", "Sources"]];

const state = {
  token: "",
  // why the token form is showing again, when a saved token stopped working
  authError: "",
  // The dashboard opens on Health, whose charts are its headline.
  tab: "health" as Tab,
  overview: null as Overview | null,
  project: null as Project | null,
  device: "",
  // The grid on screen, with the key it was loaded for. Labels and actions come from it, never from the selection.
  grid: null as Grid | null,
  gridKey: "",
  filter: "",
  opened: [] as Opened[],
  notice: null as Notice | null,
  diffs: {} as Record<string, SourceDiffOutcome | "checking">,
  // <details> that are open, by key, so a re-render keeps them open
  folds: new Set<string>(),
  logLimit: 8,
  // whether Recent activity lists memory passes that only moved commits
  routine: false,
  // an element to focus once a render draws it, such as a source card whose list is still loading
  focusNext: "",
  busy: false,
};

const store = {
  get(key: string): string | null {
    try {
      return localStorage.getItem(key);
    } catch {
      return null;
    }
  },
  set(key: string, value: string | null) {
    try {
      if (value === null) localStorage.removeItem(key);
      else localStorage.setItem(key, value);
    } catch {
      // private window or blocked storage: the page still works for this visit
    }
  },
};

function h(tag: string, attrs: Record<string, unknown> = {}, ...children: Child[]): HTMLElement {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === undefined || v === null || v === false) continue;
    if (k.startsWith("on") && typeof v === "function") el.addEventListener(k.slice(2), v as EventListener);
    else if (k === "class") el.className = String(v);
    else if (k === "value") (el as HTMLInputElement).value = String(v);
    else el.setAttribute(k, v === true ? "" : String(v));
  }
  for (const c of children) if (c !== null && c !== undefined && c !== false) el.append(c);
  return el;
}

function closeIcon(): SVGElement {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  for (const [k, v] of Object.entries({ viewBox: "0 0 16 16", width: "16", height: "16", fill: "none", stroke: "currentColor", "stroke-width": "1.5", "stroke-linecap": "round", "aria-hidden": "true" })) svg.setAttribute(k, v);
  svg.innerHTML = '<path d="M4 4l8 8M12 4l-8 8"/>';
  return svg;
}

const closeButton = (label: string, onclick: () => void) => h("button", { class: "iconbtn", "aria-label": label, title: label, onclick }, closeIcon());

// The hub serves plain HTTP to other devices, where the async clipboard API is missing, so copying falls back to a selection.
async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    const ta = h("textarea", { readonly: true, style: "position:fixed;top:0;left:0;opacity:0", value: text }) as HTMLTextAreaElement;
    const back = document.activeElement as HTMLElement | null;
    document.body.append(ta);
    ta.select();
    let ok = false;
    try {
      ok = document.execCommand("copy");
    } catch {
      ok = false;
    }
    ta.remove();
    back?.focus({ preventScroll: true });
    return ok;
  }
}

function copyButton(text: string, visible: string, name: string): HTMLElement {
  const b = h("button", { class: "btn small", "aria-label": name, title: text }, visible);
  b.addEventListener("click", () => {
    void copyText(text).then((ok) => {
      b.textContent = ok ? "Copied" : "Copy failed";
      setTimeout(() => (b.textContent = visible), 1500);
    });
  });
  return b;
}

function fold(id: string, summary: Child | Child[], ...body: Child[]): HTMLElement {
  const d = h("details", { open: state.folds.has(id) }, h("summary", { id: `fold-${id}` }, ...[summary].flat()), ...body) as HTMLDetailsElement;
  d.addEventListener("toggle", () => (d.open ? state.folds.add(id) : state.folds.delete(id)));
  return d;
}

class Unauthorized extends Error {}
// The 409 an apply gets when the plan changed since it was shown; outcome is the fresh plan.
class PlanChanged extends Error {
  constructor(readonly outcome: Outcome) {
    super("The plan changed");
  }
}

async function api<T>(method: "GET" | "POST", path: string, body?: unknown): Promise<T> {
  let r: Response;
  try {
    r = await fetch(path, {
      method,
      headers: { authorization: `Bearer ${state.token}`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch {
    const hub = state.overview?.device ?? "the hub";
    throw new Error(`Could not reach ${location.host}. Check that agentcfg serve is running on ${hub}.`);
  }
  const value = (await r.json().catch(() => ({ error: `HTTP ${r.status}` }))) as T & { error?: string };
  if (r.status === 401) throw new Unauthorized(value.error ?? "Unauthorized");
  if (r.status === 409 && (value as { planChanged?: boolean }).planChanged) throw new PlanChanged(value as unknown as Outcome);
  if (!r.ok) throw new Error(value.error ?? `HTTP ${r.status}`);
  return value;
}

const run = (argv: string[], plan?: string) => api<Outcome>("POST", "/api/run", { argv, ...(plan ? { plan } : {}) });
const key = (p: Project) => ("opened" in p && p.path ? p.path : p.identity ?? "");
const sameProject = (a: Project | null, b: Project) => !!a && (a.identity ?? "").toLowerCase() === (b.identity ?? "").toLowerCase();
const label = (agent: string) => state.overview?.agents.find((a) => a.id === agent)?.label ?? agent;
const message = (e: unknown) => (e instanceof Error ? e.message : String(e));
const num = (n: number) => n.toLocaleString();
const plural = (n: number, one: string, many = `${one}s`) => `${num(n)} ${n === 1 ? one : many}`;

function signOut(why: string) {
  state.token = "";
  state.authError = why;
  store.set("agentcfg-token", null);
}

// ---- data the Sources and Health views read -------------------------------------------------------------------

// Each loads on first use and again after any write; a reload keeps showing the last value until the new one lands.
const loads = {
  status: () => run(["status"]),
  devices: () => api<DeviceView[]>("GET", "/api/devices"),
  log: () => run(["log"]),
  sources: () => api<SourceView[]>("GET", "/api/sources"),
  memory: () => api<MemoryView>("GET", "/api/memory"),
  trends: () => api<Trends>("GET", "/api/trends?days=14"),
};
type LoadKey = keyof typeof loads;
type Loaded = { [K in LoadKey]: Awaited<ReturnType<(typeof loads)[K]>> };
const data: Partial<Loaded> = {};
const failed: Partial<Record<LoadKey, string>> = {};
const fresh = new Set<LoadKey>();
const pending = new Set<LoadKey>();

function need<K extends LoadKey>(k: K): Loaded[K] | undefined {
  if (!fresh.has(k) && !pending.has(k) && state.token) {
    pending.add(k);
    (loads[k]() as Promise<Loaded[K]>).then((v) => {
      data[k] = v;
      delete failed[k];
    }, (e: unknown) => {
      if (e instanceof Unauthorized) signOut("The saved token was rejected. Enter the current one.");
      else failed[k] = message(e);
    }).finally(() => {
      pending.delete(k);
      fresh.add(k);
      render();
    });
  }
  return data[k];
}

const invalidate = (...keys: LoadKey[]) => (keys.length ? keys : (Object.keys(loads) as LoadKey[])).forEach((k) => fresh.delete(k));

// One job at a time: a second click while a toggle runs would toggle again from the state the first one leaves.
async function work(job: () => Promise<void>) {
  if (state.busy) return;
  state.busy = true;
  render();
  try {
    await job();
  } catch (e) {
    if (e instanceof Unauthorized) signOut("The saved token was rejected. Enter the current one.");
    else state.notice = { title: "Action failed", tone: "error", message: message(e) };
  } finally {
    state.busy = false;
    render();
  }
}

async function refresh() {
  state.overview = await api<Overview>("GET", "/api/overview");
  if (!state.device || !state.overview.devices.includes(state.device)) state.device = state.overview.device;
  const p = state.project ?? state.overview.projects[0]!;
  const grid = await api<Grid>("GET", `/api/grid?project=${encodeURIComponent(key(p))}&device=${encodeURIComponent(state.device)}`);
  state.grid = grid;
  state.gridKey = key(p);
  state.project = "opened" in p ? p : grid.project;
}

// Picks a scope or device and loads it. A load that fails puts the selection back, so it never names a grid that is not there.
function reselect(project: Project | null, device: string) {
  const before = { project: state.project, device: state.device };
  state.project = project;
  state.device = device;
  void work(async () => {
    try {
      await refresh();
    } catch (e) {
      state.project = before.project;
      state.device = before.device;
      throw e;
    }
  });
}

// ---- results ------------------------------------------------------------------------------------------------

function effectTable(r: CommandJson): HTMLElement {
  return h("div", { class: "scroll" }, h("table", { class: "effects" },
    h("tr", {}, ...["Item", "Agent", "Scope", "Layer", "Before", "After"].map((t) => h("th", {}, t))),
    ...r.effect.map((e) => h("tr", {},
      h("td", {}, h("code", {}, e.item)), h("td", {}, e.agent === "all" ? "all agents" : label(e.agent)), h("td", {}, e.scope),
      h("td", {}, e.layer), h("td", {}, e.before), h("td", {}, e.after)))));
}

const needsList = (r: CommandJson, skip: string[] = []) => {
  const actions = [...new Set(r.needs_you.filter((n) => !skip.includes(n.reason_code)).map((n) => n.action))];
  return actions.length ? h("ul", { class: "needs" }, ...actions.map((a) => h("li", {}, a))) : null;
};

const entryDiff = (r: CommandJson) => r.changed.filter((c) => c.entry).map((c) =>
  h("pre", { class: "entry" }, `before: ${c.entry!.before ?? "(no entry)"}\nafter:  ${c.entry!.after ?? "(no entry)"}`));

function commitLine(r: CommandJson): HTMLElement | null {
  if (!r.commit) return null;
  const sha = h("code", {}, r.commit.slice(0, 7));
  if (r.pushed) return h("p", { class: "commit" }, "Committed ", sha, " and pushed.");
  if (r.pushed === false) return h("p", { class: "commit" }, "Committed ", sha, ". Not pushed yet; the next sync retries.");
  return h("p", { class: "commit" }, "Committed ", sha, ".");
}

const STATUS_TEXT: Record<CommandJson["status"], string> = { applied: "Applied", planned: "Planned", no_change: "No change", refused: "Refused", conflict: "Conflict" };

function noticeView(n: Notice): HTMLElement {
  const o = n.outcome;
  const r = o?.result ?? null;
  // A commit the remote refused is written here but has not reached other devices; say that before "applied".
  const unpushed = !!r?.commit && r.pushed === false;
  const pill = r ? h("span", { class: `pill ${unpushed ? "warn" : r.status}` }, unpushed ? "Not pushed" : STATUS_TEXT[r.status]) : null;
  const lead = n.message ?? o?.refused ?? (r
    ? r.changed.map((c) => c.summary).join(" ") || r.unchanged.map((u) => u.reason).slice(0, 1).join("")
    : o?.error ?? "");
  const details = r && (r.effect.length || r.unchanged.length)
    ? fold("notice-details", "Details",
      r.effect.length ? effectTable(r) : null,
      r.unchanged.length ? h("ul", { class: "muted" }, ...r.unchanged.map((u) => h("li", {}, u.reason))) : null)
    : null;
  return h("div", { class: `notice ${n.tone}`, role: n.tone === "error" ? "alert" : "status" },
    h("div", { class: "noticehead" }, h("strong", {}, n.title), pill, h("div", { class: "spacer" }),
      closeButton("Dismiss", () => {
        state.notice = null;
        render();
      })),
    lead ? h("p", {}, lead.endsWith(".") ? lead : `${lead}.`) : null,
    ...(r ? entryDiff(r) : []),
    r ? needsList(r) : null,
    r ? commitLine(r) : null,
    details);
}

function notify(title: string, o: Outcome) {
  const r = o.result;
  const tone = !r || o.refused || r.status === "refused" || r.status === "conflict" ? (r ? "attn" : "error") : r.needs_you.length ? "attn" : "ok";
  state.notice = { title, tone, outcome: o };
}

// ---- dialogs ------------------------------------------------------------------------------------------------

function dialog(body: Child[], actions: (close: (value: boolean) => void) => HTMLElement[]): Promise<boolean> {
  return new Promise((resolve) => {
    const d = h("dialog", {}) as HTMLDialogElement;
    const close = (value: boolean) => {
      d.close();
      d.remove();
      resolve(value);
    };
    d.append(h("div", { class: "body" }, ...body), h("div", { class: "actions" }, ...actions(close)));
    d.addEventListener("cancel", () => close(false));
    d.addEventListener("click", (e) => e.target === d && close(false));
    document.body.append(d);
    d.showModal();
  });
}

// The plan is what you confirm, so it leads with every effect; the CLI's own --yes wording stays out of it.
function confirmPlan(o: Outcome, changed: boolean): Promise<boolean> {
  const r = o.result!;
  return dialog([
    h("h2", {}, "Confirm change"),
    changed ? h("p", { class: "notice attn", role: "status" }, "The plan changed. Review it again.") : null,
    h("p", { class: "muted" }, h("code", {}, `agentcfg ${o.argv.join(" ")}`), ` makes ${plural(r.effect.length, "change")}.`),
    needsList(r, ["confirmation_required"]),
    ...entryDiff(r),
    r.effect.length ? effectTable(r) : null,
  ], (close) => [
    h("button", { class: "btn", onclick: () => close(false) }, "Cancel"),
    h("button", { class: "btn primary", onclick: () => close(true), autofocus: true }, "Apply and push"),
  ]);
}

// A toggle or a rerun: a plan that needs --yes goes through the dialog, then the same argv runs with the plan the server issued.
// When the server finds the plan changed since it was shown, the dialog opens again on the fresh plan.
async function settle(title: string, o: Outcome) {
  let changed = false;
  while (o.confirm && o.plan && o.result) {
    if (!(await confirmPlan(o, changed))) {
      state.notice = { title, tone: "ok", message: "Cancelled. Nothing changed" };
      return;
    }
    try {
      o = await run(o.confirm, o.plan);
    } catch (e) {
      if (!(e instanceof PlanChanged)) throw e;
      o = e.outcome;
      changed = true;
      if (!(o.confirm && o.plan && o.result)) {
        state.notice = { title, tone: "attn", message: "The plan changed, so nothing was applied. Run the change again", outcome: o };
        return;
      }
    }
  }
  notify(title, o);
  if (o.result && o.result.status !== "refused") {
    invalidate();
    await refresh();
  }
}

// ---- actions ------------------------------------------------------------------------------------------------

function go(tab: Tab) {
  state.tab = tab;
  render();
}

function selectProject(p: Project) {
  state.filter = "";
  reselect(p, state.device);
}

function openPath(input: string) {
  void work(async () => {
    const g = await api<Grid>("GET", `/api/grid?project=${encodeURIComponent(input)}&device=${encodeURIComponent(state.device)}`);
    const listed = state.overview?.projects.find((p) => sameProject(g.project, p));
    const p: Project = listed ?? { ...g.project, opened: true } as Opened;
    if (!listed) {
      state.opened = [...state.opened.filter((o) => !sameProject(o, p)), p as Opened];
      store.set("agentcfg-opened", JSON.stringify(state.opened));
    }
    state.project = p;
    state.grid = g;
    state.gridKey = key(p);
  });
}

function toggle(row: Row, agents: string[]) {
  const g = state.grid;
  if (!g || g.device !== state.overview?.device) return;
  const scope = { project: g.project, key: state.gridKey };
  const have = agents.filter((a) => row.cells[a]?.state !== "n/a");
  const locked = (have.length ? have : agents).map((a) => row.cells[a]?.readOnly).find((r) => r);
  if (locked) {
    state.notice = { title: row.item, tone: "attn", message: `Read-only: ${locked.reason}` };
    return render();
  }
  void work(async () => {
    const o = await api<Outcome>("POST", "/api/toggle", { project: scope.key, item: row.item, agents });
    await settle(`${row.item} in ${scope.project.identity ? scope.project.name : "user scope"}`, o);
  });
}

// Opens at once and fills in, so the click answers before explain returns.
function explain(row: Row) {
  const g = state.grid;
  if (!g) return;
  const p = g.project;
  const repo = state.gridKey;
  const body = h("div", { class: "result" }, h("p", { class: "muted" }, "Loading…"));
  void dialog([h("h2", {}, h("code", {}, row.item)), h("p", { class: "muted" }, `In ${p.identity ? p.name : "user scope"} on ${g.device}`), body],
    (close) => [h("button", { class: "btn", onclick: () => close(false), autofocus: true }, "Close")]);
  run(["explain", row.item, ...(repo ? ["--repo", repo] : [])]).then((o) => {
    if (!o.result) return body.replaceChildren(h("pre", { class: "error" }, o.error ?? `exit ${o.code}`));
    const readOnly = Object.entries(row.cells).filter(([, c]) => c.readOnly);
    body.replaceChildren(
      h("div", { class: "scroll" }, h("table", {},
        h("tr", {}, h("th", {}, "Agent"), h("th", {}, "Here"), h("th", {}, "Policy says")),
        ...o.result.effect.map((e) => {
          const c = row.cells[e.agent];
          return h("tr", {}, h("td", {}, label(e.agent)), h("td", {}, c ? cellChip(c) : null), h("td", {}, e.after));
        }))),
      h("h3", {}, "Why"), h("ul", {}, ...o.result.unchanged.map((u) => h("li", {}, u.reason))),
      ...(readOnly.length
        ? [h("h3", {}, "Read-only"), h("ul", {}, ...readOnly.map(([a, c]) => h("li", {}, `${label(a)}: ${c.readOnly!.reason}`)))]
        : []));
  }, (e: unknown) => body.replaceChildren(h("p", { class: "error" }, message(e))));
}

function sync() {
  void work(async () => settle("Sync", await run(["sync"])));
}

// Check upstream fetches the source, so the cached behind count the tab lists is reloaded after it.
function checkUpstream(alias: string) {
  state.diffs[alias] = "checking";
  state.folds.add(`diff-${alias}`);
  void work(async () => {
    try {
      state.diffs[alias] = await api<SourceDiffOutcome>("GET", `/api/sources/diff?alias=${encodeURIComponent(alias)}`);
    } catch (e) {
      delete state.diffs[alias];
      throw e;
    }
    invalidate("sources", "status");
  });
}

function sourceRun(alias: string, argv: string[]) {
  void work(async () => {
    await settle(`source:${alias}`, await run(["source", ...argv]));
    delete state.diffs[alias];
  });
}

// ---- reach --------------------------------------------------------------------------------------------------

const GLYPH: Record<Cell["state"], string> = { on: "on", observed: "on", off: "off", repo: "repo", unset: "·", plugin: "plugin", "n/a": "n/a" };
const cellClass = (s: Cell["state"]) => (s === "n/a" ? "na" : s);
const STATE_TEXT: Record<Cell["state"], string> = { on: "on", observed: "on", off: "off", repo: "repo's own copy", unset: "no entry", plugin: "from a plugin", "n/a": "not installed" };
const cellChip = (c: Cell) => h("span", { class: `cell static ${cellClass(c.state)}` }, GLYPH[c.state]);
// The states the server's toggle counts as on, so the row's All label names what a click does.
const ON_STATES: ReadonlySet<Cell["state"]> = new Set(["on", "observed", "plugin"]);

// A row's group header already says skill or source, so the row drops the prefix; dialogs and labels keep the full id.
const shortItem = (item: string) => item.replace(/^(skill|source):/, "");

function cellButton(row: Row, agent: string, viewOnly: boolean): HTMLElement {
  const c = row.cells[agent]!;
  // The read-only banner covers a whole device view, so R marks only single cells on the editable hub.
  const mark = c.tracked ? "T" : !viewOnly && c.readOnly && c.state !== "plugin" && c.state !== "n/a" ? "R" : "";
  // The glyph and the row and column already show the state, so the tooltip carries only what they do not.
  const title = c.readOnly ? `Read-only: ${c.readOnly.reason}` : c.state === "observed" ? "No entry, on as installed" : c.ships ? "Cycles on, repo, off" : null;
  return h("button", {
    id: `cell-${row.item}-${agent}`,
    class: `cell ${cellClass(c.state)}`, title, "aria-label": `${row.item}, ${label(agent)}: ${STATE_TEXT[c.state]}${title ? `. ${title}` : ""}`,
    "aria-disabled": c.readOnly ? "true" : false,
    onclick: () => toggle(row, [agent]),
  }, GLYPH[c.state], mark ? h("span", { class: "mark", "aria-hidden": "true" }, mark) : null);
}

// Mirrors the server's next state for a whole row: cells the repo ships cycle on, repo, off; others switch on and off.
function allLabel(row: Row, agents: string[]): string {
  const have = agents.filter((a) => row.cells[a] && row.cells[a]!.state !== "n/a");
  const cells = (have.length ? have : agents).map((a) => row.cells[a]).filter((c): c is Cell => !!c);
  const shipping = cells.filter((c) => c.ships);
  if (shipping.length) {
    const same = shipping.every((c) => c.state === shipping[0]!.state) ? shipping[0]!.state : null;
    return same === "repo" ? "All off" : same === "on" ? "All repo" : "All";
  }
  return cells.every((c) => ON_STATES.has(c.state)) ? "All off" : "All on";
}

function partial(row: Row, agents: string[]): string | null {
  const cells = agents.map((a) => row.cells[a]).filter((c): c is Cell => !!c && c.state !== "n/a");
  const on = cells.filter((c) => ON_STATES.has(c.state)).length;
  return on && on < cells.length ? `${on} of ${cells.length}` : null;
}

// The shortest prefix, two letters or more, that tells every agent apart; a phone shows it in place of the label.
function shortLabels(agents: { id: string; label: string }[]): Record<string, string> {
  for (let n = 2; n < 12; n++) {
    const cut = agents.map((a) => a.label.slice(0, n));
    if (new Set(cut.map((c) => c.toLowerCase())).size === cut.length) return Object.fromEntries(agents.map((a, i) => [a.id, cut[i]!]));
  }
  return Object.fromEntries(agents.map((a) => [a.id, a.label]));
}

const GROUPS: [Row["group"], string][] = [["plugin", "Plugins and sources"], ["mcp", "MCP servers"], ["skill", "Skills"]];
const LEGEND: [Cell["state"], string][] = [["observed", "on as installed, no entry"], ["repo", "repo's own copy"], ["unset", "no entry"], ["plugin", "from a plugin"], ["n/a", "not installed"]];

function reachView(): HTMLElement {
  const o = state.overview!;
  const g = state.grid;
  const p = g?.project ?? state.project!;
  const shown = g?.device ?? state.device;
  const viewOnly = shown !== o.device;
  const rows = (g?.rows ?? []).filter((r) => r.item.toLowerCase().includes(state.filter.toLowerCase()));
  const agents = o.agents.map((a) => a.id);
  const short = shortLabels(o.agents);

  const list = [...o.projects, ...state.opened.filter((x) => !o.projects.some((q) => sameProject(q, x)))];
  const current = (q: Project) => !!state.project && (q.identity === null ? state.project.identity === null : sameProject(state.project, q));
  const scopes = h("div", { class: "scopes", role: "group", "aria-label": "Scope" },
    ...list.map((q, i) => h("button", {
      id: `scope-${i}`, class: "scopebtn", "aria-current": current(q) ? "true" : false, title: q.identity ?? undefined, onclick: () => selectProject(q),
    }, q.identity ? q.name : "User scope")));
  const input = h("input", { placeholder: "Checkout path", "aria-label": "Checkout path on the hub" }) as HTMLInputElement;
  const openForm = fold("open-path", "Open path…",
    h("form", { class: "openpath", onsubmit: (e: Event) => { e.preventDefault(); if (input.value.trim()) openPath(input.value.trim()); } },
      input, h("button", { class: "btn" }, "Open")));
  openForm.classList.add("pathfold");
  // Another device's column is only worth a control when there is another device to show.
  const device = o.devices.length > 1
    ? h("select", { id: "reach-device", "aria-label": "Device", onchange: (e: Event) => reselect(state.project, (e.target as HTMLSelectElement).value) },
      ...o.devices.map((d) => h("option", { value: d, selected: d === shown }, d === o.device ? d : `${d} (read-only)`)))
    : null;
  const filter = (g?.rows.length ?? 0) > 10 || state.filter
    ? (h("input", { id: "reach-filter", type: "search", placeholder: "Filter items", value: state.filter, "aria-label": "Filter items" }) as HTMLInputElement)
    : null;
  if (filter) {
    filter.addEventListener("input", () => {
      state.filter = filter.value;
      const at = filter.selectionStart;
      render();
      const again = document.getElementById("reach-filter") as HTMLInputElement | null;
      again?.focus();
      again?.setSelectionRange(at, at);
    });
  }

  const body: HTMLElement[] = [];
  for (const [group, title] of GROUPS) {
    const in_ = rows.filter((r) => r.group === group);
    if (!in_.length) continue;
    body.push(h("tr", { class: "group" }, h("th", { colspan: o.agents.length + 2, scope: "colgroup" }, title)));
    for (const r of in_) {
      const some = partial(r, agents);
      const all = allLabel(r, agents);
      body.push(h("tr", {},
        h("th", { class: "item", scope: "row" },
          h("button", { id: `explain-${r.item}`, title: `Explain ${r.item}`, "aria-label": `Explain ${r.item}`, onclick: () => explain(r) }, r.group === "plugin" && r.item.startsWith("plugin:") ? r.item : shortItem(r.item)),
          some ? " " : null, some ? h("span", { class: "partial" }, some) : null),
        ...o.agents.map((a) => h("td", { class: "cellcol" }, cellButton(r, a.id, viewOnly))),
        h("td", { class: "rowall" }, viewOnly ? null : h("button", {
          id: `all-${r.item}`, class: "allbtn", "aria-label": `${all} for ${r.item}`, title: all === "All" ? `Cycle ${r.item} for every agent` : `${all} for ${r.item}`,
          onclick: () => toggle(r, agents),
        }, all))));
    }
  }

  // The legend names only what this table shows; on and off read for themselves.
  const states = new Set(rows.flatMap((r) => agents.map((a) => r.cells[a]?.state)));
  const marks = rows.flatMap((r) => agents.map((a) => r.cells[a])).filter((c): c is Cell => !!c);
  const hasT = marks.some((c) => c.tracked);
  const hasR = !viewOnly && marks.some((c) => !c.tracked && c.readOnly && c.state !== "plugin" && c.state !== "n/a");
  const legend = [
    ...LEGEND.filter(([s]) => states.has(s)).map(([s, text]) => h("span", {}, h("span", { class: `cell static ${cellClass(s)}` }, GLYPH[s]), text)),
    hasR ? h("span", {}, h("span", { class: "mark" }, "R"), "read-only") : null,
    hasT ? h("span", {}, h("span", { class: "mark" }, "T"), "set by a tracked file") : null,
  ].filter((x): x is HTMLElement => !!x);

  const scopeName = p.identity ? p.name : "user scope";
  return h("section", { class: "panel grid" },
    h("div", { class: "reachbar" }, scopes, openForm, h("div", { class: "spacer" }), filter, device),
    viewOnly ? h("p", { class: "viewonly" }, `${shown}'s last recorded inventory. Read-only.`) : null,
    h("div", { class: "scroll" }, g
      ? rows.length
        ? h("table", { class: "reach", "aria-label": `What reaches each agent in ${scopeName} on ${shown}` },
          h("tr", {},
            h("th", { scope: "col", class: "itemhead" }, h("span", { class: "sr" }, "Item")),
            ...o.agents.map((a) => h("th", { scope: "col", class: "agent" }, h("span", { class: "full" }, a.label), h("abbr", { class: "short", title: a.label }, short[a.id]))),
            h("th", { scope: "col", class: "allhead" }, h("span", { class: "sr" }, "Every agent"))),
          ...body)
        : h("p", { class: "empty" }, g.rows.length ? `No item matches “${state.filter}”.` : "No managed items here.")
      : h("p", { class: "empty" }, "Loading…")),
    h("div", { class: "legend" },
      h("span", { class: "hint" }, viewOnly ? "Click an item name to explain it." : "Click a cell to toggle. Click an item name to explain it."),
      ...legend));
}

// ---- sources ------------------------------------------------------------------------------------------------

// Colors added and removed lines; hunk headers stay muted.
function patchView(patch: string): HTMLElement {
  if (!patch) return h("pre", { class: "patch" }, "No text changes");
  const kind = (l: string) => (l.startsWith("+++") || l.startsWith("---") || l.startsWith("diff ") || l.startsWith("index ") ? "meta"
    : l.startsWith("@@") ? "hunk" : l.startsWith("+") ? "add" : l.startsWith("-") ? "del" : "");
  return h("pre", { class: "patch" }, ...patch.replace(/\n$/, "").split("\n").map((l) => h("span", { class: kind(l) }, `${l}\n`)));
}

function diffView(alias: string, o: SourceDiffOutcome): HTMLElement {
  const r = o.result;
  if (!r || r.status === "refused") {
    return h("div", { class: "diff" }, h("p", { class: "error" }, o.refused ?? r?.unchanged[0]?.reason ?? o.error ?? "The diff failed."));
  }
  const commits = r.commits ?? [];
  const skills = r.skills ?? [];
  const outside = r.outside ?? [];
  return h("div", { class: "diff" },
    ...r.unchanged.map((u) => h("p", { class: "muted" }, `${u.reason}.`)),
    commits.length ? h("h3", {}, `Commits since the pin (${commits.length})`) : null,
    commits.length ? h("ul", { class: "commits" }, ...commits.map((c) => h("li", {}, h("code", {}, c.sha.slice(0, 7)), h("span", {}, c.subject)))) : null,
    skills.length ? h("h3", {}, "Changed skills") : null,
    ...skills.map((s) => fold(`patch-${alias}-${s.name}`, [h("code", {}, s.name), " ", h("span", { class: `pill ${s.status}` }, s.status)],
      patchView(s.patch))),
    outside.length ? h("h3", {}, "Outside the skills folder") : null,
    outside.length ? h("ul", { class: "files" }, ...outside.map((f) => h("li", {}, h("code", {}, f.path), ` ${f.status}`))) : null);
}

// The last two path segments name a repository well enough on one line; the title and Copy carry the full URL.
function urlTail(url: string): string {
  const parts = url.replace(/[/\\]+$/, "").split(/[/\\]/);
  return parts.length > 3 ? `…/${parts.slice(-2).join("/")}` : url;
}

function sourceCard(s: SourceView): HTMLElement {
  const diff = state.diffs[s.alias];
  const behind = s.behind === null
    ? h("span", { class: "pill" }, "Not fetched")
    : s.behind
      ? h("span", { class: "pill warn" }, `${plural(s.behind, "commit")} behind ${s.ref}`)
      : h("span", { class: "pill applied" }, "Up to date");
  const quiet = (text: string, argv: string[], title?: string) =>
    h("button", { class: "linkbtn", disabled: state.busy, title, onclick: () => sourceRun(s.alias, argv) }, text);
  const modes = Object.entries(s.modes).filter(([, m]) => m !== "flat");
  const row = (k: string, v: Child) => [h("dt", {}, k), h("dd", {}, v)];
  const pin = s.pin.slice(0, 7);
  const delta = s.behind && s.head && s.head !== s.pin
    ? [h("code", {}, pin), " → ", h("code", { title: s.head }, s.head.slice(0, 7))]
    : [h("code", { title: s.pin }, pin)];
  const reach = s.reach === "on" ? "On everywhere" : s.reach === "off" ? "Off" : "On for some";
  const changed = new Set(s.changedSkills);
  const names = [...new Set([...(s.skills ?? []), ...s.changedSkills])];
  return h("section", { class: "panel source", id: `source-${s.alias}`, tabindex: -1, "aria-label": `Source ${s.alias}` },
    h("div", { class: "sourcehead" },
      h("div", { class: "title" },
        h("h2", {}, h("code", {}, s.alias), behind),
        h("p", { class: "meta" }, s.follow ? `Follows ${s.ref} at ` : `Pinned on ${s.ref} at `, ...delta, h("span", { "aria-hidden": "true" }, " · "), reach)),
      h("div", { class: "sourceactions" },
        h("button", { class: "btn", disabled: state.busy, onclick: () => checkUpstream(s.alias), title: `Fetch ${s.ref} and show changes since the pin` }, s.behind ? "Inspect diff" : "Check upstream"),
        s.behind
          ? h("button", { class: "btn primary", disabled: state.busy, onclick: () => sourceRun(s.alias, ["update", s.alias]), title: s.follow ? "Move the pin now instead of at the next sync" : undefined }, `Update to ${s.ref}`)
          : null)),
    h("dl", { class: "kv" },
      ...row(`Skills${s.skills ? ` (${s.skills.length})` : ""}`, s.skills || names.length
        ? h("div", { class: "chips" },
          ...names.map((n) => h("span", { class: `chip2${changed.has(n) ? " changed" : ""}` }, h("code", {}, n), changed.has(n) ? h("span", { class: "note" }, "changed upstream") : null)),
          s.pick ? h("span", { class: "muted" }, `taking only ${s.pick.join(", ")}`) : null,
          s.skillsPath ? h("span", { class: "muted" }, `in ${s.skillsPath}`) : null)
        : h("span", { class: "muted" }, "Not fetched")),
      ...(s.exclude.length ? row("Left out", s.exclude.join(", ")) : []),
      ...(modes.length ? row("Native for", modes.map(([a]) => label(a)).join(", ")) : []),
      ...row("Repository", h("div", { class: "repo" }, h("code", { class: "tail", title: s.repo }, urlTail(s.repo)), copyButton(s.repo, "Copy", `Copy the repository URL of ${s.alias}`)))),
    h("div", { class: "sourcefoot" },
      h("span", { class: "muted" }, s.follow ? `Each sync moves the pin to the head of ${s.ref}.` : "The pin moves only when you update it."),
      h("div", { class: "spacer" }),
      s.behind ? null : quiet("Update pin", ["update", s.alias], s.follow ? "Move the pin now instead of at the next sync" : undefined),
      quiet(s.follow ? "Stop following" : `Follow ${s.ref}`, ["update", s.alias, s.follow ? "--no-follow" : "--follow"]),
      s.reach === "on" ? null : quiet(s.reach === "some" ? "On everywhere" : "Turn on", ["on", s.alias]),
      s.reach === "off" ? null : quiet("Turn off", ["off", s.alias])),
    diff === "checking" ? h("p", { class: "diff muted" }, `Fetching ${s.ref}…`) : diff ? diffView(s.alias, diff) : null);
}

function sourcesView(): HTMLElement {
  const sources = need("sources");
  if (!sources) return failed.sources ? h("p", { class: "empty error" }, failed.sources) : h("p", { class: "empty" }, "Loading…");
  if (!sources.length) {
    return h("section", { class: "panel section narrow" }, h("h2", {}, "No sources"),
      h("p", { class: "muted" }, "Add one on the hub with ", h("code", {}, "agentcfg source add <alias> <repo-url>"), "."));
  }
  return h("div", { class: "stack narrow" }, ...sources.map(sourceCard));
}

function openSource(alias: string | undefined) {
  state.focusNext = alias ? `source-${alias}` : "";
  go("sources");
}

// ---- health -------------------------------------------------------------------------------------------------

const WEEK = 7 * 86400;

// Relative for the past week; after that a date reads better than "40 d ago".
function ago(iso: string): string {
  const s = Math.max(0, (Date.now() - new Date(iso).getTime()) / 1000);
  if (s < 90) return "just now";
  if (s < 5400) return `${Math.round(s / 60)} min ago`;
  if (s < 129600) return `${Math.round(s / 3600)} h ago`;
  if (s < WEEK) return `${Math.round(s / 86400)} d ago`;
  const d = new Date(iso);
  return d.toLocaleDateString(undefined, d.getFullYear() === new Date().getFullYear() ? { month: "short", day: "numeric" } : { year: "numeric", month: "short", day: "numeric" });
}

const old = (iso: string) => Date.now() - new Date(iso).getTime() >= WEEK * 1000;

const when = (iso: string) => h("time", { datetime: iso, title: new Date(iso).toLocaleString() }, ago(iso));

// A clock time today, or a date and time before that, in the browser's zone.
function localTime(iso: string): string {
  const d = new Date(iso);
  const today = d.toDateString() === new Date().toDateString();
  return d.toLocaleString(undefined, today ? { hour: "numeric", minute: "2-digit" } : { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
}

const STOP_WORDS = new Set(["again", "then", "there", "to", "and", "on", "with", "from", "in", "once", "or", "for", "first", "here"]);

// Splits CLI text into plain runs, agentcfg commands and ISO timestamps, so commands read as code and times as local times.
function richText(text: string): { parts: Child[]; commands: string[] } {
  const parts: Child[] = [];
  const commands: string[] = [];
  const re = /(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z)|\bagentcfg(?= )/g;
  let at = 0;
  for (let m = re.exec(text); m; m = re.exec(text)) {
    if (m[1]) {
      parts.push(text.slice(at, m.index), h("time", { datetime: m[1], title: new Date(m[1]).toLocaleString() }, old(m[1]) ? localTime(m[1]) : `${localTime(m[1])} (${ago(m[1])})`));
      at = re.lastIndex;
      continue;
    }
    const words: string[] = [];
    const word = /\s+(\S+)/y;
    word.lastIndex = re.lastIndex;
    let end = re.lastIndex;
    for (let w = word.exec(text); w; w = word.exec(text)) {
      const core = w[1]!.replace(/[,.;:)]+$/, "");
      if (!core || STOP_WORDS.has(core) || /^[A-Z(]/.test(core)) break;
      words.push(core);
      end = w.index + w[0].length - (w[1]!.length - core.length);
      if (core !== w[1]) break;
    }
    if (!words.length) continue;
    const command = `agentcfg ${words.join(" ")}`;
    parts.push(text.slice(at, m.index), h("code", {}, command));
    commands.push(command);
    at = end;
    re.lastIndex = end;
  }
  parts.push(text.slice(at));
  return { parts, commands };
}

interface NeedItem {
  code: string;
  text: string;
}

// Everything that needs a person, from the hub's status and from memory sync, in one list.
function needsItems(): { pending: boolean; failure: string | null; items: NeedItem[] } {
  const status = need("status");
  const memory = need("memory");
  const r = status?.result;
  const seen = new Set<string>();
  const items: NeedItem[] = [];
  for (const n of r?.needs_you ?? []) {
    if (seen.has(n.action)) continue;
    seen.add(n.action);
    items.push({ code: n.reason_code, text: n.action });
  }
  for (const n of memory?.needs ?? []) items.push({ code: n.reason_code, text: `${n.text}.` });
  const failure = failed.status ?? (status && !r ? status.error ?? "Status failed" : null) ?? failed.memory ?? null;
  return { pending: !status || !memory, failure, items };
}

// A Needs you item that a dashboard view or action settles links to it, from the text the item already carries.
function needAction(n: NeedItem): { text: string; name: string; run: () => void } | null {
  if (n.code === "source_behind") {
    const alias = /^source:(\S+) is /.exec(n.text)?.[1];
    return { text: "Open in Sources", name: `Open ${alias ? `source ${alias}` : "the source"} in Sources`, run: () => openSource(alias) };
  }
  if (n.code === "config_drift") return { text: "Sync now", name: "Sync now to render the current policy", run: sync };
  return null;
}

function refreshButton(): HTMLElement {
  const checking = pending.has("status") || pending.has("memory");
  return h("button", {
    id: "needs-refresh", class: "linkbtn", disabled: state.busy || checking, "aria-label": checking ? "Checking" : "Check health again",
    onclick: () => { invalidate("status", "memory", "trends"); render(); },
  }, checking ? "Checking…" : "Refresh");
}

function needsSection(): HTMLElement {
  const o = state.overview!;
  const { pending: loading, failure, items } = needsItems();
  const r = need("status")?.result;
  const notes = r?.unchanged.filter((u) => u.reason_code !== "in_sync") ?? [];
  const inSync = r?.unchanged.find((u) => u.reason_code === "in_sync");
  const notesLine = notes.length
    ? h("p", { class: "notes" }, h("span", { class: "noteslabel" }, "Notes"), ...notes.flatMap((u) => [h("span", {}, ...richText(`${u.reason}.`).parts)]))
    : null;
  const attrs = { id: "needs", tabindex: -1, "aria-label": "Needs you" };
  if (!items.length && !failure) {
    return h("section", { ...attrs, class: "panel section needsok" },
      h("div", { class: "okline" },
        h("span", { class: `dot ${loading ? "" : "ok"}`, "aria-hidden": "true" }),
        loading ? h("span", { class: "muted" }, "Checking…") : h("strong", {}, `${o.device} is healthy`),
        !loading && inSync ? h("span", { class: "muted" }, `${inSync.reason}.`) : null,
        h("div", { class: "spacer" }), refreshButton()),
      notesLine);
  }
  return h("section", { ...attrs, class: "panel section needspanel" },
    h("div", { class: "sectionhead" },
      h("div", { class: "title" }, h("h2", {}, "Needs you", items.length ? h("span", { class: "count" }, String(items.length)) : null)),
      refreshButton()),
    failure ? h("p", { class: "error" }, failure) : null,
    items.length ? h("ul", { class: "needs" }, ...items.map((n) => {
      const { parts, commands } = richText(n.text);
      const act = needAction(n);
      return h("li", {}, h("div", { class: "needtext" }, ...parts),
        act || commands.length ? h("div", { class: "needacts" },
          act ? h("button", { class: "btn small", "aria-label": act.name, disabled: state.busy, onclick: act.run }, act.text) : null,
          commands.length ? copyButton(commands.join("\n"), commands.length === 1 ? "Copy" : "Copy both", `Copy ${commands.join(" and ")}`) : null) : null);
    })) : null,
    notesLine);
}

// A phone shows the short label in place of the full one.
const kpi = (labelText: string, short: string, value: Child, sub: string | null, tone: "ok" | "warn" | "") =>
  h("div", { class: "kpi" },
    h("div", { class: "kpilabel" }, h("span", { class: `dot ${tone}`, "aria-hidden": "true" }),
      h("span", { class: "full" }, labelText), h("span", { class: "short" }, short), tone === "warn" ? h("span", { class: "sr" }, ", needs attention") : null),
    h("div", { class: "kpivalue" }, value),
    sub ? h("div", { class: "kpisub", title: sub }, sub) : null);

// Three figures before any chart. Each turns amber from the same Needs you reason codes the list shows, so the two never disagree.
function tilesSection(): HTMLElement {
  const t = need("trends");
  const m = need("memory");
  const status = need("status")?.result;
  const lastOk = t?.totals.lastOkSync;
  const runs = t?.totals.syncRuns ?? 0;
  const failures = t?.totals.syncFailed ?? 0;
  const days = t ? `in ${t.days.length} days` : "";
  const syncTone = !t || !status ? "" : status.needs_you.some((n) => n.reason_code === "sync_stale") ? "warn" : lastOk ? "ok" : "";
  const memCodes = new Set((m?.needs ?? []).map((n) => n.reason_code));
  const memTone = !m || !m.installed ? "" : memCodes.has("memory_stale") || memCodes.has("memory_watcher_off") ? "warn" : "ok";
  const conflicts = m ? m.conflicts.memory + m.conflicts.instructions : 0;
  return h("div", { class: "panel kpis", role: "group", "aria-label": "Health figures" },
    kpi("Last good hub sync", "Hub sync", t ? (lastOk ? ago(lastOk) : "Never") : "…",
      t ? (runs ? `${num(failures)} of ${num(runs)} failed ${days}` : `No runs ${days}`) : null, syncTone),
    kpi("Memory last pushed", "Memory", m ? (!m.installed ? "Not set up" : m.lastPush ? ago(m.lastPush) : "Never") : "…",
      m?.installed && t ? `${plural(t.totals.memoryCommits, "commit")} ${days}` : null, memTone),
    kpi("Conflict copies", "Conflicts", m ? num(conflicts) : "…",
      conflicts ? [m!.conflicts.memory && `${num(m!.conflicts.memory)} memory`, m!.conflicts.instructions && plural(m!.conflicts.instructions, "instruction file")].filter(Boolean).join(", ") : null,
      !m || !m.installed ? "" : conflicts ? "warn" : "ok"));
}

// No record says whether a device has applied the hub's latest change, so no column claims it.
function devicesSection(): HTMLElement {
  const ds = need("devices");
  const m = need("memory");
  const o = state.overview!;
  const memoryOf = (d: string) => m?.devices.find((x) => x.device === d)?.lastCommit ?? null;
  const freshness = (iso: string | null) => iso ? h("span", { class: "when" }, when(iso)) : h("span", { class: "muted" }, "Never");
  const names = [...new Set([...(ds ?? []).map((d) => d.device), ...(m?.devices ?? []).map((d) => d.device)])];
  const memory = !!m?.installed;
  const pluginLine = (p: DeviceView["plugins"][number]) =>
    h("li", { title: `${label(p.agent)}, ${p.scope}` }, h("code", {}, p.id), p.enabled ? null : h("span", { class: "muted" }, " (disabled)"));
  return h("section", { class: "panel section" },
    h("div", { class: "sectionhead" }, h("div", { class: "title" }, h("h2", {}, "Devices"))),
    failed.devices ? h("p", { class: "error" }, failed.devices)
    : !ds ? h("p", { class: "muted" }, "Loading…")
    : h("div", { class: "scroll" }, h("table", { class: "devicetable" },
      h("tr", {}, ...["Device", memory && "Last memory commit", "Plugins"].filter((x) => x).map((x) => h("th", { scope: "col" }, x as string))),
      ...names.map((name) => {
        const d = ds.find((x) => x.device === name);
        const count = (d?.plugins.length ?? 0) + (d?.external.length ?? 0);
        const agents = [...new Set((d?.plugins ?? []).map((p) => p.agent))];
        // One or two read in place; three or more fold so a busy device does not stretch the row.
        const plugins = !d || !count ? h("span", { class: "muted" }, "None")
          : count < 3 ? h("ul", { class: "inline" }, ...d.plugins.map(pluginLine), ...d.external.map((x) => h("li", {}, h("code", {}, x))))
          : fold(`device-${name}`, plural(count, "plugin or connector", "plugins and connectors"),
            ...agents.map((a) => h("div", { class: "group" }, h("h3", {}, label(a)),
              h("ul", {}, ...d.plugins.filter((p) => p.agent === a).map((p) => h("li", {}, h("code", {}, p.id), ` ${p.scope}${p.enabled ? "" : ", disabled"}`))))),
            d.external.length ? h("div", { class: "group" }, h("h3", {}, "Connectors and team skills"), h("ul", {}, ...d.external.map((x) => h("li", {}, h("code", {}, x))))) : null);
        return h("tr", {},
          h("th", { scope: "row" }, h("span", { class: "name" }, name), " ", d?.hub || o.hub?.device === name ? h("span", { class: "pill hub" }, "hub") : null),
          memory ? h("td", {}, freshness(memoryOf(name))) : null,
          h("td", {}, plugins));
      }))));
}

// ---- charts -------------------------------------------------------------------------------------------------

interface Series {
  label: string;
  cls: string;
  values: number[];
}

// A clean top for the y axis: 1, 1.5, 2, 3 or 5 times a power of ten.
function niceMax(n: number): number {
  if (n <= 0) return 1;
  const p = 10 ** Math.floor(Math.log10(n));
  return [1, 1.5, 2, 3, 5, 10].map((m) => m * p).find((v) => v >= n)!;
}

// Ticks at whole numbers only: halves when the top splits evenly, thirds when it splits by three, else just the ends.
function ticksFor(top: number): number[] {
  if (Number.isInteger(top / 2)) return [top, top / 2, 0];
  if (Number.isInteger(top / 3)) return [top, (top * 2) / 3, top / 3, 0];
  return [top, 0];
}

const shortDay = (day: string) => new Date(`${day}T12:00:00Z`).toLocaleDateString(undefined, { month: "short", day: "numeric", timeZone: "UTC" });

// Stacked columns, one per day, from a shared baseline; the whole day slot is the hover and focus target.
function columnChart(title: string, days: string[], series: Series[], unit: string): HTMLElement {
  const totals = days.map((_, i) => series.reduce((s, x) => s + x.values[i]!, 0));
  const top = niceMax(Math.max(...totals));
  const ticks = ticksFor(top);
  const tip = h("div", { class: "tip", role: "status", hidden: true });
  const show = (i: number, slot: HTMLElement) => {
    tip.replaceChildren(
      h("div", { class: "tipday" }, shortDay(days[i]!)),
      ...series.map((s) => h("div", { class: "tiprow" }, h("span", { class: `key ${s.cls}` }), h("strong", {}, num(s.values[i]!)), h("span", {}, s.label))));
    tip.hidden = false;
    const plot = slot.parentElement!;
    const x = slot.offsetLeft + slot.offsetWidth / 2;
    tip.style.left = `${Math.min(Math.max(x, 70), plot.clientWidth - 70)}px`;
  };
  const hide = () => (tip.hidden = true);
  const cols = days.map((d, i) => {
    const slot = h("div", {
      class: "slot", tabindex: 0, "aria-label": `${shortDay(d)}: ${series.map((s) => `${s.values[i]} ${s.label.toLowerCase()}`).join(", ")}`,
    }, h("div", { class: "colstack" }, ...series.filter((s) => s.values[i]! > 0).map((s) =>
      h("div", { class: `seg ${s.cls}`, style: `height:${(s.values[i]! / top) * 100}%` }))));
    slot.addEventListener("pointerenter", () => show(i, slot));
    slot.addEventListener("focus", () => show(i, slot));
    slot.addEventListener("pointerleave", hide);
    slot.addEventListener("blur", hide);
    return slot;
  });
  const at = (t: number) => `top:${(1 - t / top) * 100}%`;
  const labelAt = (i: number) => i === 0 || i === days.length - 1 || i === Math.floor((days.length - 1) / 2);
  const sum = (s: Series) => s.values.reduce((a, b) => a + b, 0);
  return h("section", { class: "panel chart" },
    h("div", { class: "charthead" },
      h("h3", { class: "charttitle" }, title, h("span", { class: "muted" }, ` (${days.length} d)`)),
      h("div", { class: "legend" }, ...series.map((s) => h("span", {}, h("span", { class: `swatch ${s.cls}` }), `${s.label} (${num(sum(s))})`)))),
    !totals.some((t) => t > 0) ? h("p", { class: "muted empty" }, `No ${unit} in ${days.length} days.`) : h("div", { class: "plotwrap" },
      h("div", { class: "yaxis", "aria-hidden": "true" }, ...ticks.map((t) => h("span", { style: at(t) }, num(t)))),
      h("div", { class: "plot" }, ...ticks.map((t) => h("div", { class: "grid", style: at(t) })), ...cols, tip),
      h("div", { class: "xaxis", "aria-hidden": "true" }, ...days.map((d, i) => h("span", {}, labelAt(i) ? shortDay(d) : "")))),
    // The day-by-day numbers for screen readers; sighted readers get them from the bars' hover.
    // Safari does not clip a table's caption, so the hiding goes on a wrapper.
    h("div", { class: "sr" }, h("table", {},
      h("caption", {}, `${title}, by day`),
      h("tr", {}, h("th", { scope: "col" }, "Day"), ...series.map((s) => h("th", { scope: "col" }, s.label))),
      ...days.map((d, i) => h("tr", {}, h("th", { scope: "row" }, shortDay(d)), ...series.map((s) => h("td", {}, String(s.values[i]))))))));
}

function trendsSection(): HTMLElement {
  const t = need("trends");
  // The placeholder holds the charts' height, so the sections below do not jump when the data lands.
  if (!t) return h("div", { class: "charts" }, h("p", { class: `chartwait ${failed.trends ? "error" : "muted"}` }, failed.trends ?? "Loading…"));
  return h("div", { class: "charts" },
    columnChart("Hub sync runs", t.days, [
      { label: "Succeeded", cls: "s1", values: t.sync.map((d) => d.ok) },
      { label: "Failed", cls: "bad", values: t.sync.map((d) => d.failed) },
      { label: "Push refused", cls: "amber", values: t.sync.map((d) => d.pushRefused) },
    ], "sync runs"),
    columnChart("Memory sync", t.days, [
      { label: "Commits", cls: "s1", values: t.memory.map((d) => d.commits) },
      { label: "Failed passes", cls: "bad", values: t.memory.map((d) => d.failed) },
      { label: "Conflict copies", cls: "amber", values: t.memory.map((d) => d.conflicts) },
    ], "memory activity"));
}

// Read-only: settling a conflict copy means reading the two versions, and their names and contents stay on the hub.
// The figures above carry the last push and the conflict count, and Needs you says how to settle them.
function memorySection(): HTMLElement {
  const m = need("memory");
  const STORE_STATE = { ok: "syncing", off: "off", skipped: "skipped" } as const;
  return h("section", { class: "panel section" },
    h("div", { class: "sectionhead" }, h("div", { class: "title" }, h("h2", {}, "Memory"))),
    failed.memory ? h("p", { class: "error" }, failed.memory)
    : !m ? h("p", { class: "muted" }, "Loading…")
    : !m.installed ? h("p", { class: "muted" }, `${m.why}.`)
    : h("div", {},
      h("ul", { class: "chips stores", "aria-label": "Memory stores" }, ...m.stores.map((s) => {
        // A store that syncs nothing yet reads muted, so green means memory is moving.
        const tone = s.state === "skipped" ? "warn" : s.state === "ok" && s.folders ? "ok" : "";
        return h("li", { class: `chip2${tone ? "" : " quiet"}` },
          h("span", { class: `dot ${tone}`, "aria-hidden": "true" }),
          h("code", {}, s.id), h("span", { class: "muted" }, plural(s.folders, "folder")),
          s.state === "ok" ? h("span", { class: "sr" }, STORE_STATE.ok) : h("span", { class: "note" }, STORE_STATE[s.state]));
      })),
      h("ul", { class: "facts" },
        m.lastPull && (!m.lastPush || ago(m.lastPull) !== ago(m.lastPush)) ? h("li", {}, "Pulled ", when(m.lastPull)) : null,
        m.held ? h("li", {}, `${plural(m.held, "project")} held for other devices`) : null,
        m.unresolved ? h("li", {}, `${plural(m.unresolved, "unresolved folder")}`) : null)));
}

// One render writes a link per item and agent; rows that share a moment and a change read as one, and a failure that
// repeats reads as one row with a count.
interface Batch {
  first: LogEvent;
  items: string[];
  agents: string[];
  count: number;
}

const FAILED_MEMORY = new Set(["memory_sync_failed", "memory_central_unreachable"]);
const isFailure = (e: LogEvent) => e.event === "push_rejected" || (e.event === "memory_sync" && FAILED_MEMORY.has(e.reason_code ?? ""));
// A pass that moved commits with no failure and no conflict copy.
const isRoutine = (e: LogEvent) => e.event === "memory_sync" && !isFailure(e) && !e.fellBack;

function batches(events: LogEvent[]): Batch[] {
  const out: Batch[] = [];
  const same = (a: LogEvent, b: LogEvent) => a.event !== "commit" && b.event !== "commit" &&
    a.timestamp === b.timestamp && a.event === b.event && a.scope === b.scope && a.before === b.before && a.after === b.after && a.reason_code === b.reason_code;
  const repeat = (a: Batch, b: LogEvent) => isFailure(a.first) && isFailure(b) &&
    a.first.event === b.event && a.first.item === b.item && a.first.scope === b.scope && a.first.reason_code === b.reason_code;
  for (const e of events) {
    const last = out.at(-1);
    if (last && same(last.first, e)) {
      if (e.item && !last.items.includes(e.item)) last.items.push(e.item);
      if (e.agent && !last.agents.includes(e.agent)) last.agents.push(e.agent);
    } else if (last && repeat(last, e)) last.count++;
    else out.push({ first: e, items: e.item ? [e.item] : [], agents: e.agent ? [e.agent] : [], count: 1 });
  }
  return out;
}

const words = (s: string) => s.replace(/_/g, " ");
const cap = (s: string) => (s ? s[0]!.toUpperCase() + s.slice(1) : s);
const scopeText = (s: string | undefined) => (s ?? "").replace(/^(device|repo):/, "");

// Journal values in words: absent to linked reads Linked, linked to absent reads Removed.
function changeText(e: LogEvent): string {
  if (e.event === "push_rejected") return "Push rejected";
  const b = e.before ?? "";
  const a = e.after ?? "";
  if (!a || a === "absent") return b ? "Removed" : "";
  if (!b || b === "absent" || b === a) return cap(words(a));
  return `${cap(words(b))} → ${words(a)}`;
}

function activitySection(): HTMLElement {
  const log = need("log");
  const all = state.overview!.agents.length;
  const sorted = [...(log?.result?.events ?? [])].sort((a, b) => b.timestamp.localeCompare(a.timestamp));
  const routine = sorted.filter(isRoutine).length;
  const events = batches(state.routine ? sorted : sorted.filter((e) => !isRoutine(e)));
  const shown = events.slice(0, state.logLimit);
  const times = (b: Batch) => b.count > 1 ? h("span", { class: "times" }, ` ×${b.count}`) : null;
  // A reason that only repeats the change, as push_rejected does, adds nothing.
  const reason = (e: LogEvent) => e.reason_code && cap(words(e.reason_code)) !== changeText(e) ? h("span", { class: "muted" }, ` ${cap(words(e.reason_code))}`) : null;
  const who = (agents: string[]) => agents.includes("all") || (agents.length === all && all > 1) ? "Every agent" : agents.map(label).join(", ");
  const line = (b: Batch) => {
    const { first: e, items, agents } = b;
    if (e.event === "commit") {
      return h("tr", { class: "commitrow" }, h("td", {}, when(e.timestamp)), h("td", { colspan: 3 }, h("code", {}, (e.after ?? "").slice(0, 7)), " ", e.subject ?? ""));
    }
    if (e.event === "memory_sync") {
      return h("tr", {}, h("td", {}, when(e.timestamp)), h("td", {}, "Memory sync"), h("td", {}, scopeText(e.scope)),
        h("td", {}, `${e.pushed ?? 0} pushed, ${e.pulled ?? 0} pulled`,
          e.fellBack ? h("span", { class: "pill warn" }, plural(e.fellBack, "conflict copy", "conflict copies")) : null,
          isFailure(e) ? reason(e) : null, times(b)));
    }
    return h("tr", {}, h("td", {}, when(e.timestamp)),
      h("td", { class: "items" }, ...items.flatMap((i, n) => [n ? h("span", { class: "sep", "aria-hidden": "true" }, ", ") : null, h("code", {}, i)])),
      h("td", {}, `${who(agents)}, ${scopeText(e.scope)}`),
      h("td", {}, changeText(e), reason(e), times(b)));
  };
  const toggleRoutine = h("label", { class: "check" },
    h("input", { type: "checkbox", id: "routine-toggle", checked: state.routine, onchange: (ev: Event) => { state.routine = (ev.target as HTMLInputElement).checked; render(); } }),
    `Show routine memory passes${routine ? ` (${routine})` : ""}`);
  const rest = events.length - shown.length;
  return h("section", { class: "panel section" },
    h("div", { class: "sectionhead" }, h("div", { class: "title" }, h("h2", {}, "Recent activity")), log?.result ? toggleRoutine : null),
    failed.log ? h("p", { class: "error" }, failed.log)
    : !log ? h("p", { class: "muted" }, "Loading…")
    : !events.length ? h("p", { class: "muted" }, routine ? "Only routine memory passes." : "No activity yet.")
    : h("div", {},
      h("div", { class: "scroll" }, h("table", { class: "activity" },
        h("tr", {}, ...[["When", "c-when"], ["Item", "c-item"], ["Agent, scope", "c-who"], ["Change", "c-change"]].map(([t, c]) => h("th", { scope: "col", class: c }, t))),
        ...shown.map(line))),
      rest > 0
        ? h("button", { id: "log-more", class: "linkbtn more", onclick: () => { state.logLimit += 25; render(); } }, `Show ${Math.min(25, rest)} more`)
        : null));
}

const healthView = () => h("div", { class: "stack" }, tilesSection(), trendsSection(), needsSection(),
  h("div", { class: "pair" }, devicesSection(), memorySection()), activitySection());

// ---- shell --------------------------------------------------------------------------------------------------

// Needs you sits below the charts, so the chip moves focus past them to it.
function openNeeds() {
  go("health");
  const panel = document.getElementById("needs");
  if (!panel) return;
  panel.focus({ preventScroll: true });
  // A sticky header covers the top of the page, so stop below it rather than under it; a static one scrolls away.
  const header = document.querySelector("header");
  const offset = header && getComputedStyle(header).position === "sticky" ? header.offsetHeight : 0;
  window.scrollTo({ top: panel.getBoundingClientRect().top + window.scrollY - offset - 12 });
}

function healthChip(): HTMLElement {
  const { pending: loading, failure, items } = needsItems();
  const n = items.length;
  const [cls, text] = failure ? ["error", "Status failed"] : n ? ["warn", `${n} need${n === 1 ? "s" : ""} you`] : loading ? ["", "Checking…"] : ["quiet", "Healthy"];
  return h("button", { class: `chip pill ${cls}`, onclick: openNeeds, title: "Go to Needs you" }, text);
}

function loginView(): HTMLElement {
  const input = h("input", { type: "password", placeholder: "Dashboard token", "aria-label": "Dashboard token", autocomplete: "off", autofocus: true }) as HTMLInputElement;
  return h("form", {
    class: "panel login",
    onsubmit: (e: Event) => {
      e.preventDefault();
      if (!input.value.trim()) return;
      state.token = input.value.trim();
      state.authError = "";
      store.set("agentcfg-token", state.token);
      boot();
    },
  },
  h("h1", {}, "agentcfg"),
  state.authError ? h("p", { class: "error", role: "alert" }, state.authError) : null,
  h("p", { class: "muted" }, "Enter the dashboard token. ", h("code", { class: "nowrap" }, "agentcfg ui --print"), " on the hub prints a link with it."),
  input, h("button", { class: "btn primary" }, "Open dashboard"));
}

const VIEWS: Record<Tab, () => HTMLElement> = { reach: reachView, sources: sourcesView, health: healthView };

function render() {
  const app = document.getElementById("app")!;
  if (!state.token) return app.replaceChildren(loginView());
  const o = state.overview;
  if (!o) return app.replaceChildren(state.notice ? h("main", {}, noticeView(state.notice)) : h("p", { class: "empty" }, "Loading…"));
  const elsewhere = o.hub && o.hub.device !== o.device ? o.hub : null;
  const header = h("header", {},
    h("div", { class: "brand" },
      h("span", { class: "logo" }, "agentcfg"),
      h("span", { class: "where" }, o.hub?.device === o.device ? `${o.device} · hub` : o.device),
      elsewhere ? h("a", { class: "pill", href: `${elsewhere.url}/`, title: `Changes made here stay on ${o.device} until it syncs` }, `Hub: ${elsewhere.device}`) : null),
    h("nav", { class: "tabs", "aria-label": "Views" },
      ...TABS.map(([id, text]) => h("button", { "aria-current": state.tab === id ? "page" : false, onclick: () => { state.focusNext = ""; go(id); } }, text))),
    h("div", { class: "status" }, healthChip(),
      h("button", { class: "btn", disabled: state.busy, onclick: sync }, state.busy ? "Working…" : "Sync now")));
  // A re-render replaces every element, so focus on an element with an id moves to its replacement.
  const focused = document.activeElement?.id;
  app.replaceChildren(header, h("main", { class: `view-${state.tab}${state.busy ? " busy" : ""}`, "aria-busy": state.busy ? "true" : false },
    state.notice ? noticeView(state.notice) : null, VIEWS[state.tab]()));
  if (focused) document.getElementById(focused)?.focus({ preventScroll: true });
  const next = state.focusNext && document.getElementById(state.focusNext);
  if (next) {
    state.focusNext = "";
    next.focus();
  }
}

function boot() {
  void work(refresh);
}

// ---- design system picker (prototype) -------------------------------------------------------------------------

// Sets html[data-ds] from ?ds=, then the saved choice, then the first system. Wiring follows the prototype picker spec,
// except that the choice lives in ?ds=<name> and localStorage and switching restyles in place instead of re-mounting.
function designPicker() {
  const picker = document.querySelector<HTMLElement>(".proto-picker");
  if (!picker) return;
  const highlight = picker.querySelector<HTMLElement>(".proto-picker-highlight")!;
  const items = [...picker.querySelectorAll<HTMLButtonElement>(".proto-picker-item:not(.proto-picker-replay)")];
  const names = items.map((el) => el.dataset.ds ?? "");
  let current = 0;

  function moveHighlight() {
    const el = items[current]!;
    highlight.style.width = `${el.offsetWidth}px`;
    highlight.style.transform = `translateX(${el.offsetLeft}px)`;
  }

  function setActive(i: number) {
    if (i < 0 || i >= items.length) return;
    current = i;
    items.forEach((el, j) => {
      el.toggleAttribute("data-active", j === i);
      if (j === i) el.setAttribute("aria-current", "true");
      else el.removeAttribute("aria-current");
    });
    moveHighlight();
    document.documentElement.dataset.ds = names[i];
    store.set("agentcfg-ds", names[i]!);
    const url = new URL(location.href);
    url.searchParams.set("ds", names[i]!);
    history.replaceState(null, "", url);
  }

  items.forEach((el, i) => el.addEventListener("click", () => setActive(i)));
  window.addEventListener("resize", moveHighlight);
  document.addEventListener("keydown", (e) => {
    const t = e.target as HTMLElement;
    if (/^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName) || t.isContentEditable) return;
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    const n = parseInt(e.key, 10);
    if (n >= 1 && n <= items.length) setActive(n - 1);
    else if (e.key === "ArrowRight") setActive((current + 1) % items.length);
    else if (e.key === "ArrowLeft") setActive((current - 1 + items.length) % items.length);
  });

  const asked = [new URLSearchParams(location.search).get("ds"), store.get("agentcfg-ds")].map((n) => names.indexOf(n ?? "")).find((i) => i >= 0);
  setActive(asked ?? 0);
  // Enable the slide only after first paint, so load doesn't animate.
  requestAnimationFrame(() => requestAnimationFrame(() => picker.setAttribute("data-ready", "")));
}

designPicker();

const fromHash = /(?:^#|&)token=([^&]+)/.exec(location.hash);
if (fromHash) {
  store.set("agentcfg-token", decodeURIComponent(fromHash[1]!));
  history.replaceState(null, "", location.pathname + location.search);
}
state.token = store.get("agentcfg-token") ?? "";
try {
  state.opened = JSON.parse(store.get("agentcfg-opened") ?? "[]") as Opened[];
} catch {
  state.opened = [];
}
if (state.token) boot();
else render();
