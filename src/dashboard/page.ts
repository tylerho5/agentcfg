// The dashboard's HTML shell. client.js fills #app; nothing here loads from outside the server.
export const PAGE = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>agentcfg dashboard</title>
<style>
:root {
  --bg: #f6f7f9; --panel: #ffffff; --sunken: #f1f3f6; --ink: #1c2027; --muted: #5f6673; --faint: #9aa1ad; --line: #e4e7ec; --hover: #eef1f5;
  --accent: #2f5bd3; --accent-ink: #ffffff; --ring: #2f5bd3;
  --ok: #1f7a4d; --ok-bg: #e3f4ea; --warn: #7a5200; --warn-bg: #fff3d6; --bad: #b42318; --bad-bg: #fdeceb;
  --on: #1f7a4d; --on-bg: #e3f4ea; --off: #8a3b3b; --off-bg: #f6e8e8; --repo: #2f5bd3; --repo-bg: #e5ecfb;
  --s1: #257de0; --mark-bad: #dc3c3d; --mark-warn: #d68a00; --axis: #c2c2c2;
  --plugin: #6b3fb4; --plugin-bg: #efe8fa; --na-bg: repeating-linear-gradient(135deg, #f0f1f4 0 4px, #e6e8ec 4px 8px);
  --shadow-border: 0 0 0 1px oklch(0 0 0 / 0.06), 0 1px 2px -1px oklch(0 0 0 / 0.06), 0 2px 4px 0 oklch(0 0 0 / 0.04);
  --shadow-border-hover: 0 0 0 1px oklch(0 0 0 / 0.1), 0 1px 2px -1px oklch(0 0 0 / 0.08), 0 2px 4px 0 oklch(0 0 0 / 0.06);
  --shadow-raised: 0 0 0 1px oklch(0 0 0 / 0.06), 0 12px 32px -8px oklch(0 0 0 / 0.24);
  /* panel = control + 4px inset; control holds a 4px-radius chip with 4px padding */
  --r-panel: 12px; --r-control: 8px; --r-chip: 6px; --r-inner: 4px;
  --mono: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  --ease: cubic-bezier(0.2, 0, 0, 1);
  color-scheme: light;
}
@media (prefers-color-scheme: dark) {
  :root {
    --bg: #101317; --panel: #181c22; --sunken: #13161b; --ink: #e6e8ec; --muted: #a0a7b3; --faint: #687080; --line: #272d36; --hover: #222831;
    --accent: #7b9cff; --accent-ink: #0d1117; --ring: #9db4ff;
    --ok: #6fd39b; --ok-bg: #16301f; --warn: #f3d48b; --warn-bg: #3a2e10; --bad: #ff8a80; --bad-bg: #3a1c1c;
    --on: #6fd39b; --on-bg: #16301f; --off: #e39a9a; --off-bg: #3a1f1f; --repo: #8fb0ff; --repo-bg: #1b2747;
    --s1: #338ced; --mark-bad: #dc3c3d; --mark-warn: #e0a030; --axis: #474747;
    --plugin: #c3a5f5; --plugin-bg: #2b2140; --na-bg: repeating-linear-gradient(135deg, #1d2128 0 4px, #232830 4px 8px);
    --shadow-border: 0 0 0 1px oklch(1 0 0 / 0.08);
    --shadow-border-hover: 0 0 0 1px oklch(1 0 0 / 0.14);
    --shadow-raised: 0 0 0 1px oklch(1 0 0 / 0.1), 0 16px 40px -8px oklch(0 0 0 / 0.6);
    color-scheme: dark;
  }
}
* { box-sizing: border-box; }
html { -webkit-font-smoothing: antialiased; -moz-osx-font-smoothing: grayscale; }
body { margin: 0; background: var(--bg); color: var(--ink); font: 14px/1.45 system-ui, -apple-system, "Segoe UI", sans-serif; }
h1, h2, h3 { text-wrap: balance; }
p, li, dd { text-wrap: pretty; }
table, .pill, .when, time, .commits code { font-variant-numeric: tabular-nums; }
button, input, select { font: inherit; color: inherit; }
button { cursor: pointer; }
button:disabled { cursor: not-allowed; opacity: .55; }
code, pre { font-family: var(--mono); font-size: 12.5px; }
pre { margin: 6px 0; white-space: pre-wrap; overflow-wrap: anywhere; }
a { color: inherit; }
:where(button, a, input, select, summary, [tabindex]):focus-visible { outline: 2px solid var(--ring); outline-offset: 2px; }
input, select { border: 1px solid var(--line); background: var(--sunken); border-radius: var(--r-control); min-height: 36px; padding: 0 10px; transition: border-color 150ms ease-out; }
input:hover, select:hover { border-color: var(--faint); }
.muted { color: var(--muted); }
.error { color: var(--bad); }
.spacer { flex: 1; }
.sr { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }
.nowrap { white-space: nowrap; }
.short { display: none; }
abbr.short { text-decoration: none; }
.dot { display: inline-block; flex: none; width: 8px; height: 8px; border-radius: 50%; background: var(--faint); }
.dot.ok { background: var(--ok); }
.dot.warn { background: var(--mark-warn); }

