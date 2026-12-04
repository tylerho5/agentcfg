import { PICKER_CSS, PICKER_HTML, SYSTEMS, SYSTEMS_CSS } from "./systems.js";

// The dashboard's HTML shell. client.js fills #app; nothing here loads from outside the server.
export const PAGE = `<!doctype html>
<html lang="en" data-ds="${SYSTEMS[0].id}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="theme-color" media="(prefers-color-scheme: light)" content="#ffffff">
<meta name="theme-color" media="(prefers-color-scheme: dark)" content="#0e0f11">
<title>agentcfg dashboard</title>
<style>
:root {
  --bg: #ffffff; --raised: #ffffff; --sunken: #f5f5f5; --hover: #f2f2f2;
  --ink: #171717; --muted: #666666; --faint: #a3a3a3; --line: #ebebeb; --line-strong: #d4d4d4;
  --accent: #1d63d6; --ring: #1d63d6; --primary: #171717; --primary-ink: #ffffff;
  --ok: #18794e; --warn: #a14f00; --bad: #c4282d; --plugin: #6e45b8;
  --s1: #257de0; --mark-bad: #dc3c3d; --mark-warn: #d68a00; --axis: #c2c2c2;
  --shadow-raised: 0 0 0 1px oklch(0 0 0 / 0.08), 0 4px 8px -2px oklch(0 0 0 / 0.06), 0 16px 32px -8px oklch(0 0 0 / 0.16);
  --sans: system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
  --mono: ui-monospace, "SF Mono", "Cascadia Mono", "JetBrains Mono", Menlo, Consolas, monospace;
  --ease: cubic-bezier(0.23, 1, 0.32, 1);
  --col: 1120px;
  color-scheme: light;
}
@media (prefers-color-scheme: dark) {
  :root {
    --bg: #0e0f11; --raised: #17181b; --sunken: #16171a; --hover: #1c1d21;
    --ink: #ededed; --muted: #a1a1a1; --faint: #6e6e6e; --line: #232428; --line-strong: #36383d;
    --accent: #6ea8ff; --ring: #6ea8ff; --primary: #ededed; --primary-ink: #0e0f11;
    --ok: #4cc38a; --warn: #f0a93b; --bad: #ff6b6b; --plugin: #b794f6;
    --s1: #338ced; --mark-bad: #dc3c3d; --mark-warn: #e0a030; --axis: #474747;
    --shadow-raised: 0 0 0 1px oklch(1 0 0 / 0.1), 0 16px 40px -8px oklch(0 0 0 / 0.7);
    color-scheme: dark;
  }
}
* { box-sizing: border-box; }
html { -webkit-font-smoothing: antialiased; -moz-osx-font-smoothing: grayscale; -webkit-text-size-adjust: 100%; -webkit-tap-highlight-color: transparent; }
body { margin: 0; background: var(--bg); color: var(--ink); font: 14px/1.5 var(--sans); }
h1, h2, h3 { text-wrap: balance; }
p, li, dd { text-wrap: pretty; }
table, .pill, .when, time, .commits code, .kpi, .partial, .count { font-variant-numeric: tabular-nums; }
button, input, select { font: inherit; color: inherit; }
button { cursor: pointer; touch-action: manipulation; }
button:disabled { cursor: not-allowed; opacity: .5; }
code, pre { font-family: var(--mono); font-size: 12.5px; }
pre { margin: 6px 0; white-space: pre-wrap; overflow-wrap: anywhere; }
a { color: inherit; }
:where(button, a, input, select, summary, [tabindex]):focus-visible { outline: 2px solid var(--ring); outline-offset: 2px; }
input, select { height: 32px; padding: 0 10px; border: 1px solid var(--line-strong); border-radius: 6px; background: transparent; transition: border-color 120ms ease; }
.muted { color: var(--muted); }
.error { color: var(--bad); }
.spacer { flex: 1; }
.sr { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }
.nowrap { white-space: nowrap; }
.short { display: none; }
abbr.short { text-decoration: none; }
.dot { display: inline-block; flex: none; width: 7px; height: 7px; border-radius: 50%; background: var(--line-strong); }
.dot.ok { background: var(--ok); }
.dot.warn { background: var(--mark-warn); }

/* Controls */
.btn { position: relative; display: inline-flex; align-items: center; justify-content: center; height: 32px; padding: 0 12px; border: 1px solid var(--line-strong); border-radius: 6px; background: transparent; font-size: 13px; font-weight: 500; white-space: nowrap; user-select: none;
  transition-property: background-color, border-color, scale; transition-duration: 120ms; transition-timing-function: ease; }
.btn:active:not(:disabled) { scale: 0.96; }
.btn.primary { border-color: var(--primary); background: var(--primary); color: var(--primary-ink); }
.btn::after, .iconbtn::after { content: ""; position: absolute; inset: -4px; }
.btn.small { height: 26px; padding: 0 9px; font-size: 12.5px; }
.linkbtn { position: relative; padding: 3px 6px; border: 0; border-radius: 4px; background: none; color: var(--muted); font-size: 13px; user-select: none;
  transition-property: color, background-color, scale; transition-duration: 120ms; transition-timing-function: ease; }
.linkbtn::after { content: ""; position: absolute; inset: -6px -2px; }
.linkbtn:active:not(:disabled) { scale: 0.96; }
.iconbtn { position: relative; display: inline-grid; place-items: center; width: 28px; height: 28px; border: 0; border-radius: 6px; background: none; color: var(--muted); transition: color 120ms ease, background-color 120ms ease; }
/* Status reads as a colored mark beside plain text, so the same pill works in a table, a heading or the header. */
.pill { display: inline-flex; align-items: center; gap: 6px; border: 0; background: none; padding: 0; font-size: 12.5px; font-weight: 500; white-space: nowrap; color: var(--muted); }
.pill::before { content: ""; flex: none; width: 7px; height: 7px; border-radius: 50%; background: var(--line-strong); }
.pill code { font-size: 12px; }
.pill.hub::before, .pill.planned::before, .pill.modified::before { background: var(--accent); }
.pill.applied::before, .pill.no_change::before, .pill.added::before { background: var(--ok); }
.pill.refused::before, .pill.conflict::before, .pill.deleted::before, .pill.error::before { background: var(--mark-bad); }
.pill.warn::before { background: var(--mark-warn); }
.pill.quiet::before { background: var(--ok); }
a.pill { text-decoration: none; }
a.pill::before { display: none; }

/* Shell: the header and main share one column, so the wordmark sits on the content's left edge. */
header { position: sticky; top: 0; z-index: 2; display: flex; align-items: center; gap: 0 28px; flex-wrap: wrap; min-height: 52px; padding: 0 calc(max(0px, (100% - var(--col)) / 2) + 20px);
  background: color-mix(in srgb, var(--bg) 88%, transparent); backdrop-filter: blur(12px) saturate(160%); border-bottom: 1px solid var(--line); }
.brand { display: flex; align-items: baseline; gap: 10px; min-width: 0; }
.logo { font-family: var(--mono); font-weight: 600; font-size: 14px; letter-spacing: -.02em; }
.where { display: inline-flex; align-items: center; gap: 6px; color: var(--muted); font-size: 13px; }
.tabs { display: flex; align-self: stretch; gap: 20px; }
.tabs button { position: relative; padding: 0; border: 0; background: none; color: var(--muted); font-size: 14px; font-weight: 500; transition: color 120ms ease; }
.tabs button[aria-current="page"] { color: var(--ink); box-shadow: inset 0 -2px 0 var(--ink); }
header .status { display: flex; align-items: center; gap: 16px; margin-left: auto; }
.chip { position: relative; height: 32px; padding: 0 2px; color: var(--ink); font-size: 13px; cursor: pointer; }
.chip.quiet { color: var(--muted); }
.chip::after { content: ""; position: absolute; inset: -4px -6px; }
main { max-width: var(--col); margin: 0 auto; padding: 8px 20px 64px; transition: opacity 150ms ease; }
main.busy { opacity: .6; }
.panel { background: none; }
.stack { display: grid; grid-template-columns: minmax(0, 1fr); }
.stack > * { padding-block: 24px; }
.stack > * + * { border-top: 1px solid var(--line); }
.narrow { width: 100%; max-width: 920px; }
.empty { padding: 24px 0; color: var(--muted); }
main > .section { padding-top: 28px; }
main > .section > p { margin: 6px 0 0; }

/* Notice: the outcome of the last action */
.notice { margin: 16px 0 8px; padding: 12px 16px; border-radius: 8px; background: var(--sunken); }
/* The notice spans the view it reports on, no wider. */
.view-reach > .notice, .view-sources > .notice { max-width: 920px; }
.noticehead { display: flex; align-items: center; gap: 12px; min-height: 28px; }
.noticehead strong { font-weight: 600; }
.notice p { margin: 4px 0; }
.notice .commit { color: var(--muted); }
.notice .commit code { color: var(--ink); }
pre.entry { padding: 8px 10px; border: 1px solid var(--line); border-radius: 6px; background: transparent; white-space: pre; overflow-x: auto; }
ul.needs { list-style: none; margin: 8px 0; padding: 0; }
ul.needs li { position: relative; padding: 2px 0 2px 16px; }
ul.needs li::before { content: ""; position: absolute; left: 2px; top: .62em; width: 6px; height: 6px; border-radius: 50%; background: var(--mark-warn); }
details { margin: 8px 0 2px; }
summary { cursor: pointer; width: fit-content; padding: 2px 4px; margin-left: -4px; border-radius: 4px; color: var(--muted); font-size: 13px; font-weight: 500; transition: color 120ms ease; }

/* Tables */
.scroll { overflow: auto hidden; }
table { border-collapse: collapse; width: 100%; }
th, td { padding: 8px 12px; text-align: left; vertical-align: baseline; border-bottom: 1px solid var(--line); }
th:first-child, td:first-child { padding-left: 0; }
th { font-size: 12px; font-weight: 500; color: var(--muted); white-space: nowrap; }
tr:last-child > td, tr:last-child > th { border-bottom: 0; }

/* Reach */
.panel.grid { max-width: 920px; padding-top: 16px; }
.reachbar { display: flex; align-items: center; gap: 8px 12px; flex-wrap: wrap; padding-bottom: 12px; border-bottom: 1px solid var(--line); }
.scopes { display: flex; gap: 2px; flex-wrap: wrap; min-width: 0; margin-left: -10px; }
.scopebtn { position: relative; max-width: 24ch; height: 30px; padding: 0 10px; border: 0; border-radius: 6px; background: none; color: var(--muted); font-size: 13.5px; font-weight: 500;
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap; transition: background-color 120ms ease, color 120ms ease; }
.scopebtn[aria-current="true"] { background: var(--sunken); color: var(--ink); }
details.pathfold { margin: 0; }
.pathfold summary { margin: 0; padding: 4px 6px; }
.pathfold[open] { flex-basis: 100%; order: 5; }
.openpath { display: flex; gap: 6px; max-width: 32rem; margin-top: 4px; }
.openpath input { flex: 1; min-width: 0; font-size: 13px; }
.reachbar input[type=search] { width: 12rem; max-width: 100%; font-size: 13px; }
.reachbar select { font-size: 13px; }
.viewonly { margin: 0; padding: 10px 0; border-bottom: 1px solid var(--line); color: var(--warn); font-size: 13px; }
table.reach td { padding: 4px 6px; vertical-align: middle; }
table.reach th.agent, table.reach td.cellcol { width: 96px; padding-left: 4px; padding-right: 4px; }
table.reach th.agent { padding-left: 16px; font-size: 12px; }
table.reach tr.group th { padding: 20px 0 6px; font-size: 12px; font-weight: 600; color: var(--muted); }
table.reach tr:not(.group) > * { transition: background-color 80ms ease; }
th.item { position: sticky; left: 0; z-index: 1; min-width: 15ch; word-spacing: 6px; padding-left: 0; background: var(--bg); font-size: 13px; color: var(--ink); font-weight: 400; white-space: normal; vertical-align: middle; }
table.reach tr:first-child th:first-child { position: sticky; left: 0; z-index: 1; background: var(--bg); }
th.allhead { position: relative; }
th.item button { position: relative; padding: 2px 4px; margin-left: -4px; border: 0; border-radius: 4px; background: none; font-family: var(--mono); font-size: 13px; text-align: left; overflow-wrap: anywhere;
  text-decoration: underline dotted transparent; text-underline-offset: 3px; transition: text-decoration-color 120ms ease; }
th.item button::after { content: ""; position: absolute; inset: -8px -4px; }
.partial { font-size: 12px; word-spacing: normal; color: var(--muted); white-space: nowrap; }
/* A cell is a mark and a word in a fixed-width slot, so the marks line up down each column. */
.cell { position: relative; display: inline-flex; align-items: center; gap: 7px; width: 80px; height: 28px; padding: 0 0 0 12px; border: 1px solid transparent; border-radius: 6px; background: none;
  font-size: 13px; color: var(--ink); user-select: none; transition-property: border-color, background-color, scale; transition-duration: 120ms; transition-timing-function: ease; }
.cell::before { content: ""; flex: none; width: 7px; height: 7px; border-radius: 50%; background: var(--line-strong); }
button.cell::after { content: ""; position: absolute; inset: -4px -4px; }
button.cell:active:not([aria-disabled="true"]) { scale: 0.96; }
.cell[aria-disabled="true"] { cursor: help; }
.cell.on::before { background: var(--ok); }
.cell.observed { color: var(--muted); }
.cell.observed::before { background: none; box-shadow: inset 0 0 0 1.5px var(--ok); }
.cell.off { color: var(--muted); }
.cell.off::before { background: var(--mark-bad); }
.cell.repo::before { background: var(--accent); }
.cell.plugin::before { background: var(--plugin); }
.cell.unset { color: var(--faint); }
.cell.unset::before { visibility: hidden; }
.cell.na { color: var(--faint); cursor: default; }
.cell.na::before { visibility: hidden; }
.cell.static { width: auto; height: 20px; padding: 0; border: 0; cursor: default; }
.mark { display: inline-grid; place-items: center; min-width: 14px; height: 14px; padding: 0 2px; border: 1px solid var(--line-strong); border-radius: 3px; font: 600 9.5px/1 var(--mono); color: var(--muted); }
.legend .mark { margin-right: 2px; }
.rowall { width: 1%; white-space: nowrap; text-align: right; }
.allbtn { position: relative; height: 28px; padding: 0 8px; border: 0; border-radius: 6px; background: none; color: var(--muted); font-size: 12.5px; white-space: nowrap; user-select: none;
  transition-property: background-color, color, scale; transition-duration: 120ms; transition-timing-function: ease; }
.allbtn::after { content: ""; position: absolute; inset: -4px 0; }
.allbtn:active:not(:disabled) { scale: 0.96; }
.legend { display: flex; gap: 6px 20px; flex-wrap: wrap; align-items: center; padding: 14px 0 0; border-top: 1px solid var(--line); color: var(--muted); font-size: 12.5px; }
.legend > span { display: inline-flex; align-items: center; gap: 6px; }
.legend .hint { flex: 1 1 auto; }
.legend .cell.static { color: inherit; }

/* Sources */
.source .sourcehead, .sectionhead { display: flex; align-items: center; gap: 8px 16px; flex-wrap: wrap; }
.sourcehead .title, .sectionhead .title { flex: 1; min-width: 14ch; }
.source h2 { margin: 0; display: flex; align-items: baseline; gap: 6px 14px; flex-wrap: wrap; font-size: 16px; font-weight: 600; }
.source h2 > code { font-size: 15px; letter-spacing: -.01em; overflow-wrap: anywhere; }
.section h2 { margin: 0; display: flex; align-items: baseline; gap: 8px; font-size: 15px; font-weight: 600; letter-spacing: -.01em; }
.source .meta { margin: 4px 0 0; font-size: 13px; color: var(--muted); }
.source .meta code { color: var(--ink); }
.repo { display: flex; align-items: center; gap: 10px; min-width: 0; }
.repo .tail { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.sourcefoot { display: flex; align-items: center; gap: 4px 8px; flex-wrap: wrap; margin-top: 4px; font-size: 13px; }
.sourcefoot > .muted { margin-right: 8px; }
.sourcefoot .linkbtn:first-of-type { margin-left: auto; }
.chips { list-style: none; margin: 0; padding: 0; display: flex; flex-wrap: wrap; align-items: baseline; gap: 4px 18px; }
.chip2 { display: inline-flex; align-items: center; gap: 7px; font-size: 13px; }
.chip2 code { font-size: 12.5px; }
.chip2.quiet { color: var(--muted); }
.chip2.changed code { color: var(--warn); }
.chip2 .note { font-size: 12px; color: var(--warn); }
.section .title p { margin: 0; font-size: 13px; }
.pills { display: flex; gap: 6px; flex-wrap: wrap; }
.sourceactions { display: flex; gap: 8px; flex-wrap: wrap; }
dl.kv { display: grid; grid-template-columns: 7rem minmax(0, 1fr); align-items: baseline; gap: 10px 16px; margin: 16px 0; font-size: 13px; }
dl.kv dt { color: var(--muted); }
dl.kv dd { margin: 0; overflow-wrap: anywhere; }
.diff { margin: 16px 0 0; padding-top: 16px; border-top: 1px dashed var(--line-strong); font-size: 13px; }
.diff h3, .section h3, dialog h3 { margin: 16px 0 6px; font-size: 12px; font-weight: 600; color: var(--muted); }
.diff p { margin: 0 0 6px; }
.diff summary .pill { margin-left: 8px; }
ul.commits, ul.files { list-style: none; margin: 0; padding: 0; display: grid; gap: 4px; }
ul.commits li { display: flex; gap: 12px; }
ul.commits code { color: var(--muted); }
pre.patch { max-height: 360px; overflow: auto; padding: 10px 12px; border: 1px solid var(--line); border-radius: 6px; background: var(--sunken); white-space: pre; line-height: 1.55; }
pre.patch .add { color: var(--ok); }
pre.patch .del { color: var(--bad); }
pre.patch .hunk, pre.patch .meta { color: var(--muted); }
td.items .sep { color: var(--muted); }

/* Health */
.section > .error, .section > .muted { margin: 10px 0 0; }
.sectionhead { margin-bottom: 8px; }
.sectionhead > .linkbtn, .okline > .linkbtn { margin-right: -6px; }
.pair { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(360px, 100%), 1fr)); gap: 24px 48px; align-items: start; }
.pair > * { min-width: 0; }
table.devicetable th, table.devicetable td { vertical-align: top; }
table.devicetable th[scope="row"] { color: var(--ink); font-size: 14px; font-weight: 400; }
table.devicetable .name { font-weight: 500; overflow-wrap: anywhere; }
table.devicetable .pill { margin-left: 8px; }
table.devicetable details { margin: 0; }
table.devicetable summary { margin-top: -2px; }
table.devicetable .group h3 { margin: 6px 0 2px; }
table.devicetable .group ul { margin: 0; padding-left: 18px; }
table.devicetable code { overflow-wrap: anywhere; }
ul.inline { list-style: none; margin: 0; padding: 0; display: grid; gap: 2px; }
.when { display: inline-flex; align-items: center; gap: 6px; }
ul.stores { margin-top: 4px; flex-direction: column; align-items: stretch; gap: 0; }
ul.stores .chip2 { display: flex; gap: 10px; padding: 7px 0; border-bottom: 1px solid var(--line); }
ul.stores .chip2 code { flex: 1; min-width: 0; overflow-wrap: anywhere; }
ul.stores .chip2 .muted { font-size: 12.5px; }
ul.facts { list-style: none; margin: 12px 0 0; padding: 0; display: flex; flex-wrap: wrap; gap: 4px 20px; color: var(--muted); font-size: 13px; }

/* Health: Needs you */
.needspanel h2::before { content: ""; align-self: center; width: 7px; height: 7px; border-radius: 50%; background: var(--mark-warn); }
.needspanel h2 .count { color: var(--warn); font-weight: 600; }
.needspanel ul.needs { margin: 4px 0 0; }
.needspanel ul.needs li { display: flex; align-items: center; gap: 8px 16px; flex-wrap: wrap; min-height: 48px; padding: 8px 0; border-bottom: 1px solid var(--line); }
.needspanel ul.needs li::before { display: none; }
.needtext { flex: 1 1 28ch; min-width: 0; }
.needacts { display: flex; gap: 6px; margin-left: auto; }
.needtext code, .notes code { padding: 1px 4px; border-radius: 4px; background: var(--sunken); font-size: 12px; overflow-wrap: anywhere; }
.okline { display: flex; align-items: center; gap: 4px 12px; flex-wrap: wrap; min-height: 28px; }
.okline strong { font-weight: 600; }
.okline .muted { font-size: 13px; }
p.notes { display: flex; flex-wrap: wrap; align-items: baseline; gap: 2px 8px; margin: 12px 0 0; font-size: 12.5px; color: var(--muted); }
.noteslabel { font-weight: 600; color: var(--ink); }

/* Health: figures */
.kpis { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); padding-top: 28px; }
.kpi { display: grid; grid-template-columns: minmax(0, 1fr); grid-template-areas: "label" "value" "sub"; align-content: start; min-width: 0; padding: 0 24px; }
.kpi:first-child { padding-left: 0; }
.kpi + .kpi { border-left: 1px solid var(--line); }
.kpilabel { grid-area: label; display: flex; align-items: center; gap: 7px; min-width: 0; font-size: 12.5px; color: var(--muted); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.kpivalue { grid-area: value; margin-top: 4px; font-size: 30px; line-height: 36px; font-weight: 600; letter-spacing: -.03em; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.kpisub { grid-area: sub; min-height: 18px; font-size: 12.5px; line-height: 18px; color: var(--muted); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }

/* Health: charts (series blue, critical red and warning amber, validated in both modes) */
.charts { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(300px, 100%), 1fr)); gap: 24px 48px; }
.chartwait { min-height: 176px; margin: 0; }
.chartwait.error { min-height: 0; }
.chart { position: relative; min-width: 0; }
.charthead { display: flex; align-items: baseline; gap: 4px 12px; flex-wrap: wrap; margin-bottom: 12px; }
.charttitle { margin: 0; font-size: 13px; font-weight: 600; }
.charttitle .muted { font-weight: 400; }
.chart .legend { margin-left: auto; padding: 0; border: 0; gap: 4px 12px; font-size: 12px; }
.swatch { display: inline-block; width: 8px; height: 8px; border-radius: 2px; }
.s1 { background: var(--s1); }
.bad { background: var(--mark-bad); }
.amber { background: var(--mark-warn); }
.plotwrap { display: grid; grid-template-columns: auto minmax(0, 1fr); grid-template-rows: 120px auto; column-gap: 10px; }
.yaxis { position: relative; min-width: 2ch; font-size: 11px; color: var(--faint); font-variant-numeric: tabular-nums; }
.yaxis span { position: absolute; right: 0; translate: 0 -50%; }
.plot { position: relative; display: flex; border-bottom: 1px solid var(--axis); }
.plot .grid { position: absolute; left: 0; right: 0; height: 1px; background: var(--line); pointer-events: none; }
.slot { position: relative; flex: 1; display: flex; justify-content: center; border-radius: 4px 4px 0 0; transition: background-color 100ms ease; }
.slot:focus-visible { background: color-mix(in srgb, var(--ink) 6%, transparent); outline-offset: -2px; }
.colstack { width: min(16px, 60%); height: 100%; display: flex; flex-direction: column-reverse; gap: 2px; }
.seg { width: 100%; flex: none; min-height: 3px; }
.seg:last-child { border-radius: 3px 3px 0 0; }
.xaxis { grid-column: 2; display: flex; margin-top: 6px; font-size: 11px; color: var(--faint); }
.xaxis span { flex: 1; text-align: center; white-space: nowrap; }
.tip { position: absolute; top: -6px; z-index: 2; translate: -50% -100%; padding: 8px 10px; border-radius: 8px; background: var(--raised); box-shadow: var(--shadow-raised); font-size: 12.5px; white-space: nowrap; pointer-events: none; }
.tipday { margin-bottom: 4px; color: var(--muted); }
.tiprow { display: flex; align-items: center; gap: 8px; font-variant-numeric: tabular-nums; }
.tiprow .key { width: 8px; height: 8px; border-radius: 2px; }
.tiprow span:last-child { color: var(--muted); }
.chart .empty { display: grid; place-items: end start; min-height: 140px; margin: 0; padding: 0 0 10px; border-bottom: 1px solid var(--axis); color: var(--faint); font-size: 13px; }

/* Health: activity */
.check { display: inline-flex; align-items: center; gap: 8px; font-size: 13px; color: var(--muted); cursor: pointer; }
.check input { width: 15px; height: 15px; margin: 0; padding: 0; accent-color: var(--ink); }
table.activity td { font-size: 13px; }
table.activity td:first-child { white-space: nowrap; color: var(--muted); }
table.activity th.c-when { width: 7rem; }
table.activity th.c-item { width: 28%; }
table.activity th.c-who { width: 22%; }
table.activity .pill { margin-left: 10px; }
.times { font-weight: 600; color: var(--warn); }
tr.commitrow td { color: var(--muted); }
tr.commitrow code { color: var(--ink); }
.linkbtn.more { margin: 10px 0 0 -6px; }

/* Dialogs */
dialog { width: min(760px, calc(100vw - 32px)); max-height: calc(100dvh - 48px); padding: 0; border: 0; border-radius: 12px; background: var(--raised); color: var(--ink); box-shadow: var(--shadow-raised); }
dialog[open] { display: flex; flex-direction: column; animation: dialog-in 200ms var(--ease); }
dialog::backdrop { background: oklch(0.1 0 0 / 0.4); animation: fade-in 200ms ease; }
dialog .body { padding: 20px 24px 12px; overflow: auto; }
dialog h2 { margin: 0 0 4px; font-size: 17px; font-weight: 600; letter-spacing: -.015em; }
h2 code { font-size: .95em; }
dialog .body > p { margin: 0 0 12px; }
dialog .notice { margin: 0 0 12px; }
dialog .actions { display: flex; gap: 8px; justify-content: flex-end; padding: 12px 24px; border-top: 1px solid var(--line); }
@keyframes dialog-in { from { opacity: 0; scale: 0.97; } }
@keyframes fade-in { from { opacity: 0; } }

/* Token form */
.login { max-width: 400px; margin: 16vh auto; padding: 0 20px; }
.login h1 { margin: 0 0 6px; font-family: var(--mono); font-size: 20px; font-weight: 600; letter-spacing: -.02em; }
.login input { width: 100%; margin: 10px 0 12px; font-family: var(--mono); }
.login .btn { width: 100%; }

/* Hover only where a pointer can hover, so a tap never leaves a stuck state. */
@media (hover: hover) and (pointer: fine) {
  input:hover, select:hover { border-color: var(--faint); }
  .btn:hover:not(:disabled) { border-color: var(--faint); background: var(--hover); }
  .btn.primary:hover:not(:disabled) { border-color: color-mix(in srgb, var(--primary) 85%, var(--bg)); background: color-mix(in srgb, var(--primary) 85%, var(--bg)); }
  .linkbtn:hover:not(:disabled) { color: var(--ink); background: var(--hover); }
  .iconbtn:hover { color: var(--ink); background: var(--hover); }
  .tabs button:hover { color: var(--ink); }
  .chip:hover { text-decoration: underline; text-underline-offset: 3px; text-decoration-color: var(--line-strong); }
  summary:hover { color: var(--ink); }
  .scopebtn:hover { color: var(--ink); }
  th.item button:hover { text-decoration-color: var(--faint); cursor: help; }
  button.cell:hover { border-color: var(--line-strong); background: var(--hover); }
  .cell[aria-disabled="true"]:hover { border-color: transparent; background: none; }
  .allbtn:hover { background: var(--hover); color: var(--ink); }
  table.reach tr:not(.group):hover > :is(td, th.item) { background: color-mix(in srgb, var(--sunken) 70%, var(--bg)); }
  .slot:hover { background: color-mix(in srgb, var(--ink) 6%, transparent); }
}
@media (pointer: coarse) {
  input, select { font-size: 16px !important; }
}
@media (max-width: 900px) {
  .kpi { padding: 0 14px; }
  .kpivalue { font-size: 24px; line-height: 30px; }
}
@media (max-width: 760px) {
  header { position: static; padding: 10px 16px 0; gap: 6px 12px; }
  .brand { flex: 1; }
  header .status { margin-left: 0; gap: 12px; }
  .tabs { order: 3; width: calc(100% + 32px); margin: 4px -16px 0; padding: 0 16px; gap: 0; border-top: 1px solid var(--line); }
  .tabs button { flex: 1; height: 44px; }
  main { padding: 0 16px 48px; }
  .full { display: none; }
  .short { display: inline; }
  .kpi { padding: 0 10px; }
  .kpivalue { font-size: 20px; line-height: 26px; letter-spacing: -.02em; }
  .kpisub { white-space: normal; }
  table.reach th.agent, table.reach td.cellcol { width: 44px; padding: 4px 1px; text-align: center; }
  table.reach th.agent { padding-left: 1px; }
  .cell:not(.static) { width: 42px; padding: 0; flex-direction: column; justify-content: center; gap: 3px; height: 36px; font-size: 11px; line-height: 1; }
  .cell .mark { display: none; }
  th.item { min-width: 0; }
  th.item button { font-size: 12.5px; }
  .partial { display: block; }
  table.reach td.rowall { padding: 4px 0 4px 4px; }
  .allbtn { padding: 0 4px; font-size: 11.5px; }
  .needtext { flex-basis: 100%; }
  .scopes { margin-left: -10px; }
  .reachbar input[type=search] { width: 100%; }
  .sourcefoot .linkbtn:first-of-type { margin-left: -6px; }
  .sourcefoot > .muted { flex-basis: 100%; }
  .sourcefoot .spacer { display: none; }
  .sourcehead .title { flex-basis: 100%; }
  dl.kv { grid-template-columns: minmax(0, 1fr); gap: 2px; }
  dl.kv dd { margin-bottom: 10px; }
  /* The activity table becomes one block per row, so nothing scrolls sideways on a phone. */
  table.activity tr:first-child { display: none; }
  table.activity tr { display: flex; flex-wrap: wrap; align-items: baseline; gap: 2px 10px; padding: 10px 0; border-bottom: 1px solid var(--line); }
  table.activity tr:last-child { border-bottom: 0; }
  table.activity td { display: block; padding: 0; border: 0; }
  table.activity td:first-child { width: 100%; font-size: 12px; }
  table.activity td:nth-child(3) { color: var(--muted); }
  table.activity td:last-child { width: 100%; }
  .login { margin: 12vh auto; }
}
@media (prefers-reduced-motion: reduce) {
  *, *::before, *::after { animation-duration: 1ms !important; transition-property: color, background-color, border-color, opacity !important; }
}
${SYSTEMS_CSS}
/* Room under the page so the picker never covers the last row. */
body { padding-bottom: 72px; }
${PICKER_CSS}
</style>
</head>
<body>
<div id="app"></div>
${PICKER_HTML}
<script type="module" src="/client.js"></script>
</body>
</html>
`;
