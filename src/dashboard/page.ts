// The dashboard's HTML shell. client.js fills #app; nothing here loads from outside the server.
// The look is a terminal: one monospace face, bracketed keys, and boxes with their titles cut into the top rule.
export const PAGE = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="theme-color" media="(prefers-color-scheme: light)" content="#f8f8f4">
<meta name="theme-color" media="(prefers-color-scheme: dark)" content="#0f1010">
<title>agentcfg dashboard</title>
<style>
:root {
  --bg: #f8f8f4; --sunken: #ecece5; --hover: #e3e3db;
  --ink: #1b1b1b; --muted: #63635c; --faint: #9a9a91; --line: #cdcdc4; --line-strong: #8a8a82;
  --accent: #1b5ec0; --ring: #b35c00;
  --ok: #217a21; --warn: #8a5800; --bad: #c42b2b; --plugin: #8b3aae; --cyan: #08707b;
  --s1: #2f8f37; --mark-bad: #d23a3a; --mark-warn: #c99400;
  --mono: ui-monospace, "SF Mono", "Cascadia Mono", "Cascadia Code", Menlo, Consolas, monospace;
  --col: 1120px;
  color-scheme: light;
}
@media (prefers-color-scheme: dark) {
  :root {
    --bg: #0f1010; --sunken: #1a1b1b; --hover: #262727;
    --ink: #d6d6d0; --muted: #8f8f88; --faint: #5f5f5a; --line: #2f302f; --line-strong: #5a5b55;
    --accent: #6cb2ff; --ring: #e7c06a;
    --ok: #62cf6b; --warn: #e7c06a; --bad: #ff6b66; --plugin: #cc8cf0; --cyan: #4fc4cf;
    --s1: #55c25f; --mark-bad: #ff6b66; --mark-warn: #e7c06a;
    color-scheme: dark;
  }
}
* { box-sizing: border-box; }
html { -webkit-font-smoothing: antialiased; -moz-osx-font-smoothing: grayscale; -webkit-text-size-adjust: 100%; -webkit-tap-highlight-color: transparent; }
body { margin: 0; background: var(--bg); color: var(--ink); font: 13px/1.5 var(--mono); font-variant-ligatures: none; }
h1, h2, h3 { font-size: 13px; font-weight: 700; letter-spacing: 0; text-transform: lowercase; text-wrap: balance; }
:is(h1, h2, h3) code { text-transform: none; }
p, li, dd { text-wrap: pretty; }
button, input, select { font: inherit; color: inherit; }
button { cursor: pointer; touch-action: manipulation; }
button:disabled { cursor: not-allowed; opacity: .5; }
code, pre { font-family: var(--mono); font-size: inherit; }
pre { margin: 6px 0; white-space: pre-wrap; overflow-wrap: anywhere; }
a { color: inherit; }
:where(button, a, input, select, summary, [tabindex]):focus-visible { outline: 2px solid var(--ring); outline-offset: 1px; }
/* Safari draws a select and a search field natively unless appearance is off, so the caret is drawn here. */
input, select { height: 26px; padding: 0 1ch; border: 1px solid var(--line-strong); border-radius: 0; background-color: var(--sunken); font-size: 13px; -webkit-appearance: none; appearance: none; transition: border-color 120ms ease; }
input[type=checkbox] { -webkit-appearance: auto; appearance: auto; }
select { padding-right: 3ch; background-image: conic-gradient(from -45deg at 50% 100%, var(--muted) 90deg, transparent 0); background-position: right 1ch center; background-size: 8px 4px; background-repeat: no-repeat; }
.muted { color: var(--muted); }
.error { color: var(--bad); }
p.error::before, pre.error::before { content: "error: "; font-weight: 700; }
.spacer { flex: 1; }
.sr { position: absolute; top: 0; left: 0; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }
.sr :is(th, td) { padding: 0; border: 0; }
.nowrap { white-space: nowrap; }
.short { display: none; }
abbr.short { text-decoration: none; }
.dot { display: inline-block; flex: none; }
.dot::before { content: "-"; color: var(--faint); }
.dot.ok::before { content: "+"; color: var(--ok); }
.dot.warn::before { content: "!"; color: var(--warn); font-weight: 700; }