/* Controls */
.btn { position: relative; min-height: 36px; padding: 0 14px; border: 0; border-radius: var(--r-control); background: var(--panel); box-shadow: var(--shadow-border); font-weight: 500;
  transition-property: background-color, box-shadow, scale; transition-duration: 150ms; transition-timing-function: ease-out; }
.btn:hover:not(:disabled) { box-shadow: var(--shadow-border-hover); background: var(--hover); }
.btn:active:not(:disabled) { scale: 0.96; }
.btn.primary { background: var(--accent); color: var(--accent-ink); font-weight: 600; box-shadow: none; }
.btn.primary:hover:not(:disabled) { background: color-mix(in srgb, var(--accent) 88%, var(--ink)); box-shadow: none; }
.btn::after, .iconbtn::after { content: ""; position: absolute; inset: -2px; }
.btn.small { min-height: 28px; padding: 0 10px; font-size: 12.5px; }
.linkbtn { position: relative; padding: 4px 6px; border: 0; border-radius: var(--r-inner); background: none; color: var(--muted); font-size: 13px;
  transition-property: color, background-color; transition-duration: 150ms; transition-timing-function: ease-out; }
.linkbtn::after { content: ""; position: absolute; inset: -6px -2px; }
.linkbtn:hover:not(:disabled) { color: var(--ink); background: var(--hover); }
.iconbtn { position: relative; display: inline-grid; place-items: center; width: 32px; height: 32px; border: 0; border-radius: var(--r-control); background: none; color: inherit; opacity: .7;
  transition-property: opacity, background-color; transition-duration: 150ms; transition-timing-function: ease-out; }
.iconbtn::after { inset: -4px; }
.iconbtn:hover { opacity: 1; background: color-mix(in srgb, currentColor 10%, transparent); }
.pill { display: inline-flex; align-items: center; gap: 4px; height: 22px; padding: 0 8px; border: 0; border-radius: 999px; font-size: 12px; font-weight: 600; white-space: nowrap; background: var(--hover); color: var(--muted); }
.pill code { font-size: 11.5px; }
.pill.hub, .pill.planned, .pill.modified { background: var(--repo-bg); color: var(--repo); }
.pill.applied, .pill.no_change, .pill.added { background: var(--ok-bg); color: var(--ok); }
.pill.refused, .pill.conflict, .pill.deleted, .pill.error { background: var(--bad-bg); color: var(--bad); }
.pill.warn { background: var(--warn-bg); color: var(--warn); }
.pill.quiet { background: none; color: var(--muted); box-shadow: inset 0 0 0 1px var(--line); }
a.pill { text-decoration: none; }

/* Shell */
header { position: sticky; top: 0; z-index: 2; display: flex; align-items: center; gap: 8px 20px; flex-wrap: wrap; padding: 10px 20px; background: color-mix(in srgb, var(--panel) 92%, transparent); backdrop-filter: blur(8px); border-bottom: 1px solid var(--line); }
.brand { display: flex; align-items: center; gap: 10px; min-width: 0; }
.logo { font-weight: 700; font-size: 15px; letter-spacing: -.01em; }
.where { display: inline-flex; align-items: center; gap: 6px; color: var(--muted); }
.tabs { display: flex; gap: 2px; padding: 4px; border-radius: var(--r-panel); background: var(--sunken); }
.tabs button { position: relative; min-height: 32px; padding: 0 14px; border: 0; border-radius: var(--r-control); background: none; color: var(--muted); font-weight: 500;
  transition-property: background-color, color, box-shadow; transition-duration: 150ms; transition-timing-function: ease-out; }
