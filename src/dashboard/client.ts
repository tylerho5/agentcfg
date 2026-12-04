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
  logLimit: 50,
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

function fold(id: string, summary: Child | Child[], ...body: Child[]): HTMLElement {
  const d = h("details", { open: state.folds.has(id) }, h("summary", {}, ...[summary].flat()), ...body) as HTMLDetailsElement;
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
    throw new Error(`Could not reach the dashboard at ${location.host}. Check that agentcfg serve is still running on ${hub}.`);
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
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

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
      if (e instanceof Unauthorized) signOut("The hub did not accept the saved token. Enter the current one.");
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
    if (e instanceof Unauthorized) signOut("The hub did not accept the saved token. Enter the current one.");
    else state.notice = { title: "That did not go through", tone: "error", message: message(e) };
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
  if (r.pushed) return h("p", { class: "commit" }, "Committed ", sha, " and pushed. Other devices take it at their next sync.");
  if (r.pushed === false) return h("p", { class: "commit" }, "Committed ", sha, ". It is not pushed yet; the next sync retries.");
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
    h("h2", {}, "Confirm this change"),
    changed ? h("p", { class: "notice attn", role: "status" }, "The plan changed since you last looked. Review it again.") : null,
    h("p", { class: "muted" }, h("code", {}, `agentcfg ${o.argv.join(" ")}`), ` makes ${plural(r.effect.length, "change")}. Your policy, skills repo and agent config stay as they are until you apply it.`),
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
      state.notice = { title, tone: "ok", message: "Cancelled. Your policy, skills repo and agent config are unchanged" };
      return;
    }
    try {
      o = await run(o.confirm, o.plan);
    } catch (e) {
      if (!(e instanceof PlanChanged)) throw e;
      o = e.outcome;
      changed = true;
      if (!(o.confirm && o.plan && o.result)) {
        state.notice = { title, tone: "attn", message: "The plan changed since you reviewed it, so nothing was applied. Run the change again", outcome: o };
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
    state.notice = { title: row.item, tone: "attn", message: `Read-only here: ${locked.reason}` };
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
  const body = h("div", { class: "result" }, h("p", { class: "muted" }, "Explaining…"));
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
          return h("tr", {}, h("td", {}, label(e.agent)), h("td", {}, c ? cellChip(c) : "–"), h("td", {}, e.after));
        }))),
      h("h3", {}, "Why"), h("ul", {}, ...o.result.unchanged.map((u) => h("li", {}, u.reason))),
      ...(readOnly.length
        ? [h("h3", {}, "Read-only here"), h("ul", {}, ...readOnly.map(([a, c]) => h("li", {}, `${label(a)}: ${c.readOnly!.reason}`)))]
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
const cellChip = (c: Cell) => h("span", { class: `cell static ${cellClass(c.state)}` }, GLYPH[c.state]);

function cellButton(row: Row, agent: string): HTMLElement {
  const c = row.cells[agent]!;
  const mark = c.tracked ? "T" : c.readOnly && c.state !== "plugin" && c.state !== "n/a" ? "R" : "";
  const title = [
    `${row.item} for ${label(agent)}: ${c.state === "observed" ? "on, as installed (no entry)" : c.state}`,
    c.readOnly ? `Read-only: ${c.readOnly.reason}` : c.ships ? "The repo ships this item; click cycles on, repo, off" : "Click to toggle",
  ].join("\n");
  return h("button", {
    class: `cell ${cellClass(c.state)}`, title, "aria-label": title, "aria-disabled": c.readOnly ? "true" : false,
    onclick: () => toggle(row, [agent]),
  }, GLYPH[c.state], mark ? h("span", { class: "mark", "aria-hidden": "true" }, mark) : null);
}

const GROUPS: [Row["group"], string][] = [["plugin", "Plugins and sources"], ["mcp", "MCP servers"], ["skill", "Skills"]];

function gridView(): HTMLElement {
  const o = state.overview!;
  const g = state.grid;
  const p = g?.project ?? state.project!;
  const rows = (g?.rows ?? []).filter((r) => r.item.toLowerCase().includes(state.filter.toLowerCase()));
  const shown = g?.device ?? state.device;
  const viewOnly = shown !== o.device;
  const body: HTMLElement[] = [];
  for (const [group, title] of GROUPS) {
    const in_ = rows.filter((r) => r.group === group);
    if (!in_.length) continue;
    body.push(h("tr", { class: "group" }, h("th", { colspan: o.agents.length + 2, scope: "colgroup" }, title)));
    for (const r of in_) {
      body.push(h("tr", {},
        h("th", { class: "item", scope: "row" }, h("button", { title: `Explain ${r.item}`, onclick: () => explain(r) }, r.item)),
        ...o.agents.map((a) => h("td", {}, cellButton(r, a.id))),
        h("td", { class: "rowall" }, viewOnly ? null : h("button", { class: "allbtn", title: `Toggle ${r.item} for every agent`, onclick: () => toggle(r, o.agents.map((a) => a.id)) }, "All"))));
    }
  }
  const filter = h("input", { type: "search", placeholder: "Filter items", value: state.filter, "aria-label": "Filter items" }) as HTMLInputElement;
  filter.addEventListener("input", () => {
    state.filter = filter.value;
    const at = filter.selectionStart;
    render();
    const again = document.querySelector<HTMLInputElement>(".gridhead input[type=search]");
    again?.focus();
    again?.setSelectionRange(at, at);
  });
  // Another device's column is only worth a control when there is another device to show.
  const device = o.devices.length > 1
    ? h("select", { "aria-label": "Show the inventory of", onchange: (e: Event) => reselect(state.project, (e.target as HTMLSelectElement).value) },
      ...o.devices.map((d) => h("option", { value: d, selected: d === shown }, d === o.device ? `${d} (this hub)` : `${d} (view only)`)))
    : null;
  return h("section", { class: "panel grid" },
    h("div", { class: "gridhead" },
      h("div", { class: "title" }, h("h2", {}, p.identity ? p.name : "User scope"), h("div", { class: "id" }, p.identity ?? "Every agent, outside any repo")),
      h("div", { class: "tools" }, filter, device)),
    viewOnly ? h("p", { class: "viewonly" }, `Showing what ${shown} last recorded. Cells are read-only; changes apply on ${o.device}.`) : null,
    h("div", { class: "scroll" }, g
      ? rows.length
        ? h("table", { class: "reach" },
          h("tr", {}, h("th", { scope: "col" }, "Item"), ...o.agents.map((a) => h("th", { scope: "col" }, a.label)), h("th", { scope: "col", class: "allhead" }, h("span", { class: "sr" }, "Every agent"))),
          ...body)
        : h("p", { class: "empty" }, g.rows.length ? `No item matches “${state.filter}”.` : "No managed items in this scope.")
      : h("p", { class: "empty" }, "Loading…")),
    h("div", { class: "legend" },
      ...([["on", "on"], ["off", "off"], ["repo", "repo's own copy"], ["unset", "no entry"], ["plugin", "from a plugin"], ["na", "not installed"]] as const)
        .map(([cls, text]) => h("span", {}, h("span", { class: `cell static ${cls}` }, GLYPH[cls === "na" ? "n/a" : cls]), text)),
      h("span", {}, h("span", { class: "mark" }, "R"), "read-only"),
      h("span", {}, h("span", { class: "mark" }, "T"), "set by a tracked project file")),
    viewOnly ? null : h("p", { class: "note" }, o.note));
}

function reachView(): HTMLElement {
  const o = state.overview!;
  const list = [...o.projects, ...state.opened.filter((x) => !o.projects.some((p) => sameProject(p, x)))];
  const input = h("input", { placeholder: "Checkout path", "aria-label": "Open a checkout by its path on the hub" }) as HTMLInputElement;
  const current = (p: Project) => !!state.project && (p.identity === null ? state.project.identity === null : sameProject(state.project, p));
  return h("div", { class: "layout" },
    h("nav", { class: "panel projects", "aria-label": "Scopes" },
      h("ul", {}, ...list.map((p) => h("li", {}, h("button", {
        "aria-current": current(p) ? "true" : false, title: p.identity ?? "Every agent, outside any repo", onclick: () => selectProject(p),
      }, p.identity ? p.name : "User scope")))),
      h("form", { onsubmit: (e: Event) => { e.preventDefault(); if (input.value.trim()) openPath(input.value.trim()); } },
        input, h("button", { class: "btn" }, "Open"))),
    gridView());
}

// ---- sources ------------------------------------------------------------------------------------------------

// Colors added and removed lines; hunk headers stay muted.
function patchView(patch: string): HTMLElement {
  if (!patch) return h("pre", { class: "patch" }, "(no textual change)");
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

function sourceCard(s: SourceView): HTMLElement {
  const diff = state.diffs[s.alias];
  const behind = s.behind === null
    ? h("span", { class: "pill" }, "not fetched")
    : s.behind
      ? h("span", { class: "pill planned" }, `${s.behind} behind`)
      : h("span", { class: "pill applied" }, "up to date");
  const button = (text: string, argv: string[], extra: Record<string, unknown> = {}) =>
    h("button", { class: "btn", disabled: state.busy, onclick: () => sourceRun(s.alias, argv), ...extra }, text);
  const modes = Object.entries(s.modes).filter(([, m]) => m !== "flat");
  const row = (k: string, v: Child) => [h("dt", {}, k), h("dd", {}, v)];
  return h("section", { class: "panel source" },
    h("div", { class: "sourcehead" },
      h("div", { class: "title" },
        h("h2", {}, h("code", {}, `source:${s.alias}`)),
        h("div", { class: "pills" },
          behind,
          h("span", { class: "pill" }, s.follow ? `follows ${s.ref}` : `pinned on ${s.ref}`),
          h("span", { class: "pill", title: s.pin }, h("code", {}, s.pin.slice(0, 7))),
          h("span", { class: `pill ${s.reach === "off" ? "refused" : ""}` }, s.reach === "on" ? "on everywhere" : s.reach === "off" ? "off" : "on for some"))),
      h("div", { class: "sourceactions" },
        h("button", { class: "btn", disabled: state.busy, onclick: () => checkUpstream(s.alias), title: `Fetch ${s.ref} and list what changed since the pin` }, "Check upstream"),
        button(s.behind ? `Update to ${s.ref}` : "Update pin", ["update", s.alias], {
          class: `btn${s.behind ? " primary" : ""}`,
          title: s.follow ? "Move the pin to the head now instead of at the next sync" : `Move the pin to the head of ${s.ref}`,
        }),
        button(s.follow ? "Stop following" : `Follow ${s.ref}`, ["update", s.alias, s.follow ? "--no-follow" : "--follow"]),
        s.reach === "on" ? null : button(s.reach === "some" ? "On everywhere" : "Turn on", ["on", s.alias]),
        s.reach === "off" ? null : button("Turn off", ["off", s.alias]))),
    h("dl", { class: "kv" },
      ...row("Repository", h("code", {}, s.repo)),
      ...row("Skills", s.skills
        ? `${s.skills.length} in ${s.skillsPath || "the repo root"}${s.pick ? `, taking only ${s.pick.join(", ")}` : ""}`
        : "Not fetched on this hub yet"),
      ...(s.changedSkills.length ? row("Changed upstream", s.changedSkills.join(", ")) : []),
      ...(s.exclude.length ? row("Left out", s.exclude.join(", ")) : []),
      ...(modes.length ? row("Native for", modes.map(([a]) => label(a)).join(", ")) : [])),
    diff === "checking" ? h("p", { class: "diff muted" }, `Fetching ${s.ref}…`) : diff ? diffView(s.alias, diff) : null);
}

function sourcesView(): HTMLElement {
  const sources = need("sources");
  if (!sources) return failed.sources ? h("p", { class: "empty error" }, failed.sources) : h("p", { class: "empty" }, "Loading…");
  if (!sources.length) {
    return h("section", { class: "panel section" }, h("h2", {}, "No upstream sources"),
      h("p", { class: "muted" }, "A source pins another repo's skills. Add one on the hub with ", h("code", {}, "agentcfg source add <alias> <repo-url>"), "."));
  }
  return h("div", { class: "stack" },
    h("p", { class: "lede" }, `Behind counts come from the last fetch on ${state.overview!.device}. Check upstream fetches and shows the patch of each changed skill.`),
    ...sources.map(sourceCard));
}

// ---- health -------------------------------------------------------------------------------------------------

function ago(iso: string): string {
  const s = Math.max(0, (Date.now() - new Date(iso).getTime()) / 1000);
  if (s < 90) return "just now";
  if (s < 5400) return `${Math.round(s / 60)} min ago`;
  if (s < 129600) return `${Math.round(s / 3600)} h ago`;
  return `${Math.round(s / 86400)} d ago`;
}

const when = (iso: string) => h("time", { datetime: iso, title: new Date(iso).toLocaleString() }, ago(iso));

// Everything that needs a person, from the hub's status and from memory sync, in one list.
function needsItems(): { pending: boolean; failure: string | null; items: string[] } {
  const status = need("status");
  const memory = need("memory");
  const r = status?.result;
  const items = [
    ...(r ? [...new Set(r.needs_you.map((n) => n.action))] : []),
    ...(memory?.needs ?? []).map((n) => `${n.text}.`),
  ];
  const failure = failed.status ?? (status && !r ? status.error ?? "Status failed" : null) ?? failed.memory ?? null;
  return { pending: !status || !memory, failure, items };
}

function needsSection(): HTMLElement {
  const o = state.overview!;
  const { pending: loading, failure, items } = needsItems();
  const r = need("status")?.result;
  const notes = r?.unchanged.filter((u) => u.reason_code !== "in_sync") ?? [];
  const inSync = r?.unchanged.find((u) => u.reason_code === "in_sync");
  const checking = pending.has("status") || pending.has("memory");
  return h("section", { class: "panel section", id: "needs", tabindex: -1, "aria-label": "Needs you" },
    h("div", { class: "sectionhead" },
      h("div", { class: "title" }, h("h2", {}, items.length ? "Needs you" : `${o.device} is healthy`),
        h("p", { class: "muted" }, "From agentcfg status and memory status on the hub.")),
      h("div", { class: "sourceactions" },
        h("button", { class: "btn", disabled: state.busy || checking, onclick: () => { invalidate("status", "memory", "trends"); render(); } }, checking ? "Checking…" : "Check again"))),
    failure ? h("p", { class: "error" }, failure) : null,
    items.length ? h("ul", { class: "needs" }, ...items.map((a) => h("li", {}, a)))
    : loading ? h("p", { class: "muted" }, "Checking…")
    : h("p", { class: "healthy" }, inSync ? `${inSync.reason}. Memory sync has nothing waiting.` : "Nothing needs you."),
    notes.length ? h("ul", { class: "muted notes" }, ...notes.map((u) => h("li", {}, `${u.reason}.`))) : null);
}

const tile = (labelText: string, value: Child, sub: Child, tone = "") =>
  h("div", { class: `panel tile ${tone}` }, h("div", { class: "tilelabel" }, labelText), h("div", { class: "tilevalue" }, value), h("div", { class: "tilesub" }, sub));

// Three answers before any detail: is the hub's sync loop running, is memory moving, is anything waiting on you.
function tilesSection(): HTMLElement {
  const t = need("trends");
  const m = need("memory");
  const lastOk = t?.totals.lastOkSync;
  const stale = (iso: string | null | undefined) => !iso || Date.now() - Date.parse(iso) > 86_400_000;
  const failures = t ? t.totals.syncFailed : 0;
  const conflicts = m ? m.conflicts.memory + m.conflicts.instructions : 0;
  const collided = t ? t.totals.merges + t.totals.conflictCopies : 0;
  return h("div", { class: "tiles" },
    tile("Last good hub sync", t ? (lastOk ? ago(lastOk) : "Never") : "…",
      t ? `${failures ? `${plural(failures, "failed run")} of ${t.totals.syncRuns}` : `${plural(t.totals.syncRuns, "run")}, none failed`} in ${t.days.length} days` : "",
      t && stale(lastOk) ? "warn" : ""),
    tile("Memory last pushed", m ? (!m.installed ? "Not set up" : m.lastPush ? ago(m.lastPush) : "Never") : "…",
      m ? (!m.installed ? "No memory repo on the hub" : m.watcher ? "The watcher syncs memory on change" : "Watcher off: syncs only on demand") : "",
      m && m.installed && (stale(m.lastPush) || !m.watcher) ? "warn" : ""),
    tile("Conflict copies waiting", m ? String(conflicts) : "…",
      t && collided ? `${t.totals.conflictCopies} of ${plural(collided, "colliding edit")} in ${t.days.length} days needed a person` : m ? "No colliding edits recorded" : "",
      conflicts ? "warn" : ""));
}

// One row per device with the times the repos record. None of them says a device has applied the hub's latest change:
// only the hub's own journal records sync runs, and no record holds the revision another device applied.
function devicesSection(): HTMLElement {
  const ds = need("devices");
  const m = need("memory");
  const t = need("trends");
  const o = state.overview!;
  const memoryOf = (d: string) => m?.devices.find((x) => x.device === d)?.lastCommit ?? null;
  const freshness = (iso: string | null, never: string) => iso
    ? h("span", { class: "when" }, when(iso))
    : h("span", { class: "muted" }, never);
  const caughtUp = (name: string) => name === o.device
    ? (t?.totals.lastOkSync ? h("span", { class: "when" }, "Last good sync ", when(t.totals.lastOkSync)) : h("span", { class: "muted" }, t ? "No good sync recorded" : "…"))
    : h("span", { class: "muted", title: "No record shows the revision this device applied or when it last synced successfully" }, "Unknown");
  const names = [...new Set([...(ds ?? []).map((d) => d.device), ...(m?.devices ?? []).map((d) => d.device)])];
  return h("section", { class: "panel section" },
    h("div", { class: "sectionhead" }, h("div", { class: "title" }, h("h2", {}, "Devices"),
      h("p", { class: "muted" }, `Whether another device has taken a change is not recorded, so it shows as unknown. Config changed is when its inventory last differed; it does not move while nothing changes. Last memory commit is when a memory pass last committed there, before it pushed. Only ${o.device}'s own sync runs are journaled.`))),
    failed.devices ? h("p", { class: "error" }, failed.devices)
    : !ds ? h("p", { class: "muted" }, "Loading…")
    : h("div", { class: "scroll" }, h("table", { class: "devicetable" },
      h("tr", {}, ...["Device", "Config changed", "Last memory commit", "Caught up with the hub", "Plugins"].map((t) => h("th", { scope: "col" }, t))),
      ...names.map((name) => {
        const d = ds.find((x) => x.device === name);
        const agents = [...new Set((d?.plugins ?? []).map((p) => p.agent))];
        const plugins = d && (agents.length || d.external.length)
          ? fold(`device-${name}`, plural(d.plugins.length, "plugin"),
            ...agents.map((a) => h("div", { class: "group" }, h("h3", {}, label(a)),
              h("ul", {}, ...d.plugins.filter((p) => p.agent === a).map((p) => h("li", {}, h("code", {}, p.id), ` ${p.scope}${p.enabled ? "" : ", disabled"}`))))),
            d.external.length ? h("div", { class: "group" }, h("h3", {}, "Connectors and team skills"), h("ul", {}, ...d.external.map((x) => h("li", {}, h("code", {}, x))))) : null)
          : h("span", { class: "muted" }, "None recorded");
        return h("tr", {},
          h("th", { scope: "row" }, h("span", { class: "name" }, name), " ", d?.hub || o.hub?.device === name ? h("span", { class: "pill hub" }, "hub") : null),
          // A device writes a record only once it has a plugin or connector to record.
          h("td", {}, freshness(d?.observedAt || null, "No record yet")),
          h("td", {}, m?.installed ? freshness(memoryOf(name), "None") : h("span", { class: "muted" }, "–")),
          h("td", {}, caughtUp(name)),
          h("td", {}, plugins));
      }))));
}

// ---- charts -------------------------------------------------------------------------------------------------

interface Series {
  label: string;
  cls: string;
  values: number[];
}

// A clean top for the y axis: 1, 2 or 5 times a power of ten.
function niceMax(n: number): number {
  if (n <= 0) return 1;
  const p = 10 ** Math.floor(Math.log10(n));
  return [1, 2, 5, 10].map((m) => m * p).find((v) => v >= n)!;
}

const shortDay = (day: string) => new Date(`${day}T12:00:00Z`).toLocaleDateString(undefined, { month: "short", day: "numeric", timeZone: "UTC" });

// Stacked columns, one per day, from a shared baseline; the whole day slot is the hover and focus target.
function columnChart(title: string, sub: string, days: string[], series: Series[], unit: string): HTMLElement {
  const totals = days.map((_, i) => series.reduce((s, x) => s + x.values[i]!, 0));
  const top = niceMax(Math.max(...totals));
  const tip = h("div", { class: "tip", role: "status", hidden: true });
  const show = (i: number, slot: HTMLElement) => {
    tip.replaceChildren(
      h("div", { class: "tipday" }, shortDay(days[i]!)),
      ...series.map((s) => h("div", { class: "tiprow" }, h("span", { class: `key ${s.cls}` }), h("strong", {}, String(s.values[i])), h("span", {}, s.label))));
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
  const ticks = [top, top / 2, 0];
  const labelAt = (i: number) => i === 0 || i === days.length - 1 || i === Math.floor((days.length - 1) / 2);
  return h("section", { class: "panel chart" },
    h("h3", { class: "charttitle" }, title),
    h("p", { class: "muted chartsub" }, sub),
    series.length > 1 ? h("div", { class: "legend" }, ...series.map((s) => h("span", {}, h("span", { class: `swatch ${s.cls}` }), s.label))) : null,
    !totals.some((t) => t > 0) ? h("p", { class: "muted empty" }, `No ${unit} recorded in these ${days.length} days.`) : h("div", { class: "plotwrap" },
      h("div", { class: "yaxis", "aria-hidden": "true" }, ...ticks.map((t) => h("span", {}, String(t)))),
      h("div", { class: "plot" }, ...ticks.map((_, i) => h("div", { class: "grid", style: `top:${(i / (ticks.length - 1)) * 100}%` })), ...cols, tip),
      h("div", { class: "xaxis", "aria-hidden": "true" }, ...days.map((d, i) => h("span", {}, labelAt(i) ? shortDay(d) : "")))),
    fold(`table-${title}`, "Table",
      h("div", { class: "scroll" }, h("table", {},
        h("tr", {}, h("th", { scope: "col" }, "Day"), ...series.map((s) => h("th", { scope: "col" }, s.label))),
        ...days.map((d, i) => h("tr", {}, h("td", {}, shortDay(d)), ...series.map((s) => h("td", {}, String(s.values[i])))))))));
}

function trendsSection(): HTMLElement {
  const t = need("trends");
  if (!t) return h("p", { class: "muted" }, failed.trends ?? "Loading history…");
  const refused = t.totals.pushesRefused ? `. ${plural(t.totals.pushesRefused, "push", "pushes")} was refused by the remote` : "";
  return h("div", { class: "charts" },
    columnChart("Hub sync runs per day", `${plural(t.totals.syncRuns, "run")}, ${t.totals.syncFailed} did not finish cleanly${refused}. A run fails when its pull, commit or render fails, when its push is refused, or when the policy could not be read or is invalid. Every refused push is also counted in its own series. A day with no runs means the hub's sync loop did not run.`,
      t.days, [
        { label: "Succeeded", cls: "s1", values: t.sync.map((d) => d.ok) },
        { label: "Failed", cls: "bad", values: t.sync.map((d) => d.failed) },
        { label: "Push refused", cls: "amber", values: t.sync.map((d) => d.pushRefused) },
      ], "sync runs"),
    columnChart("Memory commits synced per day", `${plural(t.totals.memoryCommits, "commit")} pushed or pulled in ${plural(t.totals.memoryActivePasses, "pass", "passes")} that moved something, ${plural(t.totals.conflictCopies, "conflict copy", "conflict copies")}, ${t.totals.memoryFailed} failed. Passes that found nothing to do are not recorded.`,
      t.days, [{ label: "Commits", cls: "s1", values: t.memory.map((d) => d.commits) }], "memory commits"));
}

// Read-only: settling a conflict copy means reading the two versions, and their names and contents stay on the hub.
function memorySection(): HTMLElement {
  const m = need("memory");
  const o = state.overview!;
  const row = (k: string, v: Child) => [h("dt", {}, k), h("dd", {}, v)];
  return h("section", { class: "panel section" },
    h("div", { class: "sectionhead" }, h("div", { class: "title" }, h("h2", {}, "Memory stores"),
      h("p", { class: "muted" }, `Read-only here. File names and contents stay on ${o.device}; settle conflict copies there with agentcfg memory conflicts list and resolve.`))),
    failed.memory ? h("p", { class: "error" }, failed.memory)
    : !m ? h("p", { class: "muted" }, "Loading…")
    : !m.installed ? h("p", { class: "muted" }, `${m.why}.`)
    : h("div", {},
      h("ul", { class: "stores" }, ...m.stores.map((s) => h("li", {},
        h("code", {}, s.id),
        h("span", { class: `pill ${s.state === "ok" ? "applied" : s.state === "skipped" ? "warn" : ""}` }, s.state === "ok" ? "syncing" : s.state === "off" ? "off" : "skipped"),
        h("span", { class: "muted" }, plural(s.folders, "folder"))))),
      h("dl", { class: "kv" },
        ...row("Last pull", m.lastPull ? when(m.lastPull) : "Never"),
        ...row("Last push", m.lastPush ? when(m.lastPush) : "Never"),
        ...row("Held for other devices", plural(m.held, "project")),
        ...row("Unresolved folders", String(m.unresolved)),
        ...row("Conflict copies", `${m.conflicts.memory} memory, ${m.conflicts.instructions} instruction ${m.conflicts.instructions === 1 ? "file" : "files"}`))));
}

// One render writes a link per item and agent; rows that share a moment and a change read as one.
interface Batch {
  first: LogEvent;
  items: string[];
  agents: string[];
}

function batches(events: LogEvent[]): Batch[] {
  const out: Batch[] = [];
  const same = (a: LogEvent, b: LogEvent) => a.event !== "commit" && b.event !== "commit" &&
    a.timestamp === b.timestamp && a.event === b.event && a.scope === b.scope && a.before === b.before && a.after === b.after && a.reason_code === b.reason_code;
  for (const e of events) {
    const last = out.at(-1);
    if (last && same(last.first, e)) {
      if (e.item && !last.items.includes(e.item)) last.items.push(e.item);
      if (e.agent && !last.agents.includes(e.agent)) last.agents.push(e.agent);
    } else out.push({ first: e, items: e.item ? [e.item] : [], agents: e.agent ? [e.agent] : [] });
  }
  return out;
}

function activitySection(): HTMLElement {
  const log = need("log");
  const all = state.overview!.agents.length;
  const events = batches([...(log?.result?.events ?? [])].sort((a, b) => b.timestamp.localeCompare(a.timestamp)));
  const shown = events.slice(0, state.logLimit);
  const line = ({ first: e, items, agents }: Batch) => e.event === "commit"
    ? h("tr", { class: "commitrow" }, h("td", {}, when(e.timestamp)), h("td", { colspan: 3 }, h("code", {}, (e.after ?? "").slice(0, 7)), " ", e.subject ?? ""))
    : e.event === "memory_sync"
      ? h("tr", {}, h("td", {}, when(e.timestamp)), h("td", {}, "Memory sync"), h("td", {}, (e.scope ?? "").replace(/^device:/, "")),
        h("td", {}, `${plural(e.pushed ?? 0, "commit")} pushed, ${e.pulled ?? 0} pulled${e.fellBack ? `, ${plural(e.fellBack, "conflict copy", "conflict copies")}` : ""}`,
          e.reason_code ? h("span", { class: "muted" }, ` ${e.reason_code}`) : null))
      : h("tr", {}, h("td", {}, when(e.timestamp)),
        h("td", { class: "items" }, ...items.map((i) => h("code", {}, i))),
        h("td", {}, `${agents.length === all && all > 1 ? "Every agent" : agents.map(label).join(", ")}, ${e.scope ?? ""}`),
        h("td", {}, `${e.before ?? ""} → ${e.after ?? ""}`, e.reason_code ? h("span", { class: "muted" }, ` ${e.reason_code}`) : null));
  return h("section", { class: "panel section" },
    h("div", { class: "sectionhead" }, h("div", { class: "title" }, h("h2", {}, "Recent activity"),
      h("p", { class: "muted" }, `Policy commits, memory passes and the changes ${state.overview!.device} wrote to agent config, newest first.`))),
    failed.log ? h("p", { class: "error" }, failed.log)
    : !log ? h("p", { class: "muted" }, "Loading…")
    : !events.length ? h("p", { class: "muted" }, "Nothing recorded on this hub yet.")
    : h("div", {},
      h("div", { class: "scroll" }, h("table", { class: "activity" }, h("tr", {}, ...["When", "Item", "Agent, scope", "Change"].map((t) => h("th", { scope: "col" }, t))), ...shown.map(line))),
      events.length > shown.length
        ? h("button", { class: "btn more", onclick: () => { state.logLimit += 50; render(); } }, `Show ${Math.min(50, events.length - shown.length)} more of ${events.length - shown.length}`)
        : null));
}

const healthView = () => h("div", { class: "stack" }, tilesSection(), trendsSection(), needsSection(), devicesSection(), memorySection(), activitySection());

// ---- shell --------------------------------------------------------------------------------------------------

// Needs you sits below the charts, so the chip moves focus past them to it.
function openNeeds() {
  go("health");
  const panel = document.getElementById("needs");
  if (!panel) return;
  panel.focus({ preventScroll: true });
  // The header is sticky, so stop below it rather than under it.
  const header = document.querySelector("header")?.offsetHeight ?? 0;
  window.scrollTo({ top: panel.getBoundingClientRect().top + window.scrollY - header - 12 });
}

function healthChip(): HTMLElement {
  const { pending: loading, failure, items } = needsItems();
  const n = items.length;
  const [cls, text] = failure ? ["error", "Status failed"] : n ? ["planned", `${n} need${n === 1 ? "s" : ""} you`] : loading ? ["", "Checking…"] : ["applied", "Healthy"];
  return h("button", { class: `chip pill ${cls}`, onclick: openNeeds, title: "Open Needs you" }, text);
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
  h("p", { class: "muted" }, "Enter the hub's dashboard token. On the hub, ", h("code", { class: "nowrap" }, "agentcfg ui --print"), " prints a link that carries it."),
  input, h("button", { class: "btn primary" }, "Open the dashboard"));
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
      h("span", { class: "where" }, o.device, o.hub?.device === o.device ? h("span", { class: "pill hub" }, "hub") : null),
      elsewhere ? h("a", { class: "pill", href: `${elsewhere.url}/`, title: `The hub is ${elsewhere.device}; changes made here stay on ${o.device} until it syncs` }, `Hub: ${elsewhere.device}`) : null),
    h("nav", { class: "tabs", "aria-label": "Views" },
      ...TABS.map(([id, text]) => h("button", { "aria-current": state.tab === id ? "page" : false, onclick: () => go(id) }, text))),
    h("div", { class: "status" }, healthChip(),
      h("button", { class: "btn primary", disabled: state.busy, onclick: sync, title: "Pull, commit and push this hub's policy, then render it" }, state.busy ? "Working…" : "Sync now")));
  // A re-render replaces every element, so focus on an element with an id moves to its replacement.
  const focused = document.activeElement?.id;
  app.replaceChildren(header, h("main", { class: state.busy ? "busy" : "", "aria-busy": state.busy ? "true" : false },
    state.notice ? noticeView(state.notice) : null, VIEWS[state.tab]()));
  if (focused) document.getElementById(focused)?.focus({ preventScroll: true });
}

function boot() {
  void work(refresh);
}

const fromHash = /(?:^#|&)token=([^&]+)/.exec(location.hash);
if (fromHash) {
  store.set("agentcfg-token", decodeURIComponent(fromHash[1]!));
  history.replaceState(null, "", location.pathname);
}
state.token = store.get("agentcfg-token") ?? "";
try {
  state.opened = JSON.parse(store.get("agentcfg-opened") ?? "[]") as Opened[];
} catch {
  state.opened = [];
}
if (state.token) boot();
else render();
