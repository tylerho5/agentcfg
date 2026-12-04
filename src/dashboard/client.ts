// Runs in the browser. tsc compiles it to dist/dashboard/client.js, which the server sends as /client.js.
import type { Cell, CommandJson, DeviceView, Grid, LogEvent, Outcome, Overview, Project, Row, SourceDiffOutcome, SourceView } from "./api.js";

// Reach answers what each agent gets and changes it; Sources keeps upstream skills current; Sync shows whether the
// hub, and the devices that pull from it, have caught up.
type Tab = "reach" | "sources" | "sync";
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

const TABS: [Tab, string][] = [["reach", "Reach"], ["sources", "Sources"], ["sync", "Sync"]];

const state = {
  token: "",
  // why the token form is showing again, when a saved token stopped working
  authError: "",
  tab: "reach" as Tab,
  overview: null as Overview | null,
  project: null as Project | null,
  device: "",
  grid: null as Grid | null,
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
  if (!r.ok) throw new Error(value.error ?? `HTTP ${r.status}`);
  return value;
}

const run = (argv: string[], yes = false) => api<Outcome>("POST", "/api/run", { argv, yes });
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

// ---- data the Sources and Sync views read -------------------------------------------------------------------

// Each loads on first use and again after any write; a reload keeps showing the last value until the new one lands.
const loads = {
  status: () => run(["status"]),
  devices: () => api<DeviceView[]>("GET", "/api/devices"),
  log: () => run(["log"]),
  sources: () => api<SourceView[]>("GET", "/api/sources"),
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
  state.grid = await api<Grid>("GET", `/api/grid?project=${encodeURIComponent(key(p))}&device=${encodeURIComponent(state.device)}`);
  state.project = "opened" in p ? p : state.grid.project;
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
function confirmPlan(o: Outcome): Promise<boolean> {
  const r = o.result!;
  return dialog([
    h("h2", {}, "Confirm this change"),
    h("p", { class: "muted" }, h("code", {}, `agentcfg ${o.argv.join(" ")}`), ` makes ${plural(r.effect.length, "change")}. Nothing is written until you apply it.`),
    needsList(r, ["confirmation_required"]),
    ...entryDiff(r),
    r.effect.length ? effectTable(r) : null,
  ], (close) => [
    h("button", { class: "btn", onclick: () => close(false) }, "Cancel"),
    h("button", { class: "btn primary", onclick: () => close(true), autofocus: true }, "Apply and push"),
  ]);
}

// A toggle or a rerun: a plan that needs --yes goes through the dialog, then the same argv runs with yes.
async function settle(title: string, o: Outcome) {
  if (o.confirm && o.result) {
    if (!(await confirmPlan(o))) {
      state.notice = { title, tone: "ok", message: "Cancelled. Nothing was written" };
      return;
    }
    o = await run(o.confirm, true);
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
  store.set("agentcfg-tab", tab);
  render();
}

function selectProject(p: Project) {
  state.project = p;
  state.filter = "";
  void work(refresh);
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
  });
}

function toggle(row: Row, agents: string[]) {
  const have = agents.filter((a) => row.cells[a]?.state !== "n/a");
  const locked = (have.length ? have : agents).map((a) => row.cells[a]?.readOnly).find((r) => r);
  if (locked) {
    state.notice = { title: row.item, tone: "attn", message: `Read-only here: ${locked.reason}` };
    return render();
  }
  void work(async () => {
    const o = await api<Outcome>("POST", "/api/toggle", { project: key(state.project!), item: row.item, agents });
    await settle(`${row.item} in ${state.project!.name}`, o);
  });
}