/* Controls: bracketed keys; the selected or primary one in reverse video */
.btn { position: relative; display: inline-flex; align-items: center; justify-content: center; gap: .5ch; height: 24px; padding: 0 .5ch; border: 0; border-radius: 0; background: none; color: var(--ink);
  font-size: 13px; font-weight: 700; text-transform: lowercase; white-space: nowrap; -webkit-user-select: none; user-select: none; transition: background-color 120ms ease, color 120ms ease; }
.btn::before { content: "["; font-weight: 400; color: var(--muted); }
.btn::after { content: "]"; font-weight: 400; color: var(--muted); }
.btn.small { height: 22px; }
.btn.primary { background: var(--ok); color: var(--bg); }
.btn.primary::before, .btn.primary::after { color: inherit; }
.btn:active:not(:disabled) { background: var(--ink); color: var(--bg); }
.btn:active:not(:disabled)::before, .btn:active:not(:disabled)::after { color: inherit; }
.linkbtn { position: relative; padding: 0 .5ch; border: 0; border-radius: 0; background: none; color: var(--accent); font-size: 13px; text-decoration: underline; text-underline-offset: 3px; text-transform: lowercase;
  -webkit-user-select: none; user-select: none; transition: color 120ms ease, background-color 120ms ease; }
.linkbtn::after { content: ""; position: absolute; inset: -6px -2px; }
.iconbtn { position: relative; display: inline-grid; place-items: center; padding: 0 .5ch; border: 0; border-radius: 0; background: none; color: var(--muted); transition: color 120ms ease, background-color 120ms ease; }
.iconbtn::before { content: "[x]"; }
.iconbtn::after { content: ""; position: absolute; inset: -4px; }
summary { width: fit-content; padding: 0; border-radius: 0; color: var(--accent); font-size: 13px; list-style: none; cursor: pointer; transition: color 120ms ease; }
summary::-webkit-details-marker { display: none; }
summary::before { content: "[+] "; color: var(--muted); }
details[open] > summary::before { content: "[-] "; }
details { margin: 8px 0 2px; }

/* Status: the word in brackets, in its ANSI color */
.pill { display: inline-flex; align-items: center; padding: 0; border: 0; background: none; color: var(--muted); font-size: 13px; font-weight: 400; white-space: nowrap; }
.pill::before { content: "["; }
.pill::after { content: "]"; }
.pill:is(.hub, .planned, .modified) { color: var(--cyan); }
.pill:is(.applied, .no_change, .added, .quiet) { color: var(--ok); }
.pill:is(.refused, .conflict, .deleted, .error) { color: var(--bad); }
.pill.warn { color: var(--warn); }
a.pill { text-decoration: underline; text-underline-offset: 3px; }

/* Shell: the header and main share one column, so the wordmark sits on the content's left edge. */
header { position: sticky; top: 0; z-index: 2; display: flex; align-items: center; gap: 0 3ch; flex-wrap: wrap; min-height: 44px; padding: 0 calc(max(0px, (100% - var(--col)) / 2) + 20px);
  background: var(--bg); border-bottom: 3px double var(--line-strong); }
.brand { display: flex; align-items: baseline; gap: 10px; min-width: 0; }
.logo { font-weight: 700; white-space: nowrap; }
.logo::before { content: "$ "; font-weight: 400; color: var(--ok); }
.where { display: inline-flex; align-items: center; gap: 6px; color: var(--muted); white-space: nowrap; }
.tabs { display: flex; align-self: center; gap: 1ch; }
.tabs button { padding: 1px 1ch; border: 0; background: none; color: var(--muted); text-transform: lowercase; transition: color 120ms ease; }
.tabs button[aria-current="page"] { background: var(--ink); color: var(--bg); }
header .status { display: flex; align-items: center; gap: 16px; margin-left: auto; }
.chip { position: relative; cursor: pointer; }
main { max-width: var(--col); margin: 0 auto; padding: 26px 20px 64px; transition: opacity 150ms ease; }
main.busy { opacity: .6; }
.stack { display: grid; grid-template-columns: minmax(0, 1fr); gap: 26px; }
.narrow { width: 100%; max-width: 920px; }
.empty { padding: 24px 0; color: var(--muted); }
.empty.error { color: var(--bad); }
main > .section > p { margin: 6px 0 0; }

