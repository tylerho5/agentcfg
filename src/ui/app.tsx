import { basename } from "node:path";
import { Box, render, Text, useApp, useInput, useStdout } from "ink";
import { useEffect, useMemo, useRef, useState } from "react";
import { listText, loadWorkspace, pathInput, reloadOf, resolveRepo, type Invocation, type Workspace } from "../commands/common.js";
import { reachCommand } from "../commands/items.js";
import { explainCommand } from "../commands/query.js";
import { checkoutAt } from "../device.js";
import { NAME, POLICY_FILE } from "../name.js";
import { agentLabel, exitCode, renderText, type Result } from "../output.js";
import type { SyncDeps } from "../sync.js";
import { grid, projects, repoArg, toggle, USER_SCOPE, type Cell, type Invocation as Toggle, type Project, type Row } from "./model.js";

export type CommandRunner = (cmd: Toggle, yes: boolean) => Promise<Result>;

export function commandRunner(deps: SyncDeps): CommandRunner {
  return (cmd, yes) => {
    // No lock wait: Ink does not intercept the wait notice on stderr, and the busy result shows in the status line.
    const inv: Invocation = { argv: yes ? [...cmd.argv, "--yes"] : cmd.argv, flags: { json: false, dryRun: false, yes }, deps: { ...deps, lockWaitMs: 0 } };
    const flags = { agent: cmd.agents, repo: cmd.repo ? [cmd.repo] : undefined, repoCopy: cmd.repoCopy };
    return reachCommand(inv, cmd.command, cmd.item, flags);
  };
}

const GLYPH: Record<Cell["state"], string> = { on: "on", observed: "on", off: "off", repo: "repo", unset: "·", plugin: "(plg)", "n/a": "n/a" };

function glyph(c: Cell): string {
  const g = GLYPH[c.state];
  if (c.tracked) return `${g}·T`;
  return c.readOnly && c.state !== "plugin" && c.state !== "n/a" ? `${g === "·" ? "" : g}·R` : g;
}

const lines = (r: Result) => renderText(r).split("\n");
const summary = (r: Result) =>
  lines(r).filter((l) => (/^(Changed|Needs you):/.test(l) || (!r.changed.length && l.startsWith("Unchanged:"))) && l !== "Needs you: Nothing.");
const detail = (r: Result) => lines(r).filter((l) => l && !/^(Changed|Next):/.test(l) && l !== "Needs you: Nothing.");
const needsYes = (r: Result) => r.status === "planned" && exitCode(r) === 2;
const sameRepo = (a: string | null, b: string | null) => a !== null && b !== null && a.toLowerCase() === b.toLowerCase();
const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

function reachNote(ws: Workspace): string {
  const live = ws.agents.filter((a) => reloadOf(ws.registry[a]) === "live").map(agentLabel);
  const later = ws.agents.filter((a) => reloadOf(ws.registry[a]) !== "live").map(agentLabel);
  const written = "Written now for user scope and projects a session has opened here.";
  if (!later.length) return `${written} Every agent picks changes up live.`;
  return `${written} ${listText(later)} read changes at their next session start${live.length ? `; ${listText(live)} picks them up live` : ""}.`;
}

function windowed<T>(xs: T[], at: number, height: number): { start: number; items: T[] } {
  const start = Math.max(0, Math.min(at - Math.floor(height / 2), xs.length - height));
  return { start, items: xs.slice(start, start + height) };
}

type Panel = null | { kind: "explain"; lines: string[] } | { kind: "confirm"; cmd: Toggle; lines: string[] };

export interface AppProps {
  ws: Workspace;
  deps: SyncDeps;
  run?: CommandRunner;
}

