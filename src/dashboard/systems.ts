// Prototype design systems for the dashboard, switched live by the picker. Each block restyles the base CSS in page.ts
// under html[data-ds="<id>"]; ":ds" below stands for that selector.
export const SYSTEMS = [
  { id: "terminal", label: "Terminal" },
  { id: "ledger", label: "Ledger" },
  { id: "instrument", label: "Instrument" },
  { id: "raw", label: "Raw" },
] as const;

const scope = (id: string, css: string) => css.replaceAll(":ds", `html[data-ds="${id}"]`);

const MONO = `ui-monospace, "SF Mono", "Cascadia Mono", "Cascadia Code", Menlo, Consolas, monospace`;
const SERIF = `"Iowan Old Style", "Charter", "Bitstream Charter", Georgia, Cambria, serif`;

// Square corners on every control and surface, for the systems that want no rounding at all.
const SQUARE = `:ds :is(.btn, .linkbtn, .iconbtn, .scopebtn, .cell, .allbtn, .notice, pre.entry, pre.patch, dialog, .tip, .slot, .seg, .seg:last-child,
  .swatch, .tiprow .key, .mark, summary, .needtext code, .notes code, th.item button, input, select) { border-radius: 0; }`;

const terminal = `
:ds {
  --bg: #f8f8f4; --raised: #f8f8f4; --sunken: #ecece5; --hover: #e3e3db;
  --ink: #1b1b1b; --muted: #63635c; --faint: #9a9a91; --line: #cdcdc4; --line-strong: #8a8a82;
  --accent: #1b5ec0; --ring: #b35c00; --primary: #1b1b1b; --primary-ink: #f8f8f4;
  --ok: #217a21; --warn: #8a5800; --bad: #c42b2b; --plugin: #8b3aae; --cyan: #08707b;
  --s1: #2f8f37; --mark-bad: #d23a3a; --mark-warn: #c99400; --axis: #8a8a82;
  --sans: ${MONO};
  color-scheme: light;
}
@media (prefers-color-scheme: dark) {
  :ds {
    --bg: #0f1010; --raised: #0f1010; --sunken: #1a1b1b; --hover: #262727;
    --ink: #d6d6d0; --muted: #8f8f88; --faint: #5f5f5a; --line: #2f302f; --line-strong: #5a5b55;
    --accent: #6cb2ff; --ring: #e7c06a; --primary: #d6d6d0; --primary-ink: #0f1010;
    --ok: #62cf6b; --warn: #e7c06a; --bad: #ff6b66; --plugin: #cc8cf0; --cyan: #4fc4cf;
    --s1: #55c25f; --mark-bad: #ff6b66; --mark-warn: #e7c06a; --axis: #5a5b55;
    color-scheme: dark;
  }
}
${SQUARE}
:ds body { font: 13px/1.5 ${MONO}; font-variant-ligatures: none; }
:ds :is(code, pre) { font-size: inherit; }
:ds :is(h1, h2, h3) { font-size: 13px; font-weight: 700; letter-spacing: 0; text-transform: lowercase; }
:ds :is(h1, h2, h3) code { text-transform: none; }
:ds :where(button, a, input, select, summary, [tabindex]):focus-visible { outline: 2px solid var(--ring); outline-offset: 1px; }
:ds .muted { color: var(--muted); }
:ds p.error::before, :ds pre.error::before { content: "error: "; font-weight: 700; }
:ds :is(input, select) { height: 26px; padding: 0 1ch; border: 1px solid var(--line-strong); background: var(--sunken); font-size: 13px; }

/* Shell */
:ds header { min-height: 44px; gap: 0 3ch; background: var(--bg); backdrop-filter: none; border-bottom: 3px double var(--line-strong); }
:ds .logo { font-size: 13px; font-weight: 700; letter-spacing: 0; }
:ds .logo::before { content: "$ "; font-weight: 400; color: var(--ok); }
:ds .where { font-size: 13px; }
:ds .tabs { align-self: center; gap: 1ch; }
:ds .tabs button { padding: 1px 1ch; font-size: 13px; font-weight: 400; text-transform: lowercase; }
:ds .tabs button[aria-current="page"] { background: var(--ink); color: var(--bg); box-shadow: none; }
:ds .chip { height: auto; padding: 0; }
:ds main { padding-top: 26px; }

/* Controls: bracketed keys; the selected or primary one in reverse video */
:ds .btn { height: 24px; gap: .5ch; padding: 0 .5ch; border: 0; background: none; color: var(--ink); font-size: 13px; font-weight: 700; text-transform: lowercase;
  transition-property: background-color, color; }
:ds .btn::before { content: "["; font-weight: 400; color: var(--muted); }
:ds .btn::after { content: "]"; position: static; inset: auto; font-weight: 400; color: var(--muted); }
:ds .btn.small { height: 22px; padding: 0 .5ch; font-size: 13px; }
:ds .btn.primary { border: 0; background: var(--ok); color: var(--bg); }
:ds .btn.primary::before, :ds .btn.primary::after { color: inherit; }
:ds .btn:active:not(:disabled) { scale: 1; background: var(--ink); color: var(--bg); }
:ds .btn:active:not(:disabled)::before, :ds .btn:active:not(:disabled)::after { color: inherit; }
:ds .linkbtn { padding: 0 .5ch; color: var(--accent); font-size: 13px; text-decoration: underline; text-underline-offset: 3px; text-transform: lowercase; }
:ds .linkbtn:active:not(:disabled) { scale: 1; }
:ds .iconbtn { width: auto; height: auto; padding: 0 .5ch; color: var(--muted); }
:ds .iconbtn svg { display: none; }
:ds .iconbtn::before { content: "[x]"; }
:ds summary { padding: 0; margin-left: 0; list-style: none; color: var(--accent); font-size: 13px; font-weight: 400; }
:ds summary::-webkit-details-marker { display: none; }
:ds summary::before { content: "[+] "; color: var(--muted); }
:ds details[open] > summary::before { content: "[-] "; }

/* Status: the word in brackets, in its ANSI color */
:ds .pill { gap: 0; font-size: 13px; font-weight: 400; color: var(--muted); }
:ds .pill::before { content: "["; display: inline; width: auto; height: auto; background: none; border-radius: 0; }
:ds .pill::after { content: "]"; position: static; inset: auto; }
:ds .pill:is(.hub, .planned, .modified) { color: var(--cyan); }
:ds .pill:is(.applied, .no_change, .added, .quiet) { color: var(--ok); }
:ds .pill:is(.refused, .conflict, .deleted, .error) { color: var(--bad); }
:ds .pill.warn { color: var(--warn); }
:ds a.pill { text-decoration: underline; text-underline-offset: 3px; }
:ds .dot { width: auto; height: auto; background: none; border-radius: 0; }
:ds .dot::before { content: "-"; color: var(--faint); }
:ds .dot.ok::before { content: "+"; color: var(--ok); }
:ds .dot.warn::before { content: "!"; color: var(--warn); font-weight: 700; }

/* Frames: every module is a box with its title cut into the top rule */
:ds .stack { gap: 26px; }
:ds .stack > * { padding-block: 0; }
:ds .stack > * + * { border-top: 0; }
:ds .pair, :ds .charts { gap: 26px 2ch; }
:ds :is(.panel.section, .panel.chart, .kpis, .panel.source, .panel.grid, .login) { position: relative; padding: 18px 2ch 12px; border: 1px solid var(--line-strong); }
:ds main > .section { padding-top: 18px; }
:ds .section > .sectionhead { position: absolute; top: -11px; left: 1ch; right: 1ch; height: 20px; margin: 0; align-items: center; pointer-events: none; }
:ds .section > .sectionhead > * { pointer-events: auto; padding: 0 1ch; background: var(--bg); }
:ds .section > .sectionhead .title { flex: 0 1 auto; min-width: 0; margin-right: auto; }
:ds .section > .sectionhead > .linkbtn { margin-right: 0; }
:ds .section h2 { line-height: 20px; }
:ds :is(.needsok, .kpis, .panel.grid)::before, :ds :is(.panel.chart .charttitle, .panel.source h2, .login h1) {
  position: absolute; top: -11px; left: 1ch; margin: 0; padding: 0 1ch; background: var(--bg); font-size: 13px; font-weight: 700; line-height: 20px; }
:ds .needsok::before { content: "status"; }
:ds .kpis::before { content: "summary"; }
:ds .panel.grid::before { content: "reach"; }
:ds .needspanel h2::before { content: "!"; width: auto; height: auto; background: none; border-radius: 0; color: var(--warn); }
:ds .needspanel h2 .count { color: var(--warn); }
:ds .okline { min-height: 24px; gap: 4px 1ch; }
:ds .notice { margin: 0 0 26px; padding: 8px 2ch; border: 1px dashed var(--line-strong); border-radius: 0; background: none; }
:ds .notice.ok { border-color: var(--ok); }
:ds .notice.attn { border-color: var(--warn); }
:ds .notice.error { border-color: var(--bad); }
:ds .notice .noticehead strong::before { content: ">> "; color: var(--muted); }
:ds ul.needs li::before { content: "!"; top: 2px; width: auto; height: auto; background: none; border-radius: 0; color: var(--warn); font-weight: 700; }
:ds .needspanel ul.needs li { min-height: 0; padding: 4px 0; border-bottom: 1px dashed var(--line); }
:ds .needspanel ul.needs li:last-child { border-bottom: 0; }
:ds :is(.needtext, .notes, .notice, dialog .body > p) code { padding: 0; background: none; color: var(--cyan); }
:ds pre.entry, :ds pre.patch { border: 1px dashed var(--line-strong); background: none; }

/* Figures: one line each, label, dot leader, value, detail */
:ds .kpis { grid-template-columns: 25ch auto minmax(0, 1fr); column-gap: 2ch; row-gap: 2px; }
:ds .kpi { grid-column: 1 / -1; display: grid; grid-template-columns: subgrid; grid-template-areas: "label value sub"; padding: 0; border: 0; }
:ds .kpilabel { display: block; font-size: 13px; color: var(--muted); text-overflow: clip; }
:ds .kpilabel::after { content: " ................................................"; color: var(--faint); }
:ds .kpilabel .dot { margin-right: 1ch; }
:ds .kpivalue { margin: 0; font-size: 13px; line-height: inherit; font-weight: 700; letter-spacing: 0; }
:ds .kpi:has(.dot.warn) .kpivalue { color: var(--warn); }
:ds .kpisub { min-height: 0; font-size: 13px; line-height: inherit; }

/* Charts: bars drawn as stacked character cells */
:ds .charthead { margin-bottom: 10px; }
:ds .chart .legend { margin-left: 0; gap: 2px 2ch; font-size: 12px; }
:ds .swatch, :ds .tiprow .key { width: auto; height: auto; background: none; }
:ds :is(.swatch, .tiprow .key)::before { content: "█"; }
:ds :is(.swatch, .tiprow .key).s1 { color: var(--s1); }
:ds :is(.swatch, .tiprow .key).bad { color: var(--mark-bad); }
:ds :is(.swatch, .tiprow .key).amber { color: var(--mark-warn); }
:ds .plotwrap { column-gap: 1ch; }
:ds .plot { border-bottom: 1px solid var(--line-strong); }
:ds .plot .grid { height: 0; background: none; border-top: 1px dashed var(--line); }
:ds .colstack { width: min(2ch, 72%); gap: 0; -webkit-mask: repeating-linear-gradient(to top, #000 0 3px, transparent 3px 4px); mask: repeating-linear-gradient(to top, #000 0 3px, transparent 3px 4px); }
:ds :is(.yaxis, .xaxis) { font-size: 11px; color: var(--muted); }
:ds .tip { padding: 4px 1ch; border: 1px solid var(--line-strong); background: var(--bg); box-shadow: none; font-size: 12px; }
:ds .chart .empty { border-bottom: 1px dashed var(--line-strong); }

/* Tables: dense rows, a dashed rule under the head */
:ds :is(th, td) { padding: 2px 1ch; border-bottom: 0; }
:ds :is(th, td):first-child { padding-left: 0; }
:ds th { font-size: 13px; font-weight: 400; color: var(--muted); }
:ds tr:first-child > th { border-bottom: 1px dashed var(--line-strong); }
:ds tr:first-child + tr > * { padding-top: 6px; }
:ds table.devicetable th[scope="row"] { font-size: 13px; color: var(--ink); }
:ds th.item { color: var(--ink); }

/* Reach */
:ds .reachbar { padding-bottom: 8px; border-bottom: 1px dashed var(--line); }
:ds .scopes { margin-left: 0; gap: 1ch; }
:ds .scopebtn { height: 24px; padding: 0 1ch; font-size: 13px; font-weight: 400; }
:ds .scopebtn[aria-current="true"] { background: var(--ink); color: var(--bg); }
:ds .viewonly { border-bottom: 1px dashed var(--line); }
:ds .viewonly::before { content: "warn: "; font-weight: 700; }
:ds table.reach th.agent { padding-left: 1.5ch; font-size: 13px; }
:ds table.reach :is(th.agent, td.cellcol) { width: 12ch; }
:ds table.reach tr.group th { padding: 14px 0 4px; font-size: 13px; font-weight: 700; color: var(--ink); text-transform: lowercase; }
:ds table.reach tr.group th::before { content: "── "; color: var(--faint); font-weight: 400; }
:ds th.item button { font-size: 13px; }
:ds .partial { font-size: 13px; }
:ds .cell { width: 11ch; height: 22px; gap: 1ch; padding: 0 0 0 .5ch; border: 0; font-size: 13px; transition-property: background-color; }
:ds .cell::before { content: "[ ]"; width: auto; height: auto; background: none; border-radius: 0; box-shadow: none; color: var(--faint); }
:ds .cell.on::before { content: "[x]"; color: var(--ok); }
:ds .cell.observed::before { content: "[~]"; color: var(--ok); }
:ds .cell.off::before { content: "[ ]"; color: var(--muted); }
:ds .cell.repo::before { content: "[r]"; color: var(--accent); }
:ds .cell.plugin::before { content: "[p]"; color: var(--plugin); }
:ds button.cell:active:not([aria-disabled="true"]) { scale: 1; background: var(--ink); color: var(--bg); }
:ds .cell.static { width: auto; height: auto; }
:ds .mark { min-width: 0; height: auto; padding: 0; border: 0; font: inherit; color: var(--warn); }
:ds .panel.grid > .legend { border-top: 1px dashed var(--line); font-size: 12px; }
:ds .allbtn { height: 22px; padding: 0 .5ch; color: var(--accent); font-size: 13px; text-decoration: underline; text-underline-offset: 3px; text-transform: lowercase; }
:ds .allbtn:active:not(:disabled) { scale: 1; }

/* Sources */
:ds .source h2 { gap: 0 1ch; font-size: 13px; }
:ds .source h2 > code { font-size: 13px; letter-spacing: 0; }
:ds .sourcehead .meta { margin-top: 0; font-size: 13px; }
:ds dl.kv { grid-template-columns: 12ch minmax(0, 1fr); gap: 2px 2ch; margin: 12px 0; }
:ds .chips { gap: 0 2ch; }
:ds .chip2, :ds .chip2 code, :ds .chip2 .note { font-size: 13px; }
:ds .chip2 .note::before { content: "~"; }
:ds .diff { border-top: 1px dashed var(--line-strong); }
:ds .diff h3, :ds .section h3, :ds dialog h3 { color: var(--muted); }
:ds ul.stores .chip2 { padding: 2px 0; border-bottom: 0; }

/* Dialog: a double-ruled window with a hard character-cell shadow */
:ds dialog { border: 3px double var(--ink); background: var(--bg); box-shadow: 1ch 1ch 0 color-mix(in srgb, var(--ink) 16%, transparent); }
:ds dialog[open] { animation: none; }
:ds dialog::backdrop { background: rgb(0 0 0 / .45); animation: none; }
:ds dialog .body { padding: 16px 2ch 8px; }
:ds dialog .actions { padding: 10px 2ch; border-top: 1px dashed var(--line-strong); }
:ds dialog .notice { margin-bottom: 12px; }

/* Token form */
:ds .login { max-width: 54ch; padding: 22px 2ch 16px; }
:ds .login input { margin: 12px 0; }
:ds .login .btn { width: 100%; height: 28px; }

@media (hover: hover) and (pointer: fine) {
  :ds .btn:hover:not(:disabled) { border: 0; background: var(--ink); color: var(--bg); }
  :ds .btn:hover:not(:disabled)::before, :ds .btn:hover:not(:disabled)::after { color: inherit; }
  :ds .linkbtn:hover:not(:disabled), :ds .allbtn:hover, :ds summary:hover { background: var(--hover); color: var(--accent); }
  :ds .iconbtn:hover { background: var(--ink); color: var(--bg); }
  :ds .tabs button:not([aria-current]):hover, :ds .scopebtn:not([aria-current]):hover { background: var(--hover); color: var(--ink); }
  :ds button.cell:hover { border-color: transparent; background: var(--hover); }
  :ds table.reach tr:not(.group):hover > :is(td, th.item) { background: var(--sunken); }
  :ds .slot:hover { background: var(--hover); }
}
@media (max-width: 760px) {
  :ds main { padding-top: 24px; }
  :ds :is(.panel.section, .panel.chart, .kpis, .panel.source, .panel.grid) { padding-inline: 1.5ch; }
  :ds .kpis { grid-template-columns: 15ch minmax(0, 1fr); }
  :ds .kpi { grid-template-areas: "label value" ". sub"; }
  :ds table.reach :is(th.agent, td.cellcol) { width: 5ch; padding: 2px 0; text-align: center; }
  :ds .cell:not(.static) { width: 5ch; height: 36px; flex-direction: column; justify-content: center; gap: 0; padding: 0; font-size: 11px; line-height: 1.25; }
  :ds .allbtn { font-size: 11px; padding: 0; }
  :ds table.activity td { padding: 0; }
  :ds table.activity tr { border-bottom: 1px dashed var(--line); }
  :ds .btn { height: 32px; }
  :ds .tabs button { padding: 0; }
  :ds .login { width: calc(100% - 32px); margin: 14vh 16px; }
}
`;