.tabs button::after { content: ""; position: absolute; inset: -4px 0; }
.tabs button:hover { color: var(--ink); }
.tabs button[aria-current="page"] { background: var(--panel); color: var(--ink); box-shadow: var(--shadow-border); font-weight: 600; }
header .status { display: flex; align-items: center; gap: 10px; margin-left: auto; }
.chip { position: relative; height: 28px; padding: 0 12px; cursor: pointer; transition: box-shadow 150ms ease-out; }
.chip::after { content: ""; position: absolute; inset: -6px -2px; }
.chip:hover { box-shadow: var(--shadow-border-hover); }
main { padding: 16px 20px 48px; max-width: 1120px; margin: 0 auto; transition: opacity 150ms ease-out; }
main.busy { opacity: .72; }
.panel { background: var(--panel); border-radius: var(--r-panel); box-shadow: var(--shadow-border); }
.stack { display: grid; grid-template-columns: minmax(0, 1fr); gap: 12px; }
.narrow { width: 100%; max-width: 920px; margin-inline: auto; }
.empty { padding: 28px 16px; color: var(--muted); }

/* Notice: the outcome of the last action */
.notice { margin-bottom: 16px; padding: 12px 12px 12px 16px; border-radius: var(--r-panel); background: var(--panel); box-shadow: var(--shadow-border); border-left: 3px solid var(--ok); }
.notice.attn { border-left-color: var(--warn); }
.notice.error { border-left-color: var(--bad); }
.noticehead { display: flex; align-items: center; gap: 8px; }
.notice p { margin: 6px 0; }
.notice .commit { color: var(--muted); }
pre.entry { padding: 8px 10px; border-radius: var(--r-control); background: var(--sunken); white-space: pre; overflow-x: auto; }
ul.needs { list-style: none; margin: 8px 0; padding: 0; display: grid; gap: 6px; }
ul.needs li { padding: 8px 12px; border-radius: var(--r-control); background: var(--warn-bg); color: var(--warn); }
details { margin: 8px 0 2px; }
summary { cursor: pointer; width: fit-content; padding: 4px 6px; margin-left: -6px; border-radius: var(--r-inner); color: var(--muted); font-weight: 500; transition: background-color 150ms ease-out; }
summary:hover { background: var(--hover); }

/* Tables */
.scroll { overflow: auto hidden; }
table { border-collapse: collapse; width: 100%; }
th, td { padding: 6px 10px; text-align: left; vertical-align: middle; border-bottom: 1px solid var(--line); }
th { font-size: 12px; font-weight: 600; color: var(--muted); white-space: nowrap; }
tr:last-child > td, tr:last-child > th { border-bottom: 0; }

/* Reach */
.panel.grid { max-width: 920px; margin: 0 auto; }
.reachbar { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; padding: 10px 12px; border-bottom: 1px solid var(--line); }
.scopes { display: flex; gap: 2px; flex-wrap: wrap; min-width: 0; }
.scopebtn { position: relative; max-width: 22ch; min-height: 32px; padding: 0 12px; border: 0; border-radius: var(--r-control); background: none; color: var(--muted); font-weight: 500;
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap; transition-property: background-color, color; transition-duration: 100ms; transition-timing-function: ease-out; }
.scopebtn:hover { background: var(--hover); color: var(--ink); }
.scopebtn[aria-current="true"] { background: var(--repo-bg); color: var(--repo); font-weight: 600; }
details.pathfold { margin: 0; }
.pathfold summary { margin: 0; padding: 6px 8px; font-size: 13px; }
.pathfold[open] { flex-basis: 100%; order: 5; }
.openpath { display: flex; gap: 6px; max-width: 32rem; margin-top: 4px; }
.openpath input { flex: 1; min-width: 0; font-size: 13px; }
.reachbar input[type=search] { width: 12rem; max-width: 100%; }
.viewonly { margin: 0; padding: 8px 16px; background: var(--warn-bg); color: var(--warn); }
table.reach td { padding: 6px 8px; }
table.reach th.agent, table.reach td.cellcol { width: 108px; padding-left: 4px; padding-right: 4px; text-align: center; }
table.reach tr.group th { padding: 12px 12px 4px; background: none; font-size: 11.5px; text-transform: uppercase; letter-spacing: .05em; }
th.item { position: sticky; left: 0; z-index: 1; min-width: 15ch; padding-left: 12px; background: var(--panel); font-size: 13px; color: var(--ink); font-weight: 400; white-space: normal; }
table.reach tr:first-child th:first-child { position: sticky; left: 0; z-index: 1; background: var(--panel); }
th.allhead { position: relative; }
th.item button { position: relative; padding: 2px 4px; margin-left: -4px; border: 0; border-radius: var(--r-inner); background: none; font-family: var(--mono); font-size: 13px; text-align: left; overflow-wrap: anywhere;
  text-decoration: underline dotted transparent; text-underline-offset: 3px; transition-property: background-color, text-decoration-color; transition-duration: 100ms; transition-timing-function: ease-out; }