/* Frames: every module is a box with its title cut into the top rule */
:is(.panel.section, .panel.chart, .kpis, .panel.source, .panel.grid, .login) { position: relative; padding: 18px 2ch 12px; border: 1px solid var(--line-strong); }
:is(.needsok, .kpis, .panel.grid)::before, :is(.panel.chart .charttitle, .panel.source h2, .login h1) {
  position: absolute; top: -11px; left: 1ch; margin: 0; padding: 0 1ch; background: var(--bg); font-size: 13px; font-weight: 700; line-height: 20px; }
.needsok::before { content: "status"; }
.kpis::before { content: "summary"; }
.panel.grid::before { content: "reach"; }
.sectionhead { position: absolute; top: -11px; left: 1ch; right: 1ch; height: 20px; display: flex; align-items: center; gap: 8px 16px; flex-wrap: wrap; margin: 0; pointer-events: none; }
.sectionhead > * { padding: 0 1ch; background: var(--bg); pointer-events: auto; }
.sectionhead .title { flex: 0 1 auto; min-width: 0; margin-right: auto; }
.section h2 { display: flex; align-items: baseline; gap: 8px; margin: 0; line-height: 20px; }
.section .title p { margin: 0; font-size: 13px; }

/* Notice: the outcome of the last action */
.notice { margin: 0 0 26px; padding: 8px 2ch; border: 1px dashed var(--line-strong); }
.notice.ok { border-color: var(--ok); }
.notice.attn { border-color: var(--warn); }
.notice.error { border-color: var(--bad); }
/* The notice spans the view it reports on, no wider. */
.view-reach > .notice, .view-sources > .notice { max-width: 920px; }
.noticehead { display: flex; align-items: center; gap: 12px; min-height: 28px; }
.noticehead strong { font-weight: 600; }
.noticehead strong::before { content: ">> "; color: var(--muted); }
.notice p { margin: 4px 0; }
.notice .commit { color: var(--muted); }
:is(.needtext, .notes, .notice, dialog .body > p) code { color: var(--cyan); }
pre.entry { padding: 8px 10px; border: 1px dashed var(--line-strong); white-space: pre; overflow-x: auto; }
ul.needs { list-style: none; margin: 8px 0; padding: 0; }
ul.needs li { position: relative; padding: 2px 0 2px 16px; }
ul.needs li::before { content: "!"; position: absolute; left: 2px; top: 2px; color: var(--warn); font-weight: 700; }

/* Tables: dense rows, a dashed rule under the head */
.scroll { overflow: auto hidden; }
/* Separate borders: WebKit paints some collapsed dashed borders solid. */
table { border-collapse: separate; border-spacing: 0; width: 100%; }
th, td { padding: 2px 1ch; text-align: left; vertical-align: baseline; }
th:first-child, td:first-child { padding-left: 0; }
th { font-weight: 400; color: var(--muted); white-space: nowrap; }
tr:first-child > th { border-bottom: 1px dashed var(--line-strong); }
tr:first-child + tr > * { padding-top: 6px; }

/* Reach */
.panel.grid { max-width: 920px; }
.reachbar { display: flex; align-items: center; gap: 8px 12px; flex-wrap: wrap; padding-bottom: 8px; border-bottom: 1px dashed var(--line); }
.scopes { display: flex; gap: 1ch; flex-wrap: wrap; min-width: 0; }
.scopebtn { position: relative; max-width: 24ch; height: 24px; padding: 0 1ch; border: 0; border-radius: 0; background: none; color: var(--muted);
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap; transition: background-color 120ms ease, color 120ms ease; }
.scopebtn[aria-current="true"] { background: var(--ink); color: var(--bg); }
details.pathfold { margin: 0; }
.pathfold summary { margin: 0; }
.pathfold[open] { flex-basis: 100%; order: 5; }
.openpath { display: flex; gap: 6px; max-width: 32rem; margin-top: 4px; }
.openpath input { flex: 1; min-width: 0; }
.reachbar input[type=search] { width: 12rem; max-width: 100%; }
.viewonly { margin: 0; padding: 10px 0; border-bottom: 1px dashed var(--line); color: var(--warn); }
.viewonly::before { content: "warn: "; font-weight: 700; }
table.reach td { vertical-align: middle; }
table.reach :is(th.agent, td.cellcol) { width: 12ch; padding-right: 4px; }
table.reach td.cellcol { padding-left: 4px; }
table.reach th.agent { padding-left: 1.5ch; }
table.reach tr.group th { padding: 14px 0 4px; font-weight: 700; color: var(--ink); text-transform: lowercase; }
table.reach tr.group th::before { content: "── "; color: var(--faint); font-weight: 400; }
table.reach tr:not(.group) > * { transition: background-color 80ms ease; }
th.item { position: sticky; left: 0; z-index: 1; min-width: 15ch; word-spacing: 6px; background: var(--bg); color: var(--ink); white-space: normal; vertical-align: middle; }
table.reach tr:first-child th:first-child { position: sticky; left: 0; z-index: 1; background: var(--bg); }
th.allhead { position: relative; }
th.item button { position: relative; padding: 2px 4px; margin-left: -4px; border: 0; border-radius: 0; background: none; text-align: left; overflow-wrap: anywhere;
  text-decoration: underline dotted transparent; text-underline-offset: 3px; transition: text-decoration-color 120ms ease; }