const ledger = `
:ds {
  --bg: #f3eee2; --raised: #f8f4eb; --sunken: #e8e1d0; --hover: #e8e1d0;
  --ink: #1c1a16; --muted: #5c5549; --faint: #8b8373; --line: #d1c7b2; --line-strong: #1c1a16; --rule: #1c1a16;
  --red: #b3261e; --accent: #1c1a16; --ring: #b3261e; --primary: #1c1a16; --primary-ink: #f3eee2;
  --ok: #1c1a16; --warn: #b3261e; --bad: #b3261e; --plugin: #1c1a16;
  --s1: #2a2722; --mark-bad: #b3261e; --mark-warn: #b3261e; --axis: #1c1a16;
  --shadow-raised: 0 1px 0 rgb(0 0 0 / .04), 0 18px 48px -12px rgb(40 30 10 / .3);
  --serif: ${SERIF};
  --figures: "Iowan Old Style", "Charter", "Bitstream Charter", Cambria, Georgia, serif;
  color-scheme: light;
}
@media (prefers-color-scheme: dark) {
  :ds {
    --bg: #1d1c1a; --raised: #262522; --sunken: #2d2b27; --hover: #2d2b27;
    --ink: #ebe5d8; --muted: #aaa293; --faint: #7a7366; --line: #3e3b35; --line-strong: #ebe5d8; --rule: #ebe5d8;
    --red: #ee6f63; --accent: #ebe5d8; --ring: #ee6f63; --primary: #ebe5d8; --primary-ink: #1d1c1a;
    --ok: #ebe5d8; --warn: #ee6f63; --bad: #ee6f63; --plugin: #ebe5d8;
    --s1: #ddd6c8; --mark-bad: #ee6f63; --mark-warn: #ee6f63; --axis: #ebe5d8;
    --shadow-raised: 0 0 0 1px rgb(255 255 255 / .06), 0 24px 60px -12px rgb(0 0 0 / .7);
    color-scheme: dark;
  }
}
${SQUARE}
:ds body { font: 15px/1.5 var(--serif); }
:ds code, :ds pre { font-size: .84em; }
:ds :where(button, a, input, select, summary, [tabindex]):focus-visible { outline: 2px solid var(--ring); outline-offset: 2px; }
:ds :is(input, select) { border-color: var(--faint); background: var(--raised); font-family: var(--serif); font-size: 14px; }
:ds .muted { color: var(--muted); }
/* Small capitals are set as spaced capitals, since Georgia has no true small caps to fall back on. */
:ds :is(.where, .tabs button, .btn, .pill, .kpilabel, tr:first-child > th, .charttitle, .noteslabel, dl.kv dt, table.reach tr.group th, .diff h3, .section h3, dialog h3, .check) {
  font-family: var(--serif); text-transform: uppercase; letter-spacing: .1em; }

/* Masthead: the title in italic over a thick and a thin rule */
:ds header { min-height: 68px; gap: 0 32px; padding-bottom: 7px; background: var(--bg); backdrop-filter: none; border-bottom: 0; }
:ds header::after { content: ""; position: absolute; left: calc(max(0px, (100% - var(--col)) / 2) + 20px); right: calc(max(0px, (100% - var(--col)) / 2) + 20px); bottom: 0;
  height: 6px; border-top: 2px solid var(--rule); border-bottom: 1px solid var(--rule); }
:ds .logo { font: italic 700 27px/1 var(--serif); letter-spacing: -.02em; }
:ds .where { font-size: 11px; font-weight: 600; color: var(--muted); }
:ds .tabs { gap: 26px; }
:ds .tabs button { font-size: 11.5px; font-weight: 600; color: var(--muted); }
:ds .tabs button[aria-current="page"] { color: var(--ink); box-shadow: none; text-decoration: underline 2px; text-underline-offset: 6px; }
:ds main { padding-top: 12px; }

/* Controls */
:ds .btn { height: 30px; padding: 0 14px; border: 1px solid var(--ink); color: var(--ink); font-size: 11px; font-weight: 600; }
:ds .btn.small { height: 26px; padding: 0 10px; font-size: 10.5px; }
:ds .btn.primary { border-color: var(--ink); background: var(--ink); color: var(--bg); }
:ds .linkbtn { padding: 2px; color: var(--ink); font-size: 14px; font-style: italic; text-decoration: underline 1px; text-decoration-color: var(--faint); text-underline-offset: 3px; }
:ds .allbtn { color: var(--ink); font-size: 13px; font-style: italic; text-decoration: underline 1px; text-decoration-color: var(--faint); text-underline-offset: 3px; }
:ds summary { color: var(--ink); font-size: 14px; font-style: italic; font-weight: 400; }

/* Status: spaced capitals, red only when something is wrong */
:ds .pill { gap: 0; font-size: 10.5px; font-weight: 600; color: var(--muted); }
:ds .pill::before { display: none; }
:ds .pill:is(.applied, .no_change, .added, .hub, .planned, .modified) { color: var(--ink); }
:ds .pill:is(.refused, .conflict, .deleted, .error, .warn) { color: var(--red); }
:ds a.pill { text-decoration: underline; text-underline-offset: 3px; }
:ds .chip { height: auto; }
:ds .dot { display: none; }

/* Sections open on a heavy rule, like a newspaper data page */
:ds .stack { gap: 40px; padding-top: 22px; }
:ds .stack > * { padding-block: 0; }
:ds .stack > * + * { border-top: 0; }
:ds .pair, :ds .charts { gap: 40px 48px; }
:ds :is(.panel.section, .panel.chart, .panel.source) { padding-top: 10px; border-top: 2px solid var(--rule); }
:ds main > .section { padding-top: 10px; }
:ds :is(.section, .source) h2 { font: 700 22px/1.2 var(--serif); letter-spacing: -.01em; }
:ds .sectionhead { margin-bottom: 10px; }
:ds .needspanel h2::before { display: none; }
:ds .needspanel h2 .count { color: var(--red); font-family: var(--figures); font-variant-numeric: lining-nums; }
:ds .okline strong { font: italic 700 18px var(--serif); }
:ds ul.needs li::before { width: 5px; height: 5px; border-radius: 0; background: var(--red); }
:ds .needspanel ul.needs li { border-bottom: 1px solid var(--line); }
:ds .needspanel ul.needs li:last-child { border-bottom: 1px solid var(--rule); }
:ds :is(.needtext, .notes) code { background: var(--sunken); }
:ds p.notes { font-size: 14px; }
:ds .noteslabel { font-size: 10.5px; }
:ds .notice { margin: 20px 0 0; padding: 10px 0; border-top: 2px solid var(--rule); border-bottom: 1px solid var(--rule); background: none; }
:ds .notice .noticehead strong { font: 700 18px var(--serif); }
:ds .notice.error .noticehead strong { color: var(--red); }
:ds dialog .notice { margin: 0 0 12px; }
:ds pre.entry { border-color: var(--line); background: var(--raised); }

/* Figures: column rules between, large lining numerals */
:ds .kpis { padding-top: 6px; }
:ds .kpi { padding: 0 24px; }
:ds .kpi:first-child { padding-left: 0; }
:ds .kpi + .kpi { border-left: 1px solid var(--line); }
:ds .sectionhead > .linkbtn, :ds .okline > .linkbtn { margin-right: -2px; }
:ds .linkbtn.more { margin-left: -2px; }
:ds .kpilabel { font-size: 11px; font-weight: 600; color: var(--muted); }
:ds .kpivalue { margin-top: 8px; font: 400 46px/1.05 var(--figures); letter-spacing: -.02em; font-variant-numeric: lining-nums tabular-nums; }
:ds .kpi:has(.dot.warn) .kpivalue { color: var(--red); }
:ds .kpisub { margin-top: 8px; font: italic 14px/20px var(--serif); }

/* Charts: ink bars, red for failure, red hatching for the warning series */
:ds .charthead { margin-bottom: 14px; }
:ds .charttitle { font-size: 12px; font-weight: 700; }
:ds .charttitle .muted { font-style: italic; font-weight: 400; text-transform: none; letter-spacing: 0; }
:ds .chart .legend { font-size: 13px; font-style: italic; }
:ds .swatch, :ds .tiprow .key { width: 10px; height: 10px; }
:ds .amber { background: repeating-linear-gradient(-45deg, var(--red) 0 1px, transparent 1px 3.5px); box-shadow: inset 0 0 0 1px var(--red); }
:ds .plotwrap { grid-template-rows: 136px auto; }
:ds .plot { border-bottom: 1px solid var(--axis); }
:ds .plot .grid { height: 0; background: none; border-top: 1px dotted var(--faint); }
:ds .colstack { width: min(12px, 50%); gap: 1px; }
:ds :is(.yaxis, .xaxis) { font: italic 12px var(--figures); color: var(--muted); }
:ds .tip { border: 1px solid var(--ink); background: var(--raised); box-shadow: none; font: 13px var(--serif); }
:ds .chart .empty { font-style: italic; }

/* Tables */
:ds :is(th, td) { padding: 7px 12px; }
:ds :is(th, td):first-child { padding-left: 0; }
:ds tr:first-child > th { padding-bottom: 5px; border-bottom: 1px solid var(--rule); font-size: 10.5px; font-weight: 600; color: var(--muted); }
:ds table.activity td { font-size: 14px; }
:ds table.activity td:first-child { font-style: italic; }
:ds table.devicetable th[scope="row"] { font-size: 15px; }

/* Reach */
:ds .reachbar { padding-bottom: 10px; border-bottom: 1px solid var(--rule); }
:ds .scopebtn { padding: 0 10px; color: var(--muted); font: 15px var(--serif); }
:ds .scopebtn[aria-current="true"] { background: none; color: var(--ink); font-weight: 700; text-decoration: underline 2px; text-underline-offset: 6px; }
:ds .viewonly { color: var(--red); font-style: italic; border-bottom: 1px solid var(--line); }
:ds table.reach th.agent { font-size: 10.5px; }
:ds table.reach tr.group th { padding: 24px 0 5px; border-bottom: 1px solid var(--rule); font-size: 11px; font-weight: 700; color: var(--ink); }
:ds table.reach td { border-bottom: 1px solid var(--line); }
:ds th.item button { font: 15px var(--serif); }
:ds .partial { font-size: 13px; font-style: italic; }
:ds .cell { gap: 6px; padding-left: 10px; font: 14px var(--serif); }
:ds .cell::before { content: ""; display: inline-block; width: 1em; height: auto; background: none; border-radius: 0; box-shadow: none; text-align: center; font-size: 11px; line-height: 1; }
:ds .cell.on::before { content: "■"; }
:ds .cell.observed::before { content: "□"; }
:ds .cell.off { font-style: italic; }
:ds .cell.off::before { content: "–"; color: var(--faint); font-style: normal; }
:ds .cell.repo::before { content: "◧"; }
:ds .cell.plugin::before { content: "◆"; }
:ds .mark { border-color: var(--muted); font: 600 9px var(--serif); }
:ds .panel.grid > .legend { border-top: 1px solid var(--rule); font-size: 13px; font-style: italic; }

/* Sources */
:ds .source h2 > code { font-family: var(--serif); font-size: 1em; font-weight: 700; letter-spacing: -.01em; }
:ds .sourcehead .meta { font-size: 14px; font-style: italic; }
:ds .sourcehead .meta code { font-style: normal; }
:ds dl.kv { gap: 10px 16px; font-size: 14px; }
:ds dl.kv dt { padding-top: 2px; font-size: 10.5px; font-weight: 600; }
:ds .chip2, :ds .chip2 .note { font-size: 14px; }
:ds .chip2.changed code, :ds .chip2 .note { color: var(--red); }
:ds .chip2 .note { font-style: italic; }
:ds .diff { border-top: 1px dotted var(--rule); font-size: 15px; }
:ds pre.patch .add { font-weight: 700; }
:ds pre.patch .del { text-decoration: line-through; }
:ds .diff h3, :ds .section h3, :ds dialog h3 { font-size: 10.5px; color: var(--ink); }
:ds pre.patch { border-color: var(--line); background: var(--raised); }
:ds .sourcefoot > .muted { font-style: italic; }

/* Dialog: a printed card on the page */
:ds dialog { border: 1px solid var(--ink); background: var(--raised); }
:ds dialog .body { padding: 24px 28px 14px; }
:ds dialog h2 { margin-bottom: 12px; padding-bottom: 10px; border-bottom: 1px solid var(--rule); font: 700 24px/1.15 var(--serif); }
:ds dialog .actions { padding: 12px 28px; border-top: 1px solid var(--rule); }
:ds dialog::backdrop { background: rgb(28 26 22 / .45); }

/* Token form */
:ds .login { max-width: 440px; }
:ds .login h1 { padding-bottom: 10px; border-bottom: 3px double var(--rule); font: italic 700 44px/1 var(--serif); }
:ds .login input { height: 40px; padding: 0 2px; border: 0; border-bottom: 1px solid var(--ink); background: transparent; font-family: ${MONO}; }

@media (hover: hover) and (pointer: fine) {
  :ds .btn:hover:not(:disabled) { border-color: var(--ink); background: var(--ink); color: var(--bg); }
  :ds .btn.primary:hover:not(:disabled) { border-color: var(--red); background: var(--red); color: var(--bg); }
  :ds :is(.linkbtn, .allbtn):hover:not(:disabled) { background: none; color: var(--ink); text-decoration-color: var(--ink); }
  :ds .tabs button:hover, :ds .scopebtn:hover { color: var(--ink); }
  :ds button.cell:hover { border-color: var(--line); background: var(--raised); }
  :ds table.reach tr:not(.group):hover > :is(td, th.item) { background: var(--raised); }
  :ds .slot:hover { background: color-mix(in srgb, var(--ink) 7%, transparent); }
}
@media (max-width: 900px) {
  :ds .kpi { padding: 0 14px; }
  :ds .kpivalue { font-size: 34px; }
}
@media (max-width: 760px) {
  :ds header { position: relative; min-height: 0; padding-bottom: 0; }
  :ds header::after { left: 16px; right: 16px; }
  :ds .logo { font-size: 23px; }
  :ds .tabs { margin-bottom: 7px; }
  :ds .tabs button { height: 40px; }
  :ds .kpi { padding: 0 10px; }
  :ds .kpivalue { font-size: 24px; }
  :ds .kpisub { font-size: 13px; line-height: 17px; }
  :ds table.reach :is(th.agent, td.cellcol) { padding: 4px 1px; }
  :ds .cell:not(.static) { width: 42px; height: 36px; gap: 2px; padding: 0; font-size: 11px; line-height: 1; }
  :ds table.activity td { padding: 0; border: 0; font-size: 14px; }
  :ds table.activity tr { border-bottom: 1px solid var(--line); }
  :ds .stack { gap: 32px; }
}
`;

