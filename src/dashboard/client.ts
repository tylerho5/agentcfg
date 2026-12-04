// Runs in the browser. tsc compiles it to dist/dashboard/client.js, which the server sends as /client.js.
import type { Cell, CommandJson, DeviceView, Grid, LogEvent, Outcome, Overview, Project, Row, SourceDiffOutcome, SourceView } from "./api.js";

type Tab = "projects" | "sources" | "status" | "devices" | "log";
type Child = Node | string | null | undefined | false;

interface Opened extends Project {
  opened: true;
}

const state = {
  token: "",
  tab: "projects" as Tab,
  overview: null as Overview | null,
  project: null as Project | null,
  device: "",
  grid: null as Grid | null,
  filter: "",
  opened: [] as Opened[],
  banner: null as { title: string; body: Node; attn: boolean } | null,
  // null until the Sources tab loads them, and again after any write so the tab reads them fresh
  sources: null as SourceView[] | null,
  diffs: {} as Record<string, SourceDiffOutcome | "checking">,
  busy: false,
  view: null as Node | null,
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

class Unauthorized extends Error {}

async function api<T>(method: "GET" | "POST", path: string, body?: unknown): Promise<T> {
  const r = await fetch(path, {
    method,
    headers: { authorization: `Bearer ${state.token}`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const value = (await r.json().catch(() => ({ error: `HTTP ${r.status}` }))) as T & { error?: string };
  if (r.status === 401) throw new Unauthorized(value.error ?? "Unauthorized");
  if (!r.ok) throw new Error(value.error ?? `HTTP ${r.status}`);
  return value;
}

const run = (argv: string[], yes = false) => api<Outcome>("POST", "/api/run", { argv, yes });
const key = (p: Project) => ("opened" in p && p.path ? p.path : p.identity ?? "");
const sameProject = (a: Project | null, b: Project) => !!a && (a.identity ?? "").toLowerCase() === (b.identity ?? "").toLowerCase();

// One job at a time: a second click while a toggle runs would toggle again from the state the first one leaves.
async function work(job: () => Promise<void>) {
  if (state.busy) return;
  state.busy = true;
  render();
  try {
    await job();
  } catch (e) {
    if (e instanceof Unauthorized) {
      state.token = "";
      store.set("agentcfg-token", null);
    } else {
      state.banner = { title: "Something went wrong", body: h("p", { class: "error" }, e instanceof Error ? e.message : String(e)), attn: true };
    }
  } finally {
    state.busy = false;
    render();
  }
}

// ---- results ------------------------------------------------------------------------------------------------

// A plan shows every effect, since it is what you confirm; elsewhere a long effect list starts folded.
function resultView(r: CommandJson, opts: { plan?: boolean } = {}): HTMLElement {
  const section = (title: string, body: Child) => [h("h3", {}, title), body];
  const changed = r.changed.length
    ? h("ul", {}, ...r.changed.map((c) => h("li", {}, c.summary, c.entry ? h("pre", {}, `before: ${c.entry.before ?? "(no entry)"}\nafter:  ${c.entry.after ?? "(no entry)"}`) : null)))
    : h("p", { class: "muted" }, "Nothing.");
  const table = h("div", { class: "scroll" }, h("table", {},
    h("tr", {}, ...["Item", "Agent", "Scope", "Layer", "Before", "After"].map((t) => h("th", {}, t))),
    ...r.effect.map((e) => h("tr", {}, h("td", {}, h("code", {}, e.item)), h("td", {}, label(e.agent)), h("td", {}, e.scope), h("td", {}, `${e.layer}${e.state === "planned" ? ", planned" : ""}`), h("td", {}, e.before), h("td", {}, e.after)))));
  const effects = !r.effect.length ? [] : opts.plan || r.effect.length <= 4
    ? section("Effect", table)
    : [h("details", {}, h("summary", {}, `Effect: ${r.effect.length} rows`), table)];
  const pushed = r.commit ? h("p", { class: "muted" }, `Commit ${r.commit.slice(0, 8)}${r.pushed ? ", pushed. Other devices take it at their next sync." : r.pushed === false ? ", not pushed yet." : "."}`) : null;
  return h("div", { class: "result" },
    h("p", {}, "Status: ", h("span", { class: `status ${r.status}` }, r.status.replace("_", " "))),
    ...(r.needs_you.length ? section("Needs you", h("ul", { class: "needs" }, ...[...new Set(r.needs_you.map((n) => n.action))].map((a) => h("li", {}, a)))) : []),
    ...section("Changed", changed),
    ...effects,
    ...(r.unchanged.length ? section("Unchanged", h("ul", {}, ...r.unchanged.map((u) => h("li", {}, u.reason)))) : []),
    ...(r.next.length && !opts.plan ? section("Next", h("ul", {}, ...r.next.map((n) => h("li", {}, n)))) : []),
    pushed,
  );
}

function outcomeView(o: Outcome): Node {
  if (o.refused) return h("p", {}, o.refused);
  if (!o.result) return h("pre", { class: "error" }, o.error ?? `exit ${o.code}`);
  return resultView(o.result);
}

function showOutcome(title: string, o: Outcome) {
  const attn = !!o.refused || !o.result || o.result.status === "refused" || o.result.status === "conflict" || o.result.needs_you.length > 0;
  state.banner = { title, body: outcomeView(o), attn };
}

function confirmPlan(o: Outcome): Promise<boolean> {
  return new Promise((resolve) => {
    const dialog = h("dialog", {}) as HTMLDialogElement;
    const close = (yes: boolean) => {
      dialog.close();
      dialog.remove();
      resolve(yes);
    };
    dialog.append(
      h("div", { class: "body" },
        h("h2", {}, "This change needs confirmation"),
        h("p", { class: "muted" }, h("code", {}, `agentcfg ${o.argv.join(" ")}`), " planned the following. Nothing is written until you apply it."),
        o.result ? resultView(o.result, { plan: true }) : null),
      h("div", { class: "actions" },
        h("button", { class: "btn", onclick: () => close(false) }, "Cancel"),
        h("button", { class: "btn primary", onclick: () => close(true) }, "Apply")),
    );
    dialog.addEventListener("cancel", () => close(false));
    document.body.append(dialog);
    dialog.showModal();
  });
}

// A toggle or a rerun: a plan that needs --yes goes through the dialog, then the same argv runs with yes.
async function settle(title: string, o: Outcome) {
  if (o.confirm) {
    if (!(await confirmPlan(o))) {
      state.banner = { title, body: h("p", {}, "Cancelled. Nothing was written."), attn: false };
      return;
    }
    o = await run(o.confirm, true);
  }
  showOutcome(title, o);
  if (o.result && o.result.status !== "refused") {
    state.sources = null;
    await refresh();
  }
}

// ---- data ---------------------------------------------------------------------------------------------------

const label = (agent: string) => state.overview?.agents.find((a) => a.id === agent)?.label ?? agent;

async function refresh() {
  state.overview = await api<Overview>("GET", "/api/overview");
  if (!state.device || !state.overview.devices.includes(state.device)) state.device = state.overview.device;
  const p = state.project ?? state.overview.projects[0]!;
  state.grid = await api<Grid>("GET", `/api/grid?project=${encodeURIComponent(key(p))}&device=${encodeURIComponent(state.device)}`);
  state.project = "opened" in p ? p : state.grid.project;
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
    state.banner = { title: row.item, body: h("p", {}, `Read-only: ${locked.reason}.`), attn: true };
    return render();
  }
  void work(async () => {
    const o = await api<Outcome>("POST", "/api/toggle", { project: key(state.project!), item: row.item, agents });
    await settle(`${row.item} in ${state.project!.name}`, o);
  });
}

function explain(row: Row) {
  const p = state.project!;
  const repo = key(p);
  void work(async () => {
    const o = await run(["explain", row.item, ...(repo ? ["--repo", repo] : [])]);
    const ro = Object.entries(row.cells).filter(([, c]) => c.readOnly).map(([a, c]) => h("li", {}, `${label(a)}: ${c.readOnly!.reason}`));
    state.banner = {
      title: `${row.item} in ${p.name}`,
      body: h("div", {},
        o.result ? h("div", { class: "result" },
          h("div", { class: "scroll" }, h("table", {},
            h("tr", {}, h("th", {}, "Agent"), h("th", {}, "Resolves to")),
            ...o.result.effect.map((e) => h("tr", {}, h("td", {}, label(e.agent)), h("td", {}, e.after))))),
          h("h3", {}, "Why"), h("ul", {}, ...o.result.unchanged.map((u) => h("li", {}, u.reason))),
          ro.length ? h("h3", {}, "Read-only cells") : null, ro.length ? h("ul", {}, ...ro) : null) : outcomeView(o)),
      attn: false,
    };
  });
}

function sync() {
  void work(async () => settle("Sync", await run(["sync"])));
}

// Check upstream fetches the source, so the cached behind count the tab lists is reloaded after it.
function checkUpstream(alias: string) {
  state.diffs[alias] = "checking";
  void work(async () => {
    try {
      state.diffs[alias] = await api<SourceDiffOutcome>("GET", `/api/sources/diff?alias=${encodeURIComponent(alias)}`);
    } catch (e) {
      delete state.diffs[alias];
      throw e;
    }
    state.sources = null;
  });
}

function sourceRun(alias: string, argv: string[]) {
  void work(async () => {
    await settle(`source:${alias}`, await run(["source", ...argv]));
    delete state.diffs[alias];
  });
}

// ---- views --------------------------------------------------------------------------------------------------

const GLYPH: Record<Cell["state"], string> = { on: "on", observed: "on", off: "off", repo: "repo", unset: "·", plugin: "plugin", "n/a": "n/a" };

function cellButton(row: Row, agent: string): HTMLElement {
  const c = row.cells[agent]!;
  const marks = c.tracked ? "T" : c.readOnly && c.state !== "plugin" && c.state !== "n/a" ? "R" : "";
  const title = [`${row.item} for ${label(agent)}: ${c.state === "observed" ? "on, as installed (no entry)" : c.state}`, c.readOnly ? `read-only: ${c.readOnly.reason}` : c.ships ? "the repo ships this item; click cycles on, repo, off" : "click to toggle"].join("\n");
  return h("button", {
    class: `cell ${c.state === "n/a" ? "na" : c.state}`, title, "aria-label": title, disabled: !!c.readOnly,
    onclick: () => toggle(row, [agent]),
  }, GLYPH[c.state], marks ? h("span", { class: "mark" }, marks === "T" ? "· T" : "· R") : null);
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
    body.push(h("tr", { class: "group" }, h("td", { colspan: o.agents.length + 2 }, title)));
    for (const r of in_) {
      body.push(h("tr", {},
        h("td", { class: "item" }, h("button", { title: "Explain this item", onclick: () => explain(r) }, r.item)),
        ...o.agents.map((a) => h("td", {}, cellButton(r, a.id))),
        h("td", {}, viewOnly ? null : h("button", { class: "allbtn", title: "Toggle for every agent", onclick: () => toggle(r, o.agents.map((a) => a.id)) }, "all"))));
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
  const device = h("select", { "aria-label": "Device", onchange: (e: Event) => { state.device = (e.target as HTMLSelectElement).value; void work(refresh); } },
    ...o.devices.map((d) => h("option", { value: d, selected: d === state.device }, d === o.device ? `${d} (this device)` : `${d} (view only)`)));
  return h("section", { class: "panel" },
    h("div", { class: "gridhead" },
      h("div", {}, h("h2", {}, p.name), p.identity ? h("div", { class: "id" }, p.identity) : h("div", { class: "id" }, "every agent, outside any repo")),
      h("div", { class: "spacer" }), filter, device),
    h("div", { class: "scroll" }, g
      ? rows.length
        ? h("table", {}, h("tr", {}, h("th", {}, "Item"), ...o.agents.map((a) => h("th", {}, a.label)), h("th", {}, "")), ...body)
        : h("p", { class: "empty" }, g.rows.length ? "No item matches the filter." : "No managed items in this project.")
      : h("p", { class: "empty" }, "Loading…")),
    h("div", { class: "legend" },
      ...([["on", "on"], ["off", "off"], ["repo", "repo copy"], ["unset", "no entry"], ["plugin", "from a plugin"], ["na", "not installed"]] as const)
        .map(([cls, text]) => h("span", {}, h("span", { class: `cell ${cls}` }, GLYPH[cls === "na" ? "n/a" : cls]), " ", text)),
      h("span", {}, "· R read-only, · T set by a tracked project file. Hover a cell for its reason.")),
    h("p", { class: "note" }, viewOnly ? `Viewing ${state.device}'s recorded inventory. Cells are read-only; toggles apply on ${o.device}.` : o.note));
}

function projectsView(): HTMLElement {
  const o = state.overview!;
  const list = [...o.projects, ...state.opened.filter((x) => !o.projects.some((p) => sameProject(p, x)))];
  const input = h("input", { placeholder: "Open a checkout path…", "aria-label": "Checkout path on the hub" }) as HTMLInputElement;
  return h("div", { class: "layout" },
    h("aside", { class: "panel projects" },
      h("h2", {}, "Projects"),
      h("ul", {}, ...list.map((p) => h("li", {}, h("button", {
        "aria-current": state.project && (p.identity === null ? state.project.identity === null : sameProject(state.project, p)) ? "true" : "false",
        title: p.identity ?? "user scope", onclick: () => selectProject(p),
      }, p.name)))),
      h("form", { onsubmit: (e: Event) => { e.preventDefault(); if (input.value.trim()) openPath(input.value.trim()); } }, input, h("button", { class: "btn" }, "Open"))),
    gridView());
}

function diffView(o: SourceDiffOutcome): HTMLElement {
  const r = o.result;
  if (!r || r.status === "refused") return h("div", { class: "diff" }, outcomeView(o));
  const commits = r.commits ?? [];
  const skills = r.skills ?? [];
  const outside = r.outside ?? [];
  return h("div", { class: "diff result" },
    ...r.unchanged.map((u) => h("p", { class: "muted" }, `${u.reason}.`)),
    commits.length ? h("h3", {}, `Commits since the pin (${commits.length})`) : null,
    commits.length ? h("ul", { class: "commits" }, ...commits.map((c) => h("li", {}, h("code", {}, c.sha.slice(0, 7)), " ", c.subject))) : null,
    skills.length ? h("h3", {}, "Changed skills") : null,
    ...skills.map((s) => h("details", { class: "patch" },
      h("summary", {}, h("code", {}, s.name), " ", h("span", { class: `badge ${s.status}` }, s.status)),
      h("pre", {}, s.patch || "(no textual change)"))),
    outside.length ? h("h3", {}, "Outside the skills folder") : null,
    outside.length ? h("ul", {}, ...outside.map((f) => h("li", {}, h("code", {}, f.path), ` ${f.status}`))) : null);
}

function sourceCard(s: SourceView): HTMLElement {
  const diff = state.diffs[s.alias];
  const behind = s.behind === null
    ? h("span", { class: "badge" }, "not fetched")
    : s.behind
      ? h("span", { class: "badge warn" }, `${s.behind} behind`)
      : h("span", { class: "badge ok" }, "up to date");
  const modes = Object.entries(s.modes);
  const row = (k: string, v: Child) => [h("dt", {}, k), h("dd", {}, v)];
  const button = (text: string, argv: string[], extra: Record<string, unknown> = {}) =>
    h("button", { class: "btn", disabled: state.busy, onclick: () => sourceRun(s.alias, argv), ...extra }, text);
  return h("section", { class: "panel source" },
    h("div", { class: "sourcehead" },
      h("div", {},
        h("h2", {}, h("code", {}, `source:${s.alias}`)),
        h("div", { class: "badges" },
          h("span", { class: `badge${s.follow ? " hub" : ""}` }, s.follow ? `follows ${s.ref}` : `pinned on ${s.ref}`),
          h("span", { class: "badge", title: s.pin }, h("code", {}, s.pin.slice(0, 7))),
          behind,
          h("span", { class: `badge reach-${s.reach}` }, s.reach === "some" ? "on for some" : s.reach))),
      h("div", { class: "spacer" }),
      h("div", { class: "sourceactions" },
        h("button", { class: "btn", disabled: state.busy, onclick: () => checkUpstream(s.alias), title: `Fetch ${s.ref} and list what changed since the pin` }, "Check upstream"),
        button("Update pin", ["update", s.alias], {
          class: `btn${s.behind ? " primary" : ""}`,
          title: s.follow ? "Move the pin to the head now instead of at the next sync" : `Move the pin to the head of ${s.ref}`,
        }),
        button(s.follow ? "Stop following" : `Follow ${s.ref}`, ["update", s.alias, s.follow ? "--no-follow" : "--follow"]),
        s.reach === "on" ? null : button(s.reach === "some" ? "On everywhere" : "Turn on", ["on", s.alias]),
        s.reach === "off" ? null : button("Turn off", ["off", s.alias]))),
    h("dl", { class: "kv" },
      ...row("Repository", h("code", {}, s.repo)),
      ...row("Skills", s.skills
        ? `${s.skills.length} in ${s.skillsPath || "the repo root"}${s.pick ? `, picking ${s.pick.join(", ")}` : ""}`
        : "Not fetched on this device yet"),
      ...(s.exclude.length ? row("Left out", s.exclude.join(", ")) : []),
      ...(modes.length ? row("Modes", modes.map(([a, m]) => `${label(a)} ${m}`).join(", ")) : []),
      ...(s.changedSkills.length ? row("Changed upstream", s.changedSkills.join(", ")) : [])),
    diff === "checking" ? h("p", { class: "muted diff" }, `Fetching ${s.ref}…`) : diff ? diffView(diff) : null);
}

// Renders run often; one list request is in flight at a time.
let loadingSources = false;

function sourcesView(): HTMLElement {
  if (!state.sources) {
    if (!loadingSources) {
      loadingSources = true;
      void api<SourceView[]>("GET", "/api/sources").then((s) => {
        state.sources = s;
      }, (e: unknown) => {
        state.banner = { title: "Sources", body: h("p", { class: "error" }, String(e)), attn: true };
        state.sources = [];
      }).finally(() => {
        loadingSources = false;
        render();
      });
    }
    return h("p", { class: "empty" }, "Loading…");
  }
  if (!state.sources.length) {
    return h("section", { class: "panel section" }, h("h2", {}, "Upstream sources"),
      h("p", { class: "muted" }, "No sources in the policy. Add one with ", h("code", {}, "agentcfg source add <alias> <repo-url>"), "."));
  }
  return h("div", {},
    h("p", { class: "note intro" }, `Behind counts come from the last fetch on ${state.overview!.device}. Check upstream fetches the branch and shows the patch of each changed skill. Each change commits and pushes like any other edit.`),
    ...state.sources.map(sourceCard));
}

function statusView(): HTMLElement {
  const holder = h("div", {}, h("p", { class: "muted" }, "Checking…"));
  void run(["status"]).then(
    (o) => holder.replaceChildren(outcomeView(o)),
    (e: unknown) => holder.replaceChildren(h("p", { class: "error" }, String(e))),
  );
  return h("section", { class: "panel section" }, h("h2", {}, `Status on ${state.overview!.device}`), holder);
}

function devicesView(): HTMLElement {
  const holder = h("div", { class: "devices" }, h("p", { class: "muted" }, "Loading…"));
  void api<DeviceView[]>("GET", "/api/devices").then((ds) => holder.replaceChildren(...ds.map((d) => {
    const agents = [...new Set(d.plugins.map((p) => p.agent))];
    return h("section", { class: "panel" },
      h("h3", {}, d.device, d.hub ? h("span", { class: "badge hub" }, "hub") : null, d.self ? h("span", { class: "badge" }, "this device") : null),
      h("p", { class: "muted" }, d.observedAt ? `Last recorded ${new Date(d.observedAt).toLocaleString()}` : "No devices/ record yet"),
      ...agents.map((a) => h("div", {}, h("h4", { class: "muted" }, label(a)),
        h("ul", {}, ...d.plugins.filter((p) => p.agent === a).map((p) => h("li", {}, h("code", {}, p.id), ` ${p.scope}${p.enabled ? "" : ", disabled"}`))))),
      d.external.length ? h("div", {}, h("h4", { class: "muted" }, "Connectors and team skills"), h("ul", {}, ...d.external.map((x) => h("li", {}, h("code", {}, x))))) : null,
      !agents.length && !d.external.length ? h("p", { class: "muted" }, "No plugins or connectors recorded.") : null);
  })), (e: unknown) => holder.replaceChildren(h("p", { class: "error" }, String(e))));
  return holder;
}

function logView(): HTMLElement {
  const holder = h("div", {}, h("p", { class: "muted" }, "Loading…"));
  const line = (e: LogEvent) => e.event === "commit"
    ? h("tr", {}, h("td", {}, e.timestamp), h("td", {}, "commit"), h("td", { colspan: 3 }, h("code", {}, e.after ?? ""), ` ${e.subject ?? ""}`))
    : h("tr", {}, h("td", {}, e.timestamp), h("td", {}, e.event), h("td", {}, h("code", {}, e.item ?? "")), h("td", {}, `${label(e.agent ?? "")} × ${e.scope ?? ""}`),
      h("td", {}, `${e.before ?? ""} → ${e.after ?? ""}${e.reason_code ? ` (${e.reason_code})` : ""}`));
  void run(["log"]).then((o) => {
    const events = [...(o.result?.events ?? [])].sort((a, b) => b.timestamp.localeCompare(a.timestamp)).slice(0, 300);
    holder.replaceChildren(events.length
      ? h("div", { class: "scroll" }, h("table", {}, h("tr", {}, ...["Time (UTC)", "Event", "Item", "Agent × scope", "Change"].map((t) => h("th", {}, t))), ...events.map(line)))
      : h("p", { class: "muted" }, "No events recorded on this device."));
  }, (e: unknown) => holder.replaceChildren(h("p", { class: "error" }, String(e))));
  return h("section", { class: "panel section" }, h("h2", {}, `Recent events on ${state.overview!.device}`), holder);
}

function loginView(): HTMLElement {
  const input = h("input", { type: "password", placeholder: "Dashboard token", "aria-label": "Dashboard token", autocomplete: "off" }) as HTMLInputElement;
  return h("form", {
    class: "panel login",
    onsubmit: (e: Event) => {
      e.preventDefault();
      state.token = input.value.trim();
      store.set("agentcfg-token", state.token);
      boot();
    },
  },
  h("h2", {}, "agentcfg dashboard"),
  h("p", { class: "muted" }, "Enter this hub's dashboard token. Run ", h("code", {}, "agentcfg ui --print"), " on the hub to see a link that carries it."),
  input, h("button", { class: "btn primary" }, "Continue"));
}

const TABS: [Tab, string, () => HTMLElement][] = [["projects", "Projects", projectsView], ["sources", "Sources", sourcesView], ["status", "Status", statusView], ["devices", "Devices", devicesView], ["log", "Log", logView]];

function render() {
  const app = document.getElementById("app")!;
  if (!state.token) return app.replaceChildren(loginView());
  const o = state.overview;
  if (!o) return app.replaceChildren(h("p", { class: "empty" }, "Loading…"));
  const header = h("header", {},
    h("h1", {}, "agentcfg"),
    h("span", { class: "where" }, o.device, " ", o.hub?.device === o.device ? h("span", { class: "badge hub" }, "hub") : null),
    h("nav", {}, ...TABS.map(([id, text]) => h("button", { "aria-current": state.tab === id ? "page" : false, onclick: () => { state.tab = id; state.view = null; render(); } }, text))),
    h("div", { class: "spacer" }),
    h("button", { class: "btn primary", disabled: state.busy, onclick: sync, title: "Pull, adopt, capture, render and push on this device" }, state.busy ? "Working…" : "Sync now"));
  const b = state.banner;
  const banner = b ? h("div", { class: `banner${b.attn ? " attn" : ""}`, role: "status" },
    h("button", { class: "close", "aria-label": "Dismiss", onclick: () => { state.banner = null; render(); } }, "×"),
    h("strong", {}, b.title), b.body) : null;
  // Status, devices and log load once per visit to the tab, not on every render.
  if (state.tab === "projects") state.view = projectsView();
  else if (state.tab === "sources") state.view = sourcesView();
  else state.view ??= TABS.find(([id]) => id === state.tab)![2]();
  app.replaceChildren(header, h("main", { class: state.busy ? "busy" : "" }, banner, state.view));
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