export function App({ ws: initial, deps, run = commandRunner(deps) }: AppProps) {
  const { exit } = useApp();
  const { stdout } = useStdout();
  const [ws, setWs] = useState(initial);
  const [device, setDevice] = useState(initial.device.device);
  const [projectId, setProjectId] = useState<string | null>(null);
  const [rows, setRows] = useState<Row[]>([]);
  const [cursor, setCursor] = useState(0);
  const [col, setCol] = useState(0);
  const [focus, setFocus] = useState<"projects" | "grid">("grid");
  const [filter, setFilter] = useState("");
  const [typing, setTyping] = useState(false);
  const [opened, setOpened] = useState<Project[]>([]);
  const [addFocused, setAddFocused] = useState(false);
  const [pathText, setPathText] = useState<string | null>(null);
  const typed = useRef<string | null>(null);
  const setPath = (t: string | null) => {
    typed.current = t;
    setPathText(t);
  };
  const [panel, setPanel] = useState<Panel>(null);
  const [status, setStatus] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);

  const list = useMemo(() => {
    const known = projects(ws).map((p) => (p.path ? p : { ...p, path: opened.find((o) => sameRepo(o.identity, p.identity))?.path ?? null }));
    return [...known, ...opened.filter((o) => !known.some((p) => sameRepo(p.identity, o.identity)))];
  }, [ws, opened]);
  const projectIndex = Math.max(0, list.findIndex((p) => p.identity === projectId || sameRepo(p.identity, projectId)));
  const project = list[projectIndex] ?? USER_SCOPE;
  const devices = [...new Set([ws.device.device, ...Object.keys(ws.inventory)])];

  useEffect(() => {
    let current = true;
    grid(ws, project, device).then(
      (r) => current && setRows(r),
      (e: unknown) => current && setStatus([`Could not load the grid: ${message(e)}`]),
    );
    return () => { current = false; };
  }, [ws, project.identity, device]);

  const shown = rows.filter((r) => r.item.toLowerCase().includes(filter.toLowerCase()));
  const at = Math.min(cursor, Math.max(0, shown.length - 1));
  const row = shown[at];
  const agent = ws.agents[col]!;

  const work = async (job: () => Promise<void>) => {
    setBusy(true);
    try {
      await job();
    } catch (e) {
      setStatus([message(e)]);
    } finally {
      setBusy(false);
    }
  };

  const apply = (cmd: Toggle, yes: boolean) => work(async () => {
    setStatus([`Running ${NAME} ${cmd.argv.join(" ")}${yes ? " --yes" : ""}…`]);
    const r = await run(cmd, yes);
    if (!yes && needsYes(r)) {
      setStatus([]);
      setPanel({ kind: "confirm", cmd, lines: detail(r) });
      return;
    }
    const next = await loadWorkspace(deps);
    setStatus([...summary(r), ...("policy" in next ? [] : summary(next))]);
    if ("policy" in next) setWs(next);
  });

  const toggleCells = (agents: string[]) => {
    if (!row) return;
    const have = agents.filter((a) => row.cells[a]?.state !== "n/a");
    const locked = (have.length ? have : agents).map((a) => row.cells[a]?.readOnly).find((r) => r);
    if (locked) return setStatus([`${row.item}: ${locked.reason}`]);
    void work(async () => {
      const t = await toggle(ws, project, row.item, agents);
      if ("refused" in t) setStatus([`${row.item}: ${t.reason}`]);
      else await apply(t, false);
    });
  };

  const openPath = (input: string) => void work(async () => {
    const ref = await resolveRepo(ws, input);
    if (!("identity" in ref)) {
      setStatus(ref.unchanged.map((u) => u.reason.replace(`${POLICY_FILE} and harness files. `, "")));
      return;
    }
    const path = pathInput(ws, input);
    const co = path ? await checkoutAt(path).catch(() => null) : null;
    setOpened((xs) => [...xs.filter((x) => !sameRepo(x.identity, ref.identity)), { name: co ? basename(co.path) : ref.identity.split("/").pop()!, identity: ref.identity, path: co?.path ?? null }]);
    setProjectId(ref.identity);
    setAddFocused(false);
    setFocus("grid");
    setCursor(0);
    setStatus([]);
  });

  const explainCell = () => {
    if (!row) return;
    const repo = repoArg(ws, project) ?? undefined;
    const argv = ["explain", row.item, "--agent", agent, ...(repo ? ["--repo", repo] : [])];
    void work(async () => {
      const r = await explainCommand({ argv, flags: { json: false, dryRun: false, yes: false }, deps }, row.item, { agent: [agent], repo });
      const ro = row.cells[agent]?.readOnly;
      setPanel({ kind: "explain", lines: [`${row.item} · ${agentLabel(agent)} · ${project.name}`, ...(ro ? [`Read-only: ${ro.reason}.`] : []), ...detail(r)] });
    });
  };

  useInput((input, key) => {
    if (busy) return;
    if (panel?.kind === "confirm") {
      if (input === "y") {
        setPanel(null);
        void apply(panel.cmd, true);
      } else if (input === "n" || key.escape || key.return) {
        setPanel(null);
        setStatus(["Cancelled. Nothing was written."]);
      }
      return;
    }
    if (panel) {
      if (key.escape || key.return || input === "e" || input === "q") setPanel(null);
      return;
    }
    const text = typed.current;
    if (text !== null) {
      if (key.return) {
        setPath(null);
        if (text.trim()) openPath(text.trim());
      } else if (key.escape) setPath(null);
      else if (key.backspace || key.delete) setPath(text.slice(0, -1));
      else if (input && !key.ctrl && !key.meta) setPath(text + input);
      return;
    }
    if (typing) {
      if (key.return) setTyping(false);
      else if (key.escape) {
        setTyping(false);
        setFilter("");
      } else if (key.backspace || key.delete) setFilter((f) => f.slice(0, -1));
      else if (input && !key.ctrl && !key.meta) setFilter((f) => f + input);
      setCursor(0);
      return;
    }
    const step = key.upArrow ? -1 : key.downArrow ? 1 : 0;
    if (input === "q") exit();
    else if (key.tab) setFocus((f) => (f === "grid" ? "projects" : "grid"));
    else if (key.return && focus === "projects" && addFocused) setPath("");
    else if (step && focus === "projects") {
      const next = (addFocused ? list.length : projectIndex) + step;
      setAddFocused(next >= list.length);
      if (next < list.length) setProjectId(list[Math.max(0, next)]!.identity);
    }
    else if (step) setCursor(Math.max(0, Math.min(shown.length - 1, at + step)));
    else if (key.leftArrow || key.rightArrow) setCol((c) => Math.max(0, Math.min(ws.agents.length - 1, c + (key.leftArrow ? -1 : 1))));
    else if (input === " ") toggleCells([agent]);
    else if (input === "a") toggleCells(ws.agents);
    else if (input === "u") {
      setProjectId(null);
      setAddFocused(false);
      setCursor(0);
    } else if (input === "e") explainCell();
    else if (input === "/") setTyping(true);
    else if (input === "d") setDevice((d) => devices[(devices.indexOf(d) + 1) % devices.length]!);
    else if (key.escape && filter) setFilter("");
  });

  const height = Math.max(5, (stdout.rows || 24) - 10);
  const itemWidth = Math.min(44, Math.max(20, ...shown.map((r) => r.item.length + 4)));
  const pane = windowed(list, projectIndex, height);
  const view = windowed(shown, at, height);

  return (
    <Box flexDirection="column">
      <Box justifyContent="space-between">
        <Text bold> {NAME} ui · {ws.device.device}</Text>
        <Text>[d] device: {device}</Text>
      </Box>
      <Box>
        <Box flexDirection="column" width={24} borderStyle="single" borderTop={false} borderBottom={false} borderLeft={false}>
          <Text bold>Projects</Text>
          {pane.items.map((p, i) => {
            const selected = pane.start + i === projectIndex;
            return <Text key={p.identity ?? ""} inverse={selected && focus === "projects" && !addFocused} wrap="truncate">{selected ? ">" : " "} {p.name}</Text>;
          })}
          <Text inverse={addFocused && focus === "projects"} dimColor={!addFocused}>  + add path…</Text>
        </Box>
        <Box flexDirection="column" paddingLeft={1}>
          <Text bold wrap="truncate">{project.name}{project.identity ? `  (${project.identity})` : ""}</Text>
          <Text>{"  " + "Item".padEnd(itemWidth - 2)}{ws.agents.map((a) => agentLabel(a).padEnd(9)).join("")}</Text>
          {view.items.map((r, i) => {
            const current = view.start + i === at;
            return (
              <Box key={r.item}>
                <Text wrap="truncate">{(current ? "> " : "  ") + r.item.slice(0, itemWidth - 4).padEnd(itemWidth - 2)}</Text>
                {ws.agents.map((a, j) => (
                  <Text key={a} inverse={current && j === col && focus === "grid"} dimColor={r.cells[a]?.state === "observed"}>{glyph(r.cells[a]!).padEnd(9)}</Text>
                ))}
              </Box>
            );
          })}
          {!shown.length && <Text dimColor>{rows.length ? "No item matches the filter." : "Loading…"}</Text>}
        </Box>
      </Box>
      {panel && (
        <Box flexDirection="column" borderStyle="round" paddingX={1}>
          {panel.kind === "confirm" && <Text bold>This change needs confirmation. Apply it? [y] yes  [n] no</Text>}
          {panel.lines.map((l, i) => <Text key={i}>{l}</Text>)}
          {panel.kind === "explain" && <Text dimColor>[esc] close</Text>}
        </Box>
      )}
      {status.map((l, i) => <Text key={i}>{l}</Text>)}
      {pathText !== null && <Text>path: {pathText}▏  [enter] open  [esc] cancel</Text>}
      {typing ? <Text>/ filter: {filter}▏</Text> : filter ? <Text dimColor>filter: {filter}  [esc] clear</Text> : null}
      <Text dimColor>[space] toggle cell  [a] toggle row for all agents  [u] user scope  [e] explain  [/] filter  [d] device  [tab] projects  [q] quit</Text>
      <Text dimColor>{reachNote(ws)}</Text>
    </Box>
  );
}

export async function uiMain(deps: SyncDeps): Promise<void> {
  if (!process.stdin.isTTY) throw new Error("needs an interactive terminal");
  const ws = await loadWorkspace(deps);
  if (!("policy" in ws)) throw new Error(renderText(ws).trim());
  await render(<App ws={ws} deps={deps} />).waitUntilExit();
}