const instrument = `
:ds {
  --bg: #d6d5cf; --panel: #e8e7e2; --raised: #f1f0ec; --sunken: #c4cabc; --lcd-ink: #1f241b; --hover: #dcdbd5;
  --ink: #1b1b1a; --muted: #57564f; --faint: #8a8983; --line: #c4c3bc; --line-strong: #9c9b94;
  --signal: #d9530a; --accent: #d9530a; --ring: #d9530a; --primary: #e2580b; --primary-ink: #1b1b1a;
  --ok: #2b8a3c; --warn: #b84604; --bad: #c42b1c; --plugin: #6b4fc8; --repo: #2f6fb5; --led-off: #aeada6;
  --s1: #45443f; --mark-bad: #e2580b; --mark-warn: #e2580b; --axis: #57564f;
  --label: system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
  color-scheme: light;
}
@media (prefers-color-scheme: dark) {
  :ds {
    --bg: #101112; --panel: #191a1c; --raised: #212225; --sunken: #0a0b0b; --lcd-ink: #ebe8df; --hover: #27292c;
    --ink: #e6e4dc; --muted: #8f8d86; --faint: #5d5c57; --line: #292b2e; --line-strong: #3a3c40;
    --signal: #ff6b1a; --accent: #ff6b1a; --ring: #ff6b1a; --primary: #ff6b1a; --primary-ink: #101112;
    --ok: #6fd37f; --warn: #ff6b1a; --bad: #ff5240; --plugin: #a993ff; --repo: #5aa8ff; --led-off: #34363a;
    --s1: #b9b6ad; --mark-bad: #ff6b1a; --mark-warn: #ff6b1a; --axis: #5d5c57;
    color-scheme: dark;
  }
}
${SQUARE}
:ds body { font: 13px/1.45 var(--label); }
:ds :where(button, a, input, select, summary, [tabindex]):focus-visible { outline: 2px solid var(--ring); outline-offset: 2px; }
:ds .muted { color: var(--muted); }
:ds :is(input, select) { height: 30px; border: 1px solid var(--line-strong); background: var(--sunken); color: var(--lcd-ink); font: 12px ${MONO}; }
/* Engraved panel labels */
:ds :is(.tabs button, .btn, .linkbtn, .allbtn, .pill, .kpilabel, .charttitle, .chart .legend, tr:first-child > th, .section h2, dl.kv dt, table.reach tr.group th,
  .diff h3, .section h3, dialog h3, .check, summary, .noteslabel, .logo) {
  font-family: var(--label); font-weight: 600; text-transform: uppercase; letter-spacing: .1em; }
:ds :is(summary, dialog h2, .section h2) code { text-transform: none; letter-spacing: 0; }

/* Shell */
:ds header { min-height: 52px; background: var(--panel); backdrop-filter: none; border-bottom: 1px solid var(--line-strong); }
:ds .logo { font-size: 12px; letter-spacing: .2em; }
:ds .where { font: 11.5px ${MONO}; }
:ds .tabs { align-self: center; gap: 0; }
:ds .tabs button { height: 30px; padding: 0 16px; border: 1px solid var(--line-strong); background: var(--panel); color: var(--muted); font-size: 10.5px; }
:ds .tabs button + button { border-left: 0; }
:ds .tabs button[aria-current="page"] { background: var(--raised); color: var(--ink); box-shadow: inset 0 2px 0 var(--signal); }
:ds main { padding-top: 12px; counter-reset: mod; }

/* Keys */
:ds .btn { height: 30px; padding: 0 12px; border: 1px solid var(--line-strong); background: linear-gradient(var(--raised), var(--panel)); color: var(--ink); font-size: 10.5px;
  box-shadow: inset 0 1px 0 rgb(255 255 255 / .08), 0 1px 0 rgb(0 0 0 / .3); transition-property: background-color, border-color, translate, box-shadow; }
:ds .btn:active:not(:disabled) { scale: 1; translate: 0 1px; box-shadow: inset 0 1px 3px rgb(0 0 0 / .35); }
:ds .btn.small { height: 26px; padding: 0 9px; font-size: 10px; }
:ds .btn.primary { border-color: color-mix(in srgb, var(--primary) 70%, #000); background: var(--primary); color: var(--primary-ink); }
:ds .linkbtn, :ds .allbtn { padding: 4px 6px; color: var(--muted); font-size: 10.5px; }
:ds .linkbtn:active:not(:disabled), :ds .allbtn:active:not(:disabled) { scale: 1; translate: 0 1px; }
:ds .allbtn { height: 24px; border: 1px solid var(--line-strong); font-size: 9.5px; }
:ds summary { margin-left: 0; color: var(--muted); font-size: 10.5px; }
:ds .iconbtn { color: var(--muted); }

/* Status: plates with a bar LED */
:ds .pill { gap: 6px; height: 20px; padding: 0 6px; border: 1px solid var(--line-strong); color: var(--muted); font-size: 9.5px; }
:ds .pill::before { width: 9px; height: 4px; border-radius: 0; background: var(--led-off); }
:ds .pill:is(.applied, .no_change, .added, .quiet)::before { background: var(--ok); box-shadow: 0 0 6px color-mix(in srgb, var(--ok) 70%, transparent); }
:ds .pill:is(.hub, .planned, .modified)::before { background: var(--repo); box-shadow: 0 0 6px color-mix(in srgb, var(--repo) 70%, transparent); }
:ds .pill.warn::before { background: var(--signal); box-shadow: 0 0 6px var(--signal); }
:ds .pill.warn { color: var(--ink); border-color: var(--signal); }
:ds .pill:is(.refused, .conflict, .deleted, .error)::before { background: var(--bad); box-shadow: 0 0 6px var(--bad); }
:ds .pill:is(.refused, .conflict, .deleted, .error) { color: var(--bad); border-color: var(--bad); }
:ds .pill code { text-transform: none; letter-spacing: 0; }
:ds .chip { height: 26px; padding: 0 8px; }
:ds .dot { width: 10px; height: 4px; border-radius: 0; background: var(--led-off); }
:ds .dot.ok { background: var(--ok); box-shadow: 0 0 6px color-mix(in srgb, var(--ok) 70%, transparent); }
:ds .dot.warn { background: var(--signal); box-shadow: 0 0 6px var(--signal); }

/* Modules on a strict grid, each with a numbered label strip */
:ds .stack { gap: 10px; }
:ds .stack > * { padding-block: 0; }
:ds .stack > * + * { border-top: 0; }
:ds .pair, :ds .charts { gap: 10px; }
:ds :is(.panel.section, .panel.chart, .panel.source, .panel.grid, .kpi, .login) { padding: 0 14px 14px; border: 1px solid var(--line-strong); background: var(--panel); }
:ds main > .section { padding-top: 0; }
:ds :is(.section > .sectionhead, .charthead, .source .sourcehead, .reachbar, .kpilabel, .login h1) {
  min-height: 32px; margin: 0 -14px 12px; padding: 0 14px; background: var(--raised); border-bottom: 1px solid var(--line-strong); }
:ds .section h2 { gap: 10px; font-size: 10.5px; line-height: 32px; color: var(--ink); }
:ds :is(.panel.section h2, .charttitle, .kpilabel, .panel.source h2)::before, :ds .needsok::before {
  counter-increment: mod; content: counter(mod, decimal-leading-zero); align-self: auto; width: auto; height: auto; margin-right: 10px;
  background: none; border-radius: 0; color: var(--signal); font: 600 11px ${MONO}; letter-spacing: 0; }
:ds .needsok { position: relative; padding-top: 44px; }
:ds .needsok::before { position: absolute; top: 0; left: 0; right: 0; height: 32px; padding-left: 14px; line-height: 32px; background: var(--raised); border-bottom: 1px solid var(--line-strong); }
:ds .needsok::after { content: "Status"; position: absolute; top: 0; left: calc(14px + 2ch + 10px); line-height: 32px; color: var(--ink);
  font: 600 10.5px/32px var(--label); text-transform: uppercase; letter-spacing: .1em; }
:ds .needspanel h2 .count { display: inline-grid; place-items: center; min-width: 24px; height: 18px; padding: 0 5px; border: 1px solid var(--line-strong);
  background: var(--sunken); color: var(--signal); font: 600 11.5px ${MONO}; letter-spacing: 0; }
:ds .sectionhead > .linkbtn { margin-right: -6px; }
:ds .needspanel ul.needs li { border-bottom: 1px solid var(--line); }
:ds .needspanel ul.needs li:last-child { border-bottom: 0; }
:ds ul.needs li::before { top: .7em; width: 8px; height: 3px; border-radius: 0; background: var(--signal); }
:ds :is(.needtext, .notes) code { background: var(--sunken); color: var(--lcd-ink); }
:ds .okline strong { font: 600 12px ${MONO}; }
:ds .notice { margin: 0 0 10px; padding: 10px 14px; border: 1px solid var(--line-strong); border-left: 3px solid var(--signal); background: var(--panel); }
:ds .notice.ok { border-left-color: var(--ok); }
:ds .notice.error { border-left-color: var(--bad); }
:ds .notice .noticehead strong { font: 600 12px var(--label); text-transform: uppercase; letter-spacing: .08em; }
:ds pre.entry { border-color: var(--line-strong); background: var(--sunken); color: var(--lcd-ink); }

/* Figures: LCD readouts */
:ds .kpis { gap: 10px; padding: 0; }
:ds .kpi + .kpi { border-left: 1px solid var(--line-strong); }
:ds .kpilabel { display: flex; margin-bottom: 0; font-size: 10px; color: var(--muted); }
:ds .kpilabel .dot { order: 2; margin-left: auto; }
:ds .kpivalue { margin-top: 12px; padding: 10px 12px; border: 1px solid var(--line-strong); background: var(--sunken); color: var(--lcd-ink);
  box-shadow: inset 0 2px 6px rgb(0 0 0 / .3); font: 500 30px/1 ${MONO}; letter-spacing: -.03em; }
:ds .kpi:has(.dot.warn) .kpivalue { color: var(--signal); }
:ds .kpisub { margin-top: 8px; font: 11.5px/16px ${MONO}; }

/* Charts: a scope screen with tick-marked axes */
:ds .charthead { align-items: center; }
:ds .charttitle { display: flex; align-items: center; font-size: 10.5px; line-height: 32px; }
:ds .charttitle .muted { margin-left: 6px; font-weight: 400; }
:ds .chart .legend { gap: 4px 12px; font-size: 9.5px; color: var(--muted); }
:ds .swatch, :ds .tiprow .key { width: 9px; height: 9px; }
:ds .amber { background: repeating-linear-gradient(-45deg, var(--signal) 0 1.5px, transparent 1.5px 3.5px); box-shadow: inset 0 0 0 1px var(--signal); }
:ds .plotwrap { grid-template-rows: 130px auto; column-gap: 8px; }
:ds .plot { border: 1px solid var(--line-strong); border-bottom-color: var(--axis); background: var(--sunken); }
:ds .plot .grid { height: 0; background: none; border-top: 1px dashed color-mix(in srgb, var(--faint) 55%, transparent); }
:ds .colstack { width: min(10px, 50%); gap: 1px; }
:ds :is(.yaxis, .xaxis) { font: 10px ${MONO}; color: var(--muted); }
:ds .yaxis span::after { content: ""; position: absolute; top: 50%; right: -8px; width: 6px; height: 1px; background: var(--faint); }
:ds .xaxis { margin-top: 8px; }
:ds .xaxis span { position: relative; }
:ds .xaxis span::before { content: ""; position: absolute; top: -8px; left: 50%; width: 1px; height: 5px; background: var(--faint); }
:ds .tip { border: 1px solid var(--line-strong); background: var(--raised); box-shadow: 0 8px 24px rgb(0 0 0 / .35); font: 11.5px ${MONO}; }
:ds .chart .empty { border: 1px solid var(--line-strong); background: var(--sunken); padding: 0 0 10px 10px; font: 11.5px ${MONO}; }

/* Tables */
:ds :is(th, td) { padding: 6px 10px; border-bottom: 1px solid var(--line); }
:ds :is(th, td):first-child { padding-left: 0; }
:ds tr:first-child > th { border-bottom-color: var(--line-strong); font-size: 9.5px; color: var(--muted); }
:ds :is(td, table.devicetable th[scope="row"]) { font: 12px ${MONO}; }

/* Reach */
:ds .panel.grid { padding-bottom: 12px; }
:ds .reachbar { padding-block: 8px; }
:ds .scopes { gap: 0; margin-left: 0; }
:ds .scopebtn { height: 28px; padding: 0 10px; border: 1px solid var(--line-strong); background: var(--panel); color: var(--muted); font: 600 11.5px ${MONO}; }
:ds .scopebtn + .scopebtn { border-left: 0; }
:ds .scopebtn[aria-current="true"] { background: var(--raised); color: var(--ink); box-shadow: inset 0 2px 0 var(--signal); }
:ds .viewonly { color: var(--signal); font: 11.5px ${MONO}; }
:ds table.reach th.agent { font-size: 9.5px; }
:ds table.reach tr.group th { padding: 18px 0 6px; color: var(--signal); font-size: 9.5px; }
:ds th.item, :ds table.reach tr:first-child th:first-child { background: var(--panel); }
:ds th.item button { font-size: 12px; }
:ds .partial { font: 11px ${MONO}; }
:ds .cell { width: 84px; height: 26px; gap: 7px; padding: 0 0 0 8px; border: 1px solid var(--line); background: var(--raised);
  font: 11px ${MONO}; text-transform: uppercase; letter-spacing: .04em; transition-property: border-color, background-color, translate; }
:ds button.cell:active:not([aria-disabled="true"]) { scale: 1; translate: 0 1px; }
:ds .cell::before { width: 9px; height: 4px; border-radius: 0; background: var(--led-off); box-shadow: none; }
:ds .cell.on::before { background: var(--ok); box-shadow: 0 0 6px color-mix(in srgb, var(--ok) 70%, transparent); }
:ds .cell.observed::before { background: none; box-shadow: inset 0 0 0 1px var(--ok); }
:ds .cell.off::before { background: var(--led-off); }
:ds .cell.repo::before { background: var(--repo); box-shadow: 0 0 6px color-mix(in srgb, var(--repo) 70%, transparent); }
:ds .cell.plugin::before { background: var(--plugin); box-shadow: 0 0 6px color-mix(in srgb, var(--plugin) 70%, transparent); }
:ds .cell:is(.na, .unset), :ds .cell[aria-disabled="true"] { border-color: transparent; background: none; }
:ds .cell.static { border: 0; background: none; }
:ds .mark { border-color: var(--line-strong); }
:ds .panel.grid > .legend { border-top: 1px solid var(--line-strong); font: 11px ${MONO}; }

/* Sources */
:ds .source .sourcehead { padding-block: 10px; }
:ds .source h2 { align-items: center; font: 600 13px ${MONO}; }
:ds .source h2 > code { font-size: 13px; letter-spacing: 0; }
:ds .sourcehead .meta { font: 11.5px ${MONO}; }
:ds dl.kv { margin: 0 0 12px; font-size: 12px; }
:ds dl.kv dt { padding-top: 2px; font-size: 9.5px; }
:ds .chip2 code { font-size: 12px; }
:ds .chip2 .note { color: var(--signal); font: 10.5px ${MONO}; text-transform: uppercase; }
:ds .chip2.changed code { color: var(--signal); }
:ds .sourcefoot { margin-top: 0; padding-top: 10px; border-top: 1px solid var(--line); }
:ds .diff { border-top: 1px dashed var(--line-strong); }
:ds .diff h3, :ds .section h3, :ds dialog h3 { font-size: 9.5px; }
:ds pre.patch { border-color: var(--line-strong); background: var(--sunken); color: var(--lcd-ink); }
:ds ul.stores .chip2 { border-bottom-color: var(--line); }
:ds ul.stores .chip2 code { font-size: 12px; }

/* Dialog: a module lifted off the rack */
:ds dialog { border: 1px solid var(--line-strong); background: var(--panel); box-shadow: 0 0 0 1px rgb(0 0 0 / .4), 0 24px 60px rgb(0 0 0 / .5); }
:ds dialog .body { padding: 0 20px 12px; }
:ds dialog h2 { margin: 0 -20px 14px; padding: 0 20px; line-height: 38px; border-bottom: 1px solid var(--line-strong); background: var(--raised);
  font: 600 11px/38px var(--label); text-transform: uppercase; letter-spacing: .12em; }
:ds dialog h2 code { font: 600 12px ${MONO}; }
:ds dialog .actions { padding: 10px 20px; border-top: 1px solid var(--line-strong); background: var(--raised); }
:ds dialog::backdrop { background: rgb(0 0 0 / .55); }

/* Token form */
:ds .login { max-width: 420px; padding: 0 16px 16px; }
:ds .login h1 { margin: 0 -16px 14px; padding: 0 16px; font: 600 11px/34px var(--label); text-transform: uppercase; letter-spacing: .2em; }
:ds .login input { height: 34px; }

@media (hover: hover) and (pointer: fine) {
  :ds .btn:hover:not(:disabled) { border-color: var(--faint); background: linear-gradient(var(--raised), var(--raised)); }
  :ds .btn.primary:hover:not(:disabled) { border-color: var(--primary); background: color-mix(in srgb, var(--primary) 88%, #fff); }
  :ds :is(.linkbtn, .allbtn):hover:not(:disabled), :ds summary:hover { background: var(--hover); color: var(--ink); }
  :ds .tabs button:hover, :ds .scopebtn:hover { color: var(--ink); background: var(--raised); }
  :ds button.cell:hover { border-color: var(--faint); background: var(--raised); }
  :ds table.reach tr:not(.group):hover > :is(td, th.item) { background: var(--hover); }
  :ds .slot:hover { background: color-mix(in srgb, var(--ink) 8%, transparent); }
}
@media (max-width: 900px) {
  :ds .kpivalue { font-size: 22px; }
}
@media (max-width: 760px) {
  :ds .tabs { gap: 0; margin-top: 6px; padding: 0 16px 10px; border-top: 0; }
  :ds .tabs button { height: 36px; }
  :ds .kpis { gap: 6px; }
  :ds .kpi { padding: 0 8px 8px; }
  :ds .kpilabel { margin-inline: -8px; padding-inline: 8px; }
  :ds .kpis .kpi .kpilabel::before { margin-right: 0; font-size: 0; }
  :ds .kpivalue { padding: 7px 6px; font-size: 14px; letter-spacing: -.03em; }
  :ds .kpisub { font-size: 10.5px; line-height: 14px; }
  :ds table.reach :is(th.agent, td.cellcol) { padding: 4px 1px; }
  :ds .cell:not(.static) { width: 42px; height: 36px; gap: 4px; padding: 0; font-size: 9.5px; line-height: 1; }
  :ds .allbtn { padding: 0 4px; }
  :ds table.activity td { padding: 0; border: 0; }
  :ds table.activity tr { border-bottom: 1px solid var(--line); }
  :ds .login { width: calc(100% - 32px); margin: 14vh 16px; }
}
`;