th.item button::after { content: ""; position: absolute; inset: -8px -4px; }
.partial { word-spacing: normal; color: var(--muted); white-space: nowrap; }
/* A cell is a mark and a word in a fixed-width slot, so the marks line up down each column. */
.cell { position: relative; display: inline-flex; align-items: center; gap: 1ch; width: 11ch; height: 22px; padding: 0 0 0 .5ch; border: 0; border-radius: 0; background: none;
  color: var(--ink); -webkit-user-select: none; user-select: none; transition: background-color 120ms ease; }
.cell::before { content: "[ ]"; flex: none; color: var(--faint); }
button.cell::after { content: ""; position: absolute; inset: -4px; }
button.cell:active:not([aria-disabled="true"]) { background: var(--ink); color: var(--bg); }
.cell[aria-disabled="true"] { cursor: help; }
.cell.on::before { content: "[x]"; color: var(--ok); }
.cell.observed { color: var(--muted); }
.cell.observed::before { content: "[~]"; color: var(--ok); }
.cell.off { color: var(--muted); }
.cell.off::before { color: var(--muted); }
.cell.repo::before { content: "[r]"; color: var(--accent); }
.cell.plugin::before { content: "[p]"; color: var(--plugin); }
.cell.unset { color: var(--faint); }
.cell.na { color: var(--faint); cursor: default; }
.cell:is(.unset, .na)::before { visibility: hidden; }
.cell.static { width: auto; height: auto; padding: 0; cursor: default; }
.mark { display: inline-grid; place-items: center; color: var(--warn); }
.legend .mark { margin-right: 2px; }
.rowall { width: 1%; white-space: nowrap; text-align: right; }
.allbtn { position: relative; height: 22px; padding: 0 .5ch; border: 0; border-radius: 0; background: none; color: var(--accent); text-decoration: underline; text-underline-offset: 3px; text-transform: lowercase;
  white-space: nowrap; -webkit-user-select: none; user-select: none; transition: background-color 120ms ease, color 120ms ease; }
.allbtn::after { content: ""; position: absolute; inset: -4px 0; }
.legend { display: flex; gap: 6px 20px; flex-wrap: wrap; align-items: center; padding: 14px 0 0; border-top: 1px dashed var(--line); color: var(--muted); font-size: 12px; }
.legend > span { display: inline-flex; align-items: center; gap: 6px; }
.legend .hint { flex: 1 1 auto; }
.legend .cell.static { color: inherit; }