th.item button::after { content: ""; position: absolute; inset: -8px -4px; }
th.item button:hover { background: var(--hover); text-decoration-color: var(--faint); cursor: help; }
.partial { margin-left: 6px; font-size: 11.5px; color: var(--muted); white-space: nowrap; font-variant-numeric: tabular-nums; }
.cell { position: relative; display: inline-flex; align-items: center; justify-content: center; gap: 4px; min-width: 64px; height: 28px; padding: 0 10px; border: 1px solid transparent; border-radius: var(--r-chip);
  font-size: 12.5px; font-weight: 600; background: var(--hover); color: var(--muted); transition-property: border-color, background-color; transition-duration: 100ms; transition-timing-function: ease-out; }
button.cell::after { content: ""; position: absolute; inset: -6px -4px; }
button.cell:hover { border-color: currentColor; }
.cell[aria-disabled="true"] { cursor: help; }
.cell[aria-disabled="true"]:hover { border-color: transparent; }
.cell.on { background: color-mix(in srgb, var(--on-bg) 55%, transparent); color: var(--on); font-weight: 500; }
.cell.observed { background: color-mix(in srgb, var(--on-bg) 55%, transparent); color: var(--on); opacity: .65; }
.cell.off { background: var(--off-bg); border-color: color-mix(in srgb, var(--off) 50%, transparent); color: var(--off); }
.cell.repo { background: var(--repo-bg); color: var(--repo); }
.cell.plugin { background: var(--plugin-bg); color: var(--plugin); }
.cell.unset { background: none; border-color: var(--line); color: var(--faint); }
.cell.na { background: var(--na-bg); color: var(--faint); }
.cell.static { min-width: 0; height: 22px; padding: 0 7px; cursor: default; }
.mark { display: inline-grid; place-items: center; min-width: 16px; height: 16px; padding: 0 3px; border-radius: var(--r-inner); background: color-mix(in srgb, currentColor 16%, transparent); font-size: 10px; font-weight: 700; color: inherit; }
.legend .mark { color: var(--muted); margin-right: 4px; }
.rowall { width: 1%; white-space: nowrap; }
.allbtn { position: relative; height: 28px; padding: 0 8px; border: 0; border-radius: var(--r-chip); background: none; color: var(--muted); font-size: 12.5px; white-space: nowrap;
  transition-property: background-color, color; transition-duration: 100ms; transition-timing-function: ease-out; }
.allbtn::after { content: ""; position: absolute; inset: -6px -2px; }
.allbtn:hover { background: var(--hover); color: var(--ink); }
.legend { display: flex; gap: 6px 16px; flex-wrap: wrap; align-items: center; padding: 10px 12px; border-top: 1px solid var(--line); color: var(--muted); font-size: 12.5px; }
.legend > span { display: inline-flex; align-items: center; gap: 6px; }
.legend .hint { flex: 1 1 auto; }