const raw = `
:ds {
  --bg: #ffffff; --raised: #ffffff; --sunken: #ececec; --hover: #ececec;
  --ink: #000000; --muted: #3a3a3a; --faint: #6b6b6b; --line: #000000; --line-strong: #000000;
  --link: #0000ee; --visited: #551a8b; --accent: #0000ee; --ring: #0000ee; --primary: #000000; --primary-ink: #ffffff;
  --ok: #006b00; --warn: #000000; --hl: #ffe600; --bad: #d40000; --bad-ink: #ffffff; --plugin: #000000;
  --s1: #000000; --mark-bad: #d40000; --mark-warn: #ffe600; --axis: #000000;
  --times: "Times New Roman", Times, serif;
  color-scheme: light;
}
@media (prefers-color-scheme: dark) {
  :ds {
    --bg: #000000; --raised: #000000; --sunken: #222222; --hover: #222222;
    --ink: #ffffff; --muted: #d2d2d2; --faint: #9c9c9c; --line: #ffffff; --line-strong: #ffffff;
    --link: #9ec5ff; --visited: #d4adff; --accent: #9ec5ff; --ring: #ffe600; --primary: #ffffff; --primary-ink: #000000;
    --ok: #63e463; --bad: #ff5c5c; --bad-ink: #000000;
    --s1: #ffffff; --mark-bad: #ff5c5c; --mark-warn: #ffe600; --axis: #ffffff;
    color-scheme: dark;
  }
}
${SQUARE}
:ds body { font: 17px/1.4 var(--times); -webkit-font-smoothing: auto; }
:ds code, :ds pre { font-size: .86em; }
:ds :where(button, a, input, select, summary, [tabindex]):focus-visible { outline: 3px solid var(--ring); outline-offset: 2px; }
:ds .muted { color: var(--muted); }
:ds .error { font-weight: 700; }
:ds a { color: var(--link); }
:ds a:visited { color: var(--visited); }
:ds :is(input, select) { height: 36px; border: 2px solid var(--ink); background: var(--bg); font: 16px var(--times); }

/* Shell */
:ds header { position: static; align-items: baseline; gap: 4px 28px; min-height: 0; padding-top: 14px; padding-bottom: 10px; background: var(--bg); backdrop-filter: none; border-bottom: 4px solid var(--ink); }
:ds .logo { font: 700 30px/1 var(--times); letter-spacing: -.01em; }
:ds .where { color: var(--ink); font-size: 17px; }
:ds .tabs { align-self: baseline; gap: 18px; }
:ds .tabs button { color: var(--link); font-size: 19px; font-weight: 400; text-decoration: underline; text-underline-offset: 3px; }
:ds .tabs button[aria-current="page"] { color: var(--ink); font-weight: 700; text-decoration: none; box-shadow: none; }
:ds header .status { align-self: center; }

/* Controls: links are links, buttons are boxes */
:ds .btn { height: 36px; padding: 0 14px; border: 2px solid var(--ink); background: var(--bg); color: var(--ink); font: 700 16px var(--times); }
:ds .btn.small { height: 30px; padding: 0 10px; font-size: 15px; }
:ds .btn.primary { background: var(--ink); color: var(--bg); }
:ds :is(.linkbtn, .allbtn, summary) { height: auto; padding: 0; margin-left: 0; color: var(--link); font: 17px var(--times); text-decoration: underline; text-underline-offset: 3px; }
:ds .allbtn { font-size: 15px; }
:ds .iconbtn { border: 2px solid var(--ink); color: var(--ink); }

/* Status: the word itself, highlighted when it needs a person */
:ds .pill { gap: 0; padding: 0 4px; color: var(--ink); font: 700 14px/1.4 var(--times); text-transform: uppercase; }
:ds .pill::before { display: none; }
:ds .pill:is(.applied, .no_change, .added, .quiet) { color: var(--ok); }
:ds .pill.warn { background: var(--hl); color: #000; }
:ds .pill:is(.refused, .conflict, .deleted, .error) { background: var(--bad); color: var(--bad-ink); }
:ds .pill.hub { box-shadow: inset 0 0 0 2px var(--ink); }
:ds a.pill { color: var(--link); text-transform: none; font-weight: 400; text-decoration: underline; }
:ds .chip { height: auto; }
:ds .dot { display: none; }

/* Structure shows: heavy rules between sections, big headings */
:ds .stack > * { padding-block: 30px; }
:ds .stack > * + * { border-top: 4px solid var(--ink); }
:ds .pair { gap: 30px 48px; }
:ds :is(.section, .source) h2 { font: 700 32px/1.1 var(--times); letter-spacing: -.01em; }
:ds .sectionhead { margin-bottom: 14px; }
:ds .needspanel h2::before { display: none; }
:ds .needspanel h2 .count { padding: 0 6px; background: var(--hl); color: #000; }
:ds .needspanel ul.needs { counter-reset: need; }
:ds .needspanel ul.needs li { position: relative; gap: 8px 16px; padding-left: 1.6em; border-bottom: 2px solid var(--ink); }
:ds .needspanel ul.needs li:last-child { border-bottom: 0; }
:ds .needspanel ul.needs li::before { counter-increment: need; content: counter(need) "."; display: block; position: absolute; top: 8px; left: 0; width: auto; height: auto; background: none; border-radius: 0; font-weight: 700; }
:ds ul.needs li::before { width: 7px; height: 7px; border-radius: 0; background: var(--ink); }
:ds :is(.needtext, .notes) code { background: var(--sunken); }
:ds .okline strong { font-size: 22px; }
:ds p.notes { font-size: 16px; color: var(--ink); }
:ds .notice { margin: 20px 0 0; padding: 12px 16px; border: 4px solid var(--ink); background: var(--bg); }
:ds .notice.attn { border-color: var(--hl); box-shadow: inset 0 0 0 2px var(--ink); }
:ds .notice.error { border-color: var(--bad); }
:ds .notice .noticehead strong { font-size: 20px; }
:ds dialog .notice { margin: 0 0 12px; }
:ds pre.entry, :ds pre.patch { border: 2px solid var(--ink); background: var(--bg); }

/* Figures: as big as the column allows */
:ds .kpis { padding-top: 26px; }
:ds .kpi { padding: 0 20px; }
:ds .kpi:first-child { padding-left: 0; }
:ds .kpi + .kpi { border-left: 4px solid var(--ink); }
:ds .sectionhead > .linkbtn, :ds .okline > .linkbtn { margin-right: 0; }
:ds .linkbtn.more { margin-left: 0; }
:ds :is(.check, ul.stores .chip2 .muted) { font-size: 16px; }
:ds .kpilabel { color: var(--ink); font: 700 17px var(--times); }
:ds .kpivalue { justify-self: start; max-width: 100%; margin-top: 6px; font: 700 64px/1 var(--times); letter-spacing: -.03em; }
:ds .kpi:has(.dot.warn) .kpivalue { padding: 0 6px; background: var(--hl); color: #000; }
:ds .kpisub { min-height: 24px; margin-top: 8px; color: var(--muted); font: 17px/24px var(--times); }

/* Charts */
:ds .charttitle { font: 700 21px var(--times); }
:ds .chart .legend { color: var(--ink); font-size: 15px; }
:ds .swatch, :ds .tiprow .key { width: 14px; height: 14px; }
:ds .amber { box-shadow: inset 0 0 0 1px #000; }
:ds .plotwrap { grid-template-rows: 140px auto; }
:ds .plot { border-bottom: 3px solid var(--axis); }
:ds .plot .grid { display: none; }
:ds .colstack { width: min(22px, 70%); gap: 0; }
:ds :is(.yaxis, .xaxis) { color: var(--ink); font: 14px var(--times); }
:ds .tip { border: 2px solid var(--ink); background: var(--bg); box-shadow: none; font: 15px var(--times); }
:ds .chart .empty { border-bottom: 3px solid var(--axis); color: var(--ink); font-size: 17px; }

/* Tables: every cell ruled */
:ds table { border: 2px solid var(--ink); }
:ds :is(th, td) { padding: 6px 10px; border: 1px solid var(--ink); }
:ds :is(th, td):first-child { padding-left: 10px; }
:ds :is(tr:last-child > td, tr:last-child > th) { border-bottom: 1px solid var(--ink); }
:ds th { color: var(--ink); font: 700 15px var(--times); }
:ds :is(table.activity td, table.devicetable th[scope="row"]) { font-size: 16px; }
:ds table.activity td:first-child { color: var(--ink); }
:ds table.devicetable .name { font-weight: 700; }

/* Reach */
:ds .reachbar { gap: 8px 18px; padding-bottom: 12px; border-bottom: 4px solid var(--ink); }
:ds .scopes { gap: 4px 16px; margin-left: 0; }
:ds .scopebtn { height: auto; padding: 0; color: var(--link); font: 17px var(--times); text-decoration: underline; text-underline-offset: 3px; }
:ds .scopebtn[aria-current="true"] { background: none; color: var(--ink); font-weight: 700; text-decoration: none; }
:ds .viewonly { padding: 8px; border: 0; background: var(--hl); color: #000; font-weight: 700; }
:ds .panel.grid .scroll { margin-top: 16px; }
:ds table.reach :is(th.agent, td.cellcol) { width: 84px; }
:ds table.reach th.agent { padding-left: 10px; font-size: 15px; }
:ds table.reach td { padding: 4px 10px; }
:ds table.reach tr.group th { padding: 10px; background: var(--sunken); color: var(--ink); font-size: 17px; }
:ds th.item, :ds table.reach tr:first-child th:first-child { background: var(--bg); }
:ds th.item button { margin-left: 0; padding: 0; color: var(--link); font: 16px var(--times); text-decoration: underline; text-underline-offset: 3px; }
:ds .partial { color: var(--ink); font-size: 14px; }
:ds .cell { width: auto; height: auto; gap: 4px; padding: 2px 0; border: 0; color: var(--link); font: 16px var(--times); text-decoration: underline; text-underline-offset: 3px; }
:ds .cell::before { display: none; }
:ds .cell.on { font-weight: 700; }
:ds .cell.observed { color: var(--link); font-style: italic; }
:ds .cell.off { color: var(--link); }
:ds :is(.cell.na, .cell.unset, .cell[aria-disabled="true"], .cell.static) { color: var(--ink); text-decoration: none; }
:ds .mark { border-color: var(--ink); color: var(--ink); font: 700 11px var(--times); }
:ds .panel.grid > .legend { gap: 6px 24px; padding-top: 16px; border-top: 0; color: var(--ink); font-size: 16px; }

/* Sources */
:ds .source h2 > code { font-size: .8em; }
:ds .sourcehead .meta { font-size: 17px; color: var(--ink); }
:ds dl.kv { grid-template-columns: 8rem minmax(0, 1fr); font-size: 16px; }
:ds dl.kv dt { color: var(--ink); font-weight: 700; }
:ds .chip2, :ds .chip2 code { font-size: 15px; }
:ds .chip2.changed code { padding: 0 3px; background: var(--hl); color: #000; }
:ds .chip2 .note { color: var(--ink); font-size: 15px; font-weight: 700; }
:ds .sourcefoot { font-size: 17px; }
:ds .diff { border-top: 2px solid var(--ink); font-size: 16px; }
:ds .diff h3, :ds .section h3, :ds dialog h3 { color: var(--ink); font-size: 19px; }
:ds ul.stores .chip2 { border-bottom: 2px solid var(--ink); }
:ds ul.facts { color: var(--ink); font-size: 16px; }

/* Dialog */
:ds dialog { border: 4px solid var(--ink); background: var(--bg); box-shadow: none; }
:ds dialog[open] { animation: none; }
:ds dialog::backdrop { background: rgb(0 0 0 / .55); animation: none; }
:ds dialog h2 { font: 700 30px/1.1 var(--times); }
:ds dialog .actions { border-top: 4px solid var(--ink); }

/* Token form */
:ds .login { max-width: 560px; margin-top: 10vh; }
:ds .login h1 { font: 700 60px/1 var(--times); letter-spacing: -.02em; }
:ds .login input { height: 42px; font-family: ${MONO}; }
:ds .login .btn { height: 42px; font-size: 18px; }

@media (hover: hover) and (pointer: fine) {
  :ds .btn:hover:not(:disabled) { border-color: var(--ink); background: var(--ink); color: var(--bg); }
  :ds .btn.primary:hover:not(:disabled) { border-color: var(--ink); background: var(--hl); color: #000; }
  :ds :is(.linkbtn, .allbtn, summary, .tabs button, .scopebtn, th.item button, button.cell):hover:not(:disabled) { background: none; color: var(--ink); text-decoration-thickness: 2px; }
  :ds button.cell[aria-disabled="true"]:hover { text-decoration: none; }
  :ds .iconbtn:hover { background: var(--ink); color: var(--bg); }
  :ds table.reach tr:not(.group):hover > :is(td, th.item) { background: var(--sunken); }
  :ds .slot:hover { background: var(--hl); }
}
@media (max-width: 1000px) {
  :ds .kpivalue { font-size: 46px; }
}
@media (max-width: 760px) {
  :ds header { padding-top: 12px; padding-bottom: 0; border-bottom-width: 3px; }
  :ds .logo { font-size: 24px; }
  :ds .tabs { gap: 0; border-top: 2px solid var(--ink); }
  :ds .tabs button { font-size: 17px; }
  :ds .stack > * { padding-block: 22px; }
  :ds .stack > * + * { border-top-width: 3px; }
  :ds :is(.section, .source) h2 { font-size: 26px; }
  :ds .kpi { padding: 0 8px; }
  :ds .kpi + .kpi { border-left-width: 2px; }
  :ds .kpilabel { font-size: 14px; }
  :ds .kpivalue { font-size: 22px; }
  :ds .kpisub { font-size: 14px; line-height: 18px; }
  :ds table.reach :is(th.agent, td.cellcol) { width: 40px; padding: 4px 2px; text-align: center; }
  :ds table.reach th.agent { font-size: 13px; }
  :ds .cell:not(.static) { width: 100%; flex-direction: column; justify-content: center; gap: 0; font-size: 13px; line-height: 1.1; }
  :ds .allbtn { font-size: 13px; }
  :ds table.activity tr:first-child { display: none; }
  :ds table.activity td { padding: 0; border: 0; }
  :ds table.activity tr { border-bottom: 2px solid var(--ink); padding: 10px 8px; }
  :ds dl.kv { grid-template-columns: minmax(0, 1fr); }
  :ds .login { margin: 8vh auto; }
  :ds .login h1 { font-size: 44px; }
}
`;