/* Sources */
.sourcehead { display: flex; align-items: center; gap: 8px 16px; flex-wrap: wrap; }
.sourcehead .title { flex: 1; min-width: 14ch; }
.source h2 { display: flex; align-items: baseline; gap: 0 1ch; flex-wrap: wrap; }
.source h2 > code { overflow-wrap: anywhere; }
.source .meta { margin: 0; color: var(--muted); }
.source .meta code { color: var(--ink); }
.repo { display: flex; align-items: center; gap: 10px; min-width: 0; }
.repo .tail { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.sourcefoot { display: flex; align-items: center; gap: 4px 8px; flex-wrap: wrap; margin-top: 4px; }
.sourcefoot > .muted { margin-right: 8px; }
.sourcefoot .linkbtn:first-of-type { margin-left: auto; }
.chips { list-style: none; margin: 0; padding: 0; display: flex; flex-wrap: wrap; align-items: baseline; gap: 0 2ch; }
.chip2 { display: inline-flex; align-items: center; gap: 7px; }
.chip2.quiet { color: var(--muted); }
.chip2.changed code, .chip2 .note { color: var(--warn); }
.chip2 .note::before { content: "~"; }
.sourceactions { display: flex; gap: 8px; flex-wrap: wrap; }
dl.kv { display: grid; grid-template-columns: 12ch minmax(0, 1fr); align-items: baseline; gap: 2px 2ch; margin: 12px 0; }
dl.kv dt { color: var(--muted); }
dl.kv dd { margin: 0; overflow-wrap: anywhere; }
.diff { margin: 16px 0 0; padding-top: 16px; border-top: 1px dashed var(--line-strong); }
.diff h3, .section h3, dialog h3 { margin: 16px 0 6px; color: var(--muted); }
.diff p { margin: 0 0 6px; }
.diff summary .pill { margin-left: 8px; }
ul.commits, ul.files { list-style: none; margin: 0; padding: 0; display: grid; gap: 4px; }
ul.commits li { display: flex; gap: 12px; }
ul.commits code { color: var(--muted); }
pre.patch { max-height: 360px; overflow: auto; padding: 10px 12px; border: 1px dashed var(--line-strong); white-space: pre; line-height: 1.55; }
pre.patch .add { color: var(--ok); }
pre.patch .del { color: var(--bad); }
pre.patch .hunk, pre.patch .meta { color: var(--muted); }
td.items .sep { color: var(--muted); }

/* Health */
.section > .error, .section > .muted { margin: 10px 0 0; }
.okline > .linkbtn { margin-right: -.5ch; }
.pair { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(360px, 100%), 1fr)); gap: 26px 2ch; align-items: start; }
.pair > * { min-width: 0; }
table.devicetable th, table.devicetable td { vertical-align: top; }
table.devicetable th[scope="row"] { color: var(--ink); }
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
ul.stores .chip2 { display: flex; gap: 10px; padding: 2px 0; }
ul.stores .chip2 code { flex: 1; min-width: 0; overflow-wrap: anywhere; }
ul.stores .chip2 .muted { font-size: 12.5px; }
ul.facts { list-style: none; margin: 12px 0 0; padding: 0; display: flex; flex-wrap: wrap; gap: 4px 20px; color: var(--muted); }

/* Health: Needs you */
.needspanel h2::before { content: "!"; align-self: center; color: var(--warn); }
.needspanel h2 .count { color: var(--warn); font-weight: 600; }
.needspanel ul.needs { margin: 4px 0 0; }
.needspanel ul.needs li { display: flex; align-items: center; gap: 8px 16px; flex-wrap: wrap; padding: 4px 0; border-bottom: 1px dashed var(--line); }
.needspanel ul.needs li:last-child { border-bottom: 0; }
.needspanel ul.needs li::before { display: none; }
.needtext { flex: 1 1 28ch; min-width: 0; }
.needacts { display: flex; flex-wrap: wrap; gap: 6px; margin-left: auto; }
.needtext code, .notes code { overflow-wrap: anywhere; }
.okline { display: flex; align-items: center; gap: 4px 1ch; flex-wrap: wrap; min-height: 24px; }
.okline strong { font-weight: 600; }
p.notes { display: flex; flex-wrap: wrap; align-items: baseline; gap: 2px 8px; margin: 12px 0 0; font-size: 12.5px; color: var(--muted); }
/* Notes can carry long paths with no break point. */
p.notes > span { min-width: 0; overflow-wrap: anywhere; }
.noteslabel { font-weight: 600; color: var(--ink); }