/* Sources */
.source .sourcehead, .sectionhead { display: flex; align-items: center; gap: 8px 12px; flex-wrap: wrap; }
.source .sourcehead { padding: 12px 16px; border-bottom: 1px solid var(--line); }
.sourcehead .title, .sectionhead .title { flex: 1; min-width: 14ch; }
.source h2, .section h2 { margin: 0; font-size: 15px; display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.source .meta { margin: 4px 0 0; font-size: 13px; color: var(--muted); }
.source .meta code { color: var(--ink); }
.repo { display: flex; align-items: center; gap: 8px; min-width: 0; }
.repo .tail { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.sourcefoot { display: flex; align-items: center; gap: 4px 12px; flex-wrap: wrap; padding: 8px 16px; border-top: 1px solid var(--line); font-size: 13px; }
.chips { list-style: none; margin: 0; padding: 0; display: flex; flex-wrap: wrap; align-items: center; gap: 6px; }
.chip2 { display: inline-flex; align-items: center; gap: 6px; min-height: 26px; padding: 0 8px; border-radius: var(--r-chip); background: var(--sunken); box-shadow: inset 0 0 0 1px var(--line); font-size: 12.5px; }
.chip2.quiet { color: var(--muted); }
.chip2.changed { background: var(--warn-bg); color: var(--warn); box-shadow: none; }
.chip2 .note { font-size: 11.5px; font-weight: 600; color: var(--warn); }
.chip2.changed .note::before { content: "· "; }
.section .title p { margin: 0; font-size: 13px; }
.pills { display: flex; gap: 6px; flex-wrap: wrap; }
.sourceactions { display: flex; gap: 8px; flex-wrap: wrap; }
dl.kv { display: grid; grid-template-columns: max-content minmax(0, 1fr); align-items: center; gap: 8px 20px; margin: 0; padding: 12px 16px; }
dl.kv dt { color: var(--muted); }
dl.kv dd { margin: 0; overflow-wrap: anywhere; }
.diff { margin: 0; padding: 12px 16px 16px; border-top: 1px solid var(--line); }
.diff h3, .section h3, dialog h3 { margin: 14px 0 6px; font-size: 12px; text-transform: uppercase; letter-spacing: .05em; color: var(--muted); }
.diff p { margin: 0 0 6px; }
ul.commits, ul.files { list-style: none; margin: 0; padding: 0; display: grid; gap: 4px; }
ul.commits li { display: flex; gap: 10px; }
pre.patch { max-height: 360px; overflow: auto; padding: 10px 12px; border-radius: var(--r-control); background: var(--sunken); white-space: pre; }
pre.patch .add { color: var(--ok); }
pre.patch .del { color: var(--bad); }
pre.patch .hunk, pre.patch .meta { color: var(--muted); }
td.items code { display: inline-block; padding: 0 5px; border-radius: var(--r-inner); background: var(--sunken); }
td.items .sep { color: var(--muted); }

/* Health */
.section { padding: 14px 16px; }
.section > .error, .section > .muted { margin: 10px 0 0; }
.pair { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(360px, 100%), 1fr)); gap: 12px; align-items: start; }
.pair > * { min-width: 0; }
table.devicetable { margin-top: 6px; }
table.devicetable th, table.devicetable td { vertical-align: top; padding-top: 8px; padding-bottom: 8px; }
table.devicetable th:first-child, table.devicetable td:first-child { padding-left: 0; }
table.devicetable th[scope="row"] { color: var(--ink); font-size: 14px; }
table.devicetable .name { font-weight: 600; }
table.devicetable details { margin: 0; }
table.devicetable summary { margin-top: -4px; }
table.devicetable .group h3 { margin: 6px 0 2px; }
table.devicetable .group ul { margin: 0; padding-left: 18px; }
ul.inline { list-style: none; margin: 0; padding: 0; display: grid; gap: 2px; }
.when { display: inline-flex; align-items: center; gap: 6px; }
ul.stores { margin-top: 10px; }
ul.facts { list-style: none; margin: 10px 0 0; padding: 0; display: flex; flex-wrap: wrap; gap: 4px 16px; color: var(--muted); font-size: 13px; }