const CSS: Record<(typeof SYSTEMS)[number]["id"], string> = { terminal, ledger, instrument, raw };

// Shared by every system. The device name wraps under the wordmark on a phone instead of running under the status chip,
// and the screen-reader chart tables sit at the chart's corner with no padding, so wide cell styles never add sideways scroll.
const SHARED = `.where, .logo { white-space: nowrap; }
@media (max-width: 760px) { .brand { flex-wrap: wrap; row-gap: 2px; } }
html[data-ds] table.sr { top: 0; left: 0; border: 0; }
html[data-ds] table.sr :is(th, td) { padding: 0; border: 0; }`;

export const SYSTEMS_CSS = [SHARED, ...SYSTEMS.map((s) => scope(s.id, CSS[s.id]))].join("\n");

// The picker is harness chrome, the same in every system; its markup and styles follow the prototype skill's PICKER.md verbatim.
export const PICKER_CSS = `
.proto-picker {
  position: fixed;
  bottom: 24px;
  left: 50%;
  transform: translateX(-50%);
  z-index: 2147483647;
  display: flex;
  align-items: center;
  gap: 2px;
  padding: 4px;
  border-radius: 999px;
  background: rgba(10, 10, 10, 0.82);
  -webkit-backdrop-filter: blur(12px) saturate(1.4);
  backdrop-filter: blur(12px) saturate(1.4);
  box-shadow:
    0 0 0 1px rgba(255, 255, 255, 0.08) inset,
    0 8px 24px rgba(0, 0, 0, 0.24),
    0 2px 6px rgba(0, 0, 0, 0.12);
  font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
  font-size: 13px;
  line-height: 1;
  -webkit-font-smoothing: antialiased;
  user-select: none;
  -webkit-user-select: none;
}

.proto-picker-highlight {
  position: absolute;
  top: 4px;
  left: 0;
  height: 28px;
  border-radius: 999px;
  background: rgba(255, 255, 255, 0.12);
}

/* The slide is enabled only after first paint (data-ready), so load doesn't animate. */
.proto-picker[data-ready] .proto-picker-highlight {
  transition:
    transform 250ms cubic-bezier(0.23, 1, 0.32, 1),
    width 250ms cubic-bezier(0.23, 1, 0.32, 1);
}

@media (prefers-reduced-motion: reduce) {
  .proto-picker[data-ready] .proto-picker-highlight { transition: none; }
}

.proto-picker-item {
  position: relative; /* sits above the highlight */
  display: flex;
  align-items: center;
  height: 28px;
  padding: 0 12px;
  border: 0;
  border-radius: 999px;
  background: transparent;
  color: rgba(255, 255, 255, 0.55);
  font: inherit;
  cursor: pointer;
  transition:
    color 150ms ease-out,
    transform 160ms cubic-bezier(0.23, 1, 0.32, 1);
}

@media (hover: hover) and (pointer: fine) {
  .proto-picker-item:hover {
    color: rgba(255, 255, 255, 0.85);
  }
}

.proto-picker-item:active {
  transform: scale(0.97);
}

.proto-picker-item:focus-visible {
  outline: 2px solid rgba(255, 255, 255, 0.4);
  outline-offset: 2px;
}

.proto-picker-item[data-active] {
  color: #fff;
}

.proto-picker-divider {
  width: 1px;
  height: 16px;
  margin: 0 4px;
  background: rgba(255, 255, 255, 0.12);
}

.proto-picker-replay {
  padding: 0 10px;
  font-size: 14px;
}

.proto-picker[data-position="top"] {
  bottom: auto;
  top: 24px;
}
`;

// No replay button: switching systems has no entrance animation to re-trigger.
export const PICKER_HTML = `<nav class="proto-picker" aria-label="Prototype variants">
  <span class="proto-picker-highlight" aria-hidden="true"></span>
${SYSTEMS.map((s) => `  <button class="proto-picker-item" data-ds="${s.id}">${s.label}</button>`).join("\n")}
</nav>`;