/* Health: figures, one line each: label, dot leader, value, detail */
.kpis { display: grid; grid-template-columns: 25ch auto minmax(0, 1fr); gap: 2px 2ch; }
.kpi { grid-column: 1 / -1; display: grid; grid-template-columns: subgrid; grid-template-areas: "label value sub"; align-content: start; min-width: 0; }
.kpilabel { grid-area: label; min-width: 0; color: var(--muted); white-space: nowrap; overflow: hidden; }
.kpilabel::after { content: " ................................................"; color: var(--faint); }
.kpilabel .dot { margin-right: 1ch; }
.kpivalue { grid-area: value; font-weight: 700; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.kpi:has(.dot.warn) .kpivalue { color: var(--warn); }
.kpisub { grid-area: sub; color: var(--muted); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }

/* Health: charts, bars drawn as stacked character cells */
.charts { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(300px, 100%), 1fr)); gap: 26px 2ch; }
/* A frame the charts' height, so the sections below do not jump when the data lands. */
.chartwait { min-height: 202px; margin: 0; padding: 18px 2ch 12px; border: 1px solid var(--line-strong); }
.chartwait.error { min-height: 0; }
.chart { min-width: 0; }
.charthead { display: flex; align-items: baseline; gap: 4px 12px; flex-wrap: wrap; margin-bottom: 10px; }
.charttitle .muted { font-weight: 400; }
.chart .legend { padding: 0; border: 0; gap: 2px 2ch; }
.swatch { display: inline-block; }
.swatch::before, .tiprow .key::before { content: "█"; }
:is(.swatch, .key).s1 { color: var(--s1); }
:is(.swatch, .key).bad { color: var(--mark-bad); }
:is(.swatch, .key).amber { color: var(--mark-warn); }
.seg.s1 { background: var(--s1); }
.seg.bad { background: var(--mark-bad); }
.seg.amber { background: var(--mark-warn); }
.plotwrap { display: grid; grid-template-columns: auto minmax(0, 1fr); grid-template-rows: 120px auto; column-gap: 1ch; }
.yaxis { position: relative; min-width: 2ch; font-size: 11px; color: var(--muted); }
.yaxis span { position: absolute; right: 0; translate: 0 -50%; }
.plot { position: relative; display: flex; border-bottom: 1px solid var(--line-strong); }
.plot .grid { position: absolute; left: 0; right: 0; border-top: 1px dashed var(--line); pointer-events: none; }
.slot { position: relative; flex: 1; display: flex; justify-content: center; transition: background-color 100ms ease; }
.slot:focus-visible { background: color-mix(in srgb, var(--ink) 6%, transparent); }
.colstack { width: min(2ch, 72%); height: 100%; display: flex; flex-direction: column-reverse;
  -webkit-mask: repeating-linear-gradient(to top, #000 0 3px, transparent 3px 4px); mask: repeating-linear-gradient(to top, #000 0 3px, transparent 3px 4px); }
.seg { width: 100%; flex: none; min-height: 3px; }
.xaxis { grid-column: 2; display: flex; margin-top: 6px; font-size: 11px; color: var(--muted); }
.xaxis span { flex: 1; text-align: center; white-space: nowrap; }
.tip { position: absolute; top: -6px; z-index: 2; translate: -50% -100%; padding: 4px 1ch; border: 1px solid var(--line-strong); background: var(--bg); font-size: 12px; white-space: nowrap; pointer-events: none; }
.tipday { margin-bottom: 4px; color: var(--muted); }
.tiprow { display: flex; align-items: center; gap: 8px; }
.tiprow span:last-child { color: var(--muted); }
.chart .empty { display: grid; place-items: end start; min-height: 140px; margin: 0; padding: 0 0 10px; border-bottom: 1px dashed var(--line-strong); }

/* Health: activity */
.check { display: inline-flex; align-items: center; gap: 8px; color: var(--muted); cursor: pointer; }
.check input { width: 15px; height: 15px; margin: 0; padding: 0; accent-color: var(--ink); }
table.activity td:first-child { white-space: nowrap; color: var(--muted); }
table.activity th.c-when { width: 7rem; }
table.activity th.c-item { width: 28%; }
table.activity th.c-who { width: 22%; }
table.activity .pill { margin-left: 10px; }
.times { font-weight: 600; color: var(--warn); }
tr.commitrow td { color: var(--muted); }
tr.commitrow code { color: var(--ink); }
.linkbtn.more { margin: 10px 0 0 -.5ch; }

/* Dialog: a double-ruled window with a hard character-cell shadow */
dialog { width: min(760px, calc(100vw - 32px)); max-height: calc(100dvh - 48px); padding: 0; border: 3px double var(--ink); border-radius: 0; background: var(--bg); color: var(--ink);
  box-shadow: 1ch 1ch 0 color-mix(in srgb, var(--ink) 16%, transparent); }
dialog[open] { display: flex; flex-direction: column; }
dialog::backdrop { background: rgb(0 0 0 / .45); }
dialog .body { padding: 16px 2ch 8px; overflow: auto; }
dialog h2 { margin: 0 0 4px; }
dialog .body > p { margin: 0 0 12px; }
dialog .notice { margin: 0 0 12px; }
dialog .actions { display: flex; gap: 8px; justify-content: flex-end; padding: 10px 2ch; border-top: 1px dashed var(--line-strong); }

/* Token form */
.login { max-width: 54ch; margin: 16vh auto; }
.login input { width: 100%; margin: 12px 0; }
.login .btn { width: 100%; height: 28px; }

/* Hover only where a pointer can hover, so a tap never leaves a stuck state. */
@media (hover: hover) and (pointer: fine) {
  input:hover, select:hover { border-color: var(--faint); }
  .btn:hover:not(:disabled), .iconbtn:hover { background: var(--ink); color: var(--bg); }
  .btn:hover:not(:disabled)::before, .btn:hover:not(:disabled)::after { color: inherit; }
  .linkbtn:hover:not(:disabled), .allbtn:hover, summary:hover { background: var(--hover); color: var(--accent); }
  .tabs button:not([aria-current]):hover, .scopebtn:not([aria-current]):hover { background: var(--hover); color: var(--ink); }
  .chip:hover { text-decoration: underline; text-underline-offset: 3px; text-decoration-color: var(--line-strong); }
  th.item button:hover { text-decoration-color: var(--faint); cursor: help; }
  button.cell:hover { background: var(--hover); }
  table.reach tr:not(.group):hover > :is(td, th.item) { background: var(--sunken); }
  .slot:hover { background: var(--hover); }
}
@media (pointer: coarse) {
  input, select { height: 32px; font-size: 16px !important; }
}
@media (max-width: 760px) {
  header { position: static; padding: 10px 16px 0; }
  .brand { flex: 1; flex-wrap: wrap; row-gap: 2px; }
  header .status { margin-left: 0; gap: 12px; }
  .tabs { order: 3; width: calc(100% + 32px); margin: 4px -16px 0; padding: 0 16px; border-top: 1px solid var(--line); }
  .tabs button { flex: 1; height: 44px; padding: 0; }
  main { padding: 24px 16px 48px; }
  .full { display: none; }
  .short { display: inline; }
  :is(.panel.section, .panel.chart, .kpis, .panel.source, .panel.grid) { padding-inline: 1.5ch; }
  .kpis { grid-template-columns: 15ch minmax(0, 1fr); }
  .kpi { grid-template-areas: "label value" ". sub"; }
  .kpisub { white-space: normal; }
  table.reach :is(th.agent, td.cellcol) { width: 5ch; padding: 2px; text-align: center; }
  .cell:not(.static) { width: 6ch; height: 36px; flex-direction: column; justify-content: center; gap: 0; padding: 0; font-size: 11px; line-height: 1.25; }
  .cell .mark { display: none; }
  th.item { min-width: 0; }
  .partial { display: block; }
  table.reach td.rowall { padding: 4px 0 4px 4px; }
  /* The row's All label may take two lines, so the item names keep their width. */
  .rowall, .allbtn { white-space: normal; }
  .allbtn { height: auto; padding: 0; font-size: 11px; line-height: 1.25; text-align: right; }
  .needtext { flex-basis: 100%; }
  .reachbar input[type=search] { width: 100%; }
  .sourcefoot .linkbtn:first-of-type { margin-left: -.5ch; }
  .sourcefoot > .muted { flex-basis: 100%; }
  .sourcefoot .spacer { display: none; }
  .sourcehead .title { flex-basis: 100%; }
  dl.kv dd { margin-bottom: 10px; }
  .btn { height: 32px; }
  /* The activity table becomes one block per row, so nothing scrolls sideways on a phone. */
  table.devicetable th { white-space: normal; }
  table.activity tr:first-child { display: none; }
  table.activity tr { display: flex; flex-wrap: wrap; align-items: baseline; gap: 2px 10px; padding: 10px 0; border-bottom: 1px dashed var(--line); }
  table.activity tr:last-child { border-bottom: 0; }
  table.activity td { display: block; padding: 0; }
  table.activity td:first-child { width: 100%; font-size: 12px; }
  table.activity td:nth-child(3) { color: var(--muted); }
  table.activity td:last-child { width: 100%; }
  .login { width: calc(100% - 32px); margin: 14vh 16px; }
}
@media (prefers-reduced-motion: reduce) {
  *, *::before, *::after { animation-duration: 1ms !important; transition-property: color, background-color, border-color, opacity !important; }
}
</style>
</head>
<body>
<div id="app"></div>
<script type="module" src="/client.js"></script>
</body>
</html>
`;