/* Health: Needs you */
.needspanel { position: relative; }
.needspanel::before { content: ""; position: absolute; left: 0; top: 14px; bottom: 14px; width: 3px; border-radius: 0 2px 2px 0; background: var(--mark-warn); }
.needspanel h2 .count { display: inline-grid; place-items: center; min-width: 20px; height: 20px; padding: 0 6px; border-radius: 999px; background: var(--warn-bg); color: var(--warn); font-size: 12px; }
.needspanel ul.needs { margin: 10px 0 0; }
.needspanel ul.needs li { display: flex; align-items: center; gap: 8px 12px; flex-wrap: wrap; padding: 8px 10px 8px 12px; background: var(--sunken); color: var(--ink); box-shadow: inset 0 0 0 1px var(--line); }
.needtext { flex: 1 1 28ch; min-width: 0; }
.needacts { display: flex; gap: 6px; margin-left: auto; }
.needtext code, .notes code { padding: 1px 5px; border-radius: var(--r-inner); background: var(--hover); overflow-wrap: anywhere; }
.needsok { padding: 10px 16px; }
.okline { display: flex; align-items: center; gap: 4px 10px; flex-wrap: wrap; }
.okline .muted { font-size: 13px; }
p.notes { display: flex; flex-wrap: wrap; align-items: baseline; gap: 2px 8px; margin: 8px 0 0; font-size: 12.5px; color: var(--muted); }
.noteslabel { font-weight: 600; }

/* Health: KPI strip */
.kpis { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); }
.kpi { display: grid; grid-template-columns: minmax(0, 1fr) auto; grid-template-areas: "label sub" "value value"; align-items: baseline; column-gap: 8px; min-width: 0; padding: 8px 14px; }
.kpi + .kpi { border-left: 1px solid var(--line); }
.kpilabel { grid-area: label; display: flex; align-items: center; gap: 6px; min-width: 0; font-size: 12px; color: var(--muted); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.kpisub { grid-area: sub; font-size: 12px; color: var(--muted); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; font-variant-numeric: tabular-nums; }
.kpivalue { grid-area: value; font-size: 20px; line-height: 26px; font-weight: 600; letter-spacing: -.01em; white-space: nowrap; }

/* Health: charts (series blue, critical red and warning amber, validated in both modes) */
.charts { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(300px, 100%), 1fr)); gap: 12px; }
.chart { position: relative; padding: 12px 14px; min-width: 0; }
.charthead { display: flex; align-items: baseline; gap: 4px 12px; flex-wrap: wrap; margin-bottom: 8px; }
.charttitle { margin: 0; font-size: 14px; font-weight: 600; }
.charttitle .muted { font-weight: 400; }
.chart .legend { margin-left: auto; padding: 0; border: 0; gap: 4px 10px; font-size: 12px; }
.swatch { display: inline-block; width: 10px; height: 10px; border-radius: 2px; }
.s1 { background: var(--s1); }
.bad { background: var(--mark-bad); }
.amber { background: var(--mark-warn); }
.plotwrap { display: grid; grid-template-columns: auto minmax(0, 1fr); grid-template-rows: 110px auto; column-gap: 8px; }
.yaxis { position: relative; min-width: 2ch; font-size: 11px; color: var(--muted); font-variant-numeric: tabular-nums; }
.yaxis span { position: absolute; right: 0; translate: 0 -50%; }
.plot { position: relative; display: flex; border-bottom: 1px solid var(--axis); }
.plot .grid { position: absolute; left: 0; right: 0; height: 1px; background: var(--line); pointer-events: none; }
.slot { position: relative; flex: 1; display: flex; justify-content: center; border-radius: var(--r-inner); transition: background-color 100ms ease-out; }
.slot:hover, .slot:focus-visible { background: color-mix(in srgb, var(--ink) 6%, transparent); }
.slot:focus-visible { outline-offset: -2px; }
.colstack { width: min(24px, 70%); height: 100%; display: flex; flex-direction: column-reverse; gap: 2px; }
.seg { width: 100%; flex: none; min-height: 4px; }
.seg:last-child { border-radius: 4px 4px 0 0; }
.xaxis { grid-column: 2; display: flex; margin-top: 6px; font-size: 11px; color: var(--muted); }
.xaxis span { flex: 1; text-align: center; white-space: nowrap; }
.tip { position: absolute; top: -6px; z-index: 2; translate: -50% -100%; padding: 8px 10px; border-radius: var(--r-control); background: var(--panel); box-shadow: var(--shadow-raised); font-size: 12.5px; white-space: nowrap; pointer-events: none; }
.tipday { margin-bottom: 4px; color: var(--muted); }
.tiprow { display: flex; align-items: center; gap: 6px; font-variant-numeric: tabular-nums; }
.tiprow .key { width: 10px; height: 2px; border-radius: 1px; }
.tiprow span:last-child { color: var(--muted); }
.chart .empty { padding: 20px 0; }