// Opens at once and fills in, so the click answers before explain returns.
function explain(row: Row) {
  const p = state.project!;
  const repo = key(p);
  const body = h("div", { class: "result" }, h("p", { class: "muted" }, "Explaining…"));
  void dialog([h("h2", {}, h("code", {}, row.item)), h("p", { class: "muted" }, `In ${p.identity ? p.name : "user scope"} on ${state.device}`), body],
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
  const p = state.project!;
  const rows = (g?.rows ?? []).filter((r) => r.item.toLowerCase().includes(state.filter.toLowerCase()));
  const viewOnly = state.device !== o.device;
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
    ? h("select", { "aria-label": "Show the inventory of", onchange: (e: Event) => { state.device = (e.target as HTMLSelectElement).value; void work(refresh); } },
      ...o.devices.map((d) => h("option", { value: d, selected: d === state.device }, d === o.device ? `${d} (this hub)` : `${d} (view only)`)))
    : null;
  return h("section", { class: "panel grid" },
    h("div", { class: "gridhead" },
      h("div", { class: "title" }, h("h2", {}, p.identity ? p.name : "User scope"), h("div", { class: "id" }, p.identity ?? "Every agent, outside any repo")),
      h("div", { class: "tools" }, filter, device)),
    viewOnly ? h("p", { class: "viewonly" }, `Showing what ${state.device} last recorded. Cells are read-only; changes apply on ${o.device}.`) : null,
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

// ---- sync ---------------------------------------------------------------------------------------------------

function ago(iso: string): string {
  const s = Math.max(0, (Date.now() - new Date(iso).getTime()) / 1000);
  if (s < 90) return "just now";
  if (s < 5400) return `${Math.round(s / 60)} min ago`;
  if (s < 129600) return `${Math.round(s / 3600)} h ago`;
  return `${Math.round(s / 86400)} d ago`;
}

const when = (iso: string) => h("time", { datetime: iso, title: new Date(iso).toLocaleString() }, ago(iso));

function hubSection(): HTMLElement {
  const o = state.overview!;
  const status = need("status");
  const r = status?.result;
  const needs = r ? needsList(r) : null;
  const healthy = r && !r.needs_you.length;
  const notes = r?.unchanged.filter((u) => u.reason_code !== "in_sync") ?? [];
  const inSync = r?.unchanged.find((u) => u.reason_code === "in_sync");
  return h("section", { class: "panel section" },
    h("div", { class: "sectionhead" },
      h("div", { class: "title" }, h("h2", {}, `Health of ${o.device}`),
        h("p", { class: "muted" }, "Sync now pulls other devices' changes, commits this hub's, pushes them and renders agent config.")),
      h("div", { class: "sourceactions" },
        h("button", { class: "btn", disabled: state.busy || pending.has("status"), onclick: () => { invalidate("status"); render(); } }, pending.has("status") ? "Checking…" : "Check again"))),
    failed.status ? h("p", { class: "error" }, failed.status)
    : !r ? h("p", { class: "muted" }, status ? status.error ?? "Status failed." : "Checking…")
    : healthy ? h("p", { class: "healthy" }, inSync ? `${inSync.reason}.` : "Nothing needs you.")
    : h("div", {}, h("h3", {}, "Needs you"), needs),
    notes.length ? h("ul", { class: "muted notes" }, ...notes.map((u) => h("li", {}, `${u.reason}.`))) : null);
}

function devicesSection(): HTMLElement {
  const ds = need("devices");
  const o = state.overview!;
  return h("section", { class: "panel section" },
    h("div", { class: "sectionhead" }, h("div", { class: "title" }, h("h2", {}, "Devices"),
      h("p", { class: "muted" }, "Each device records what it has installed when it syncs. A device that recorded after your change has it."))),
    failed.devices ? h("p", { class: "error" }, failed.devices)
    : !ds ? h("p", { class: "muted" }, "Loading…")
    : h("ul", { class: "devices" }, ...ds.map((d) => {
      const agents = [...new Set(d.plugins.map((p) => p.agent))];
      const summary = [
        h("span", { class: "name" }, d.device),
        d.hub ? h("span", { class: "pill hub" }, "hub") : null,
        d.self && !d.hub ? h("span", { class: "pill" }, "serving") : null,
        h("span", { class: "spacer" }),
        h("span", { class: "muted" }, plural(d.plugins.length, "plugin")),
        h("span", { class: "muted when" }, d.observedAt ? when(d.observedAt) : "never recorded"),
      ];
      const body = agents.length || d.external.length
        ? [
          ...agents.map((a) => h("div", { class: "group" }, h("h3", {}, label(a)),
            h("ul", {}, ...d.plugins.filter((p) => p.agent === a).map((p) => h("li", {}, h("code", {}, p.id), ` ${p.scope}${p.enabled ? "" : ", disabled"}`))))),
          d.external.length ? h("div", { class: "group" }, h("h3", {}, "Connectors and team skills"), h("ul", {}, ...d.external.map((x) => h("li", {}, h("code", {}, x))))) : null,
        ]
        : [h("p", { class: "muted" }, d.observedAt ? "No plugins or connectors recorded." : `${d.device === o.device ? "This hub" : d.device} has no devices/ record until its next sync.`)];
      return h("li", {}, fold(`device-${d.device}`, summary, ...body));
    })));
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
    : h("tr", {}, h("td", {}, when(e.timestamp)),
      h("td", { class: "items" }, ...items.map((i) => h("code", {}, i))),
      h("td", {}, `${agents.length === all && all > 1 ? "Every agent" : agents.map(label).join(", ")}, ${e.scope ?? ""}`),
      h("td", {}, `${e.before ?? ""} → ${e.after ?? ""}`, e.reason_code ? h("span", { class: "muted" }, ` ${e.reason_code}`) : null));
  return h("section", { class: "panel section" },
    h("div", { class: "sectionhead" }, h("div", { class: "title" }, h("h2", {}, "Recent activity"),
      h("p", { class: "muted" }, `Policy commits and the changes ${state.overview!.device} wrote to agent config, newest first.`))),
    failed.log ? h("p", { class: "error" }, failed.log)
    : !log ? h("p", { class: "muted" }, "Loading…")
    : !events.length ? h("p", { class: "muted" }, "Nothing recorded on this hub yet.")
    : h("div", {},
      h("div", { class: "scroll" }, h("table", { class: "activity" }, h("tr", {}, ...["When", "Item", "Agent, scope", "Change"].map((t) => h("th", { scope: "col" }, t))), ...shown.map(line))),
      events.length > shown.length
        ? h("button", { class: "btn more", onclick: () => { state.logLimit += 50; render(); } }, `Show ${Math.min(50, events.length - shown.length)} more of ${events.length - shown.length}`)
        : null));
}

const syncView = () => h("div", { class: "stack" }, hubSection(), devicesSection(), activitySection());

// ---- shell --------------------------------------------------------------------------------------------------

function healthChip(): HTMLElement {
  const s = need("status");
  const r = s?.result;
  const n = r ? new Set(r.needs_you.map((x) => x.action)).size : 0;
  const [cls, text] = failed.status || (s && !r) ? ["error", "Status failed"] : !r ? ["", "Checking…"] : n ? ["planned", `${n} need${n === 1 ? "s" : ""} you`] : ["applied", "Healthy"];
  return h("button", { class: `chip pill ${cls}`, onclick: () => go("sync"), title: "Open Sync" }, text);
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

const VIEWS: Record<Tab, () => HTMLElement> = { reach: reachView, sources: sourcesView, sync: syncView };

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
  app.replaceChildren(header, h("main", { class: state.busy ? "busy" : "", "aria-busy": state.busy ? "true" : false },
    state.notice ? noticeView(state.notice) : null, VIEWS[state.tab]()));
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
const savedTab = store.get("agentcfg-tab");
if (TABS.some(([id]) => id === savedTab)) state.tab = savedTab as Tab;
try {
  state.opened = JSON.parse(store.get("agentcfg-opened") ?? "[]") as Opened[];
} catch {
  state.opened = [];
}
if (state.token) boot();
else render();