/* Health: activity */
.check { display: inline-flex; align-items: center; gap: 6px; font-size: 13px; color: var(--muted); cursor: pointer; }
.check input { width: 16px; height: 16px; min-height: 0; margin: 0; padding: 0; accent-color: var(--accent); }
table.activity { margin-top: 6px; }
table.activity td { font-size: 13px; }
table.activity td:first-child { white-space: nowrap; color: var(--muted); }
table.activity th.c-when { width: 7rem; }
table.activity th.c-item { width: 28%; }
table.activity th.c-who { width: 20%; }
table.activity .pill { height: 20px; margin-left: 6px; }
.times { font-weight: 600; color: var(--warn); }
tr.commitrow td { background: var(--sunken); }
.linkbtn.more { margin-top: 8px; }

/* Dialogs */
dialog { width: min(760px, calc(100vw - 32px)); max-height: calc(100dvh - 48px); padding: 0; border: 0; border-radius: 16px; background: var(--panel); color: var(--ink); box-shadow: var(--shadow-raised); }
dialog[open] { display: flex; flex-direction: column; animation: dialog-in 180ms var(--ease); }
dialog::backdrop { background: oklch(0.15 0.01 260 / 0.45); animation: fade-in 180ms ease-out; }
dialog .body { padding: 20px 22px 8px; overflow: auto; }
dialog h2 { margin: 0 0 4px; font-size: 17px; }
h2 code { font-size: .95em; }
dialog .body > p { margin: 0 0 12px; }
dialog .actions { display: flex; gap: 8px; justify-content: flex-end; padding: 14px 22px; border-top: 1px solid var(--line); }
@keyframes dialog-in { from { opacity: 0; translate: 0 8px; } }
@keyframes fade-in { from { opacity: 0; } }

/* Token form */
.login { max-width: 440px; margin: 14vh auto; padding: 28px; }
.login h1 { margin: 0 0 8px; font-size: 20px; }
.login input { width: 100%; margin: 6px 0 14px; font-family: var(--mono); }

@media (max-width: 900px) {
  .kpi { grid-template-columns: minmax(0, 1fr); grid-template-areas: "label" "value" "sub"; }
}
@media (max-width: 760px) {
  header { position: static; padding: 10px 16px; gap: 8px 12px; }
  .kpi { padding: 8px 10px; }
  .kpivalue { font-size: 18px; line-height: 24px; }
  .full { display: none; }
  .short { display: inline; }
  table.reach th.agent, table.reach td.cellcol { width: 44px; padding: 4px 2px; }
  .cell:not(.static) { min-width: 0; width: 40px; padding: 0; font-size: 11.5px; }
  th.item { min-width: 0; padding-left: 10px; }
  th.item button { font-size: 12.5px; }
  .partial { display: block; margin-left: 0; }
  table.reach td.rowall { padding: 4px; }
  .allbtn { padding: 0 4px; font-size: 11.5px; }
  .needtext { flex-basis: 100%; }
  .brand { flex: 1; }
  header .status { margin-left: 0; }
  .tabs { order: 3; width: 100%; }
  .tabs button { flex: 1; }
  main { padding: 16px 16px 40px; }
  .reachbar input[type=search] { width: 100%; }
  .login { margin: 10vh 16px; }
}
@media (max-width: 600px) {
  dl.kv { grid-template-columns: minmax(0, 1fr); gap: 2px; }
  dl.kv dd { margin-bottom: 8px; }
}
@media (prefers-reduced-motion: reduce) {
  *, *::before, *::after { animation: none !important; transition-duration: 0ms !important; }
}
</style>
</head>
<body>
<div id="app"></div>
<script type="module" src="/client.js"></script>
</body>
</html>
`;
