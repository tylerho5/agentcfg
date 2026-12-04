// The dashboard's HTML shell. client.js fills #app; nothing here loads from outside the server.
export const PAGE = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>agentcfg dashboard</title>
<style>
:root {
  --bg: #f6f7f9; --panel: #ffffff; --ink: #1c2027; --muted: #646b78; --faint: #9aa1ad; --line: #e2e5ea; --hover: #eef1f5;
  --accent: #2f5bd3; --accent-ink: #ffffff; --warn-bg: #fff6e0; --warn-ink: #7a5200; --bad: #b42318;
  --on: #1f7a4d; --on-bg: #e3f4ea; --off: #8a3b3b; --off-bg: #f6e8e8; --repo: #2f5bd3; --repo-bg: #e5ecfb;
  --plugin: #6b3fb4; --plugin-bg: #efe8fa; --na-bg: repeating-linear-gradient(135deg, #f0f1f4 0 4px, #e6e8ec 4px 8px);
  --radius: 8px; --mono: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  color-scheme: light;
}
@media (prefers-color-scheme: dark) {
  :root {
    --bg: #111418; --panel: #191d23; --ink: #e6e8ec; --muted: #9aa1ad; --faint: #646b78; --line: #2a3039; --hover: #222831;
    --accent: #7b9cff; --accent-ink: #0d1117; --warn-bg: #3a2e10; --warn-ink: #f3d48b; --bad: #ff8a80;
    --on: #6fd39b; --on-bg: #16301f; --off: #e39a9a; --off-bg: #3a1f1f; --repo: #8fb0ff; --repo-bg: #1b2747;
    --plugin: #c3a5f5; --plugin-bg: #2b2140; --na-bg: repeating-linear-gradient(135deg, #1d2128 0 4px, #232830 4px 8px);
    color-scheme: dark;
  }
}
* { box-sizing: border-box; }
body { margin: 0; background: var(--bg); color: var(--ink); font: 14px/1.45 system-ui, -apple-system, "Segoe UI", sans-serif; -webkit-font-smoothing: antialiased; }
button, input, select { font: inherit; color: inherit; }
button { cursor: pointer; }
button:disabled { cursor: not-allowed; }
code, pre { font-family: var(--mono); font-size: 12.5px; }
pre { margin: 4px 0; white-space: pre-wrap; word-break: break-word; }
header { position: sticky; top: 0; z-index: 2; display: flex; align-items: center; gap: 16px; flex-wrap: wrap; padding: 10px 20px; background: var(--panel); border-bottom: 1px solid var(--line); }
header h1 { margin: 0; font-size: 15px; font-weight: 650; }
header .where { color: var(--muted); font-size: 13px; }
nav { display: flex; gap: 2px; }
nav button { border: 0; background: none; padding: 6px 12px; border-radius: 6px; color: var(--muted); }
nav button[aria-current="page"] { background: var(--hover); color: var(--ink); font-weight: 600; }
.spacer { flex: 1; }
.btn { border: 1px solid var(--line); background: var(--panel); border-radius: 6px; padding: 6px 12px; }
.btn:hover:not(:disabled) { background: var(--hover); }
.btn.primary { background: var(--accent); border-color: var(--accent); color: var(--accent-ink); font-weight: 600; }
.btn.primary:hover:not(:disabled) { filter: brightness(1.08); background: var(--accent); }
.badge { display: inline-block; padding: 1px 7px; border-radius: 999px; font-size: 11.5px; font-weight: 600; background: var(--hover); color: var(--muted); }
.badge.hub { background: var(--repo-bg); color: var(--repo); }
main { padding: 16px 20px 40px; max-width: 1400px; margin: 0 auto; }
.panel { background: var(--panel); border: 1px solid var(--line); border-radius: var(--radius); }
.layout { display: grid; grid-template-columns: 240px minmax(0, 1fr); gap: 16px; align-items: start; }
@media (max-width: 760px) { .layout { grid-template-columns: 1fr; } main { padding: 12px 16px 32px; } header { padding: 10px 16px; } }
.projects { padding: 8px; }
.projects h2, .section h2 { margin: 4px 6px 8px; font-size: 12px; text-transform: uppercase; letter-spacing: .04em; color: var(--muted); font-weight: 600; }
.projects ul { list-style: none; margin: 0; padding: 0; }
.projects li button { display: block; width: 100%; text-align: left; border: 0; background: none; padding: 6px 8px; border-radius: 6px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.projects li button:hover { background: var(--hover); }
.projects li button[aria-current="true"] { background: var(--repo-bg); color: var(--repo); font-weight: 600; }
.projects form { display: flex; gap: 6px; margin: 10px 4px 4px; }
.projects input { flex: 1; min-width: 0; border: 1px solid var(--line); background: var(--bg); border-radius: 6px; padding: 5px 8px; font-size: 13px; }
.gridhead { display: flex; align-items: center; gap: 12px; flex-wrap: wrap; padding: 12px 14px; border-bottom: 1px solid var(--line); }
.gridhead h2 { margin: 0; font-size: 16px; }
.gridhead .id { color: var(--muted); font-size: 12.5px; font-family: var(--mono); }
.gridhead input, .gridhead select { border: 1px solid var(--line); background: var(--bg); border-radius: 6px; padding: 5px 8px; }
.scroll { overflow-x: auto; }
table { border-collapse: collapse; width: 100%; }
th, td { padding: 5px 8px; text-align: left; border-bottom: 1px solid var(--line); vertical-align: middle; }
th { font-size: 12px; font-weight: 600; color: var(--muted); white-space: nowrap; }
tr.group td { background: var(--bg); font-size: 11.5px; font-weight: 600; text-transform: uppercase; letter-spacing: .04em; color: var(--muted); padding-top: 8px; }
td.item button { border: 0; background: none; padding: 2px 4px; margin-left: -4px; border-radius: 4px; font-family: var(--mono); font-size: 13px; text-align: left; }
td.item button:hover { background: var(--hover); text-decoration: underline; }
.cell { min-width: 64px; height: 28px; border-radius: 6px; border: 1px solid transparent; font-size: 12.5px; font-weight: 600; display: inline-flex; align-items: center; justify-content: center; gap: 3px; padding: 0 8px; background: var(--hover); color: var(--muted); }
.cell:hover:not(:disabled) { border-color: var(--faint); }
.cell:focus-visible, .btn:focus-visible, nav button:focus-visible { outline: 2px solid var(--accent); outline-offset: 1px; }
.cell.on { background: var(--on-bg); color: var(--on); }
.cell.observed { background: var(--on-bg); color: var(--on); opacity: .6; }
.cell.off { background: var(--off-bg); color: var(--off); }
.cell.repo { background: var(--repo-bg); color: var(--repo); }
.cell.plugin { background: var(--plugin-bg); color: var(--plugin); }
.cell.unset { background: none; border-color: var(--line); color: var(--faint); }
.cell.na { background: var(--na-bg); color: var(--faint); }
.cell:disabled { cursor: help; }
.cell .mark { font-size: 10px; opacity: .8; }
.allbtn { border: 1px solid var(--line); background: none; border-radius: 6px; padding: 3px 8px; font-size: 12px; color: var(--muted); }
.allbtn:hover { background: var(--hover); color: var(--ink); }
.legend { display: flex; gap: 10px; flex-wrap: wrap; padding: 10px 14px; color: var(--muted); font-size: 12px; border-top: 1px solid var(--line); }
.legend .cell { min-width: 0; height: 22px; padding: 0 6px; cursor: default; }
.note { color: var(--muted); font-size: 12.5px; padding: 0 14px 12px; }
.empty { padding: 24px 14px; color: var(--muted); }
.banner { margin-bottom: 14px; padding: 12px 14px; border-radius: var(--radius); border: 1px solid var(--line); background: var(--panel); position: relative; }
.banner.attn { background: var(--warn-bg); color: var(--warn-ink); border-color: transparent; }
.banner .close { position: absolute; top: 8px; right: 8px; border: 0; background: none; color: inherit; font-size: 16px; opacity: .7; }
.result h3 { font-size: 12px; text-transform: uppercase; letter-spacing: .04em; color: var(--muted); margin: 12px 0 4px; }
.result h3:first-child { margin-top: 0; }
.result ul { margin: 0; padding-left: 18px; }
.result .needs li { color: var(--warn-ink); background: var(--warn-bg); list-style: none; margin: 4px 0 4px -18px; padding: 6px 10px; border-radius: 6px; }
.status { font-weight: 650; }
.status.applied, .status.no_change { color: var(--on); }
.status.planned { color: var(--repo); }
.status.refused, .status.conflict, .error { color: var(--bad); }
.section { padding: 14px; margin-bottom: 14px; }
.devices { display: grid; grid-template-columns: repeat(auto-fill, minmax(320px, 1fr)); gap: 14px; }
.devices .panel { padding: 14px; }
.devices h3 { margin: 0 0 2px; font-size: 15px; display: flex; gap: 8px; align-items: center; }
.muted { color: var(--muted); }
dialog { border: 1px solid var(--line); border-radius: 12px; background: var(--panel); color: var(--ink); padding: 0; width: min(760px, calc(100vw - 32px)); max-height: calc(100vh - 64px); }
dialog::backdrop { background: rgba(10, 12, 16, .45); }
dialog .body { padding: 18px 20px; overflow: auto; max-height: calc(100vh - 160px); }
dialog .body h2 { margin: 0 0 4px; font-size: 16px; }
dialog .actions { display: flex; gap: 8px; justify-content: flex-end; padding: 12px 20px; border-top: 1px solid var(--line); }
.login { max-width: 440px; margin: 12vh auto; padding: 24px; }
.login input { width: 100%; margin: 10px 0; border: 1px solid var(--line); background: var(--bg); border-radius: 6px; padding: 8px 10px; font-family: var(--mono); }
.busy { opacity: .6; }
.badge.warn { background: var(--warn-bg); color: var(--warn-ink); }
.badge.ok, .badge.added, .badge.reach-on { background: var(--on-bg); color: var(--on); }
.badge.deleted, .badge.reach-off { background: var(--off-bg); color: var(--off); }
.badge.modified, .badge.reach-some { background: var(--repo-bg); color: var(--repo); }
.badge code { font-size: 11px; }
.note.intro { padding: 0 2px 10px; margin: 0; }
.source { margin-bottom: 14px; }
.sourcehead { display: flex; align-items: flex-start; gap: 12px; flex-wrap: wrap; padding: 12px 14px; border-bottom: 1px solid var(--line); }
.sourcehead h2 { margin: 0 0 6px; font-size: 15px; }
.badges { display: flex; gap: 6px; flex-wrap: wrap; }
.sourceactions { display: flex; gap: 6px; flex-wrap: wrap; }
dl.kv { display: grid; grid-template-columns: max-content minmax(0, 1fr); gap: 6px 16px; margin: 0; padding: 12px 14px; }
dl.kv dt { color: var(--muted); font-size: 12.5px; }
dl.kv dd { margin: 0; overflow-wrap: anywhere; }
.diff { padding: 0 14px 14px; border-top: 1px solid var(--line); padding-top: 12px; }
.diff ul.commits { list-style: none; padding: 0; }
.diff ul.commits li { padding: 2px 0; }
details.patch { margin: 6px 0; }
details.patch summary { text-transform: none; letter-spacing: 0; font-size: 13px; color: var(--ink); font-weight: 400; }
details.patch pre { max-height: 360px; overflow: auto; background: var(--bg); border: 1px solid var(--line); border-radius: 6px; padding: 8px 10px; white-space: pre; }
details { margin: 12px 0 4px; }
details summary { cursor: pointer; font-size: 12px; text-transform: uppercase; letter-spacing: .04em; color: var(--muted); font-weight: 600; }
</style>
</head>
<body>
<div id="app"></div>
<script type="module" src="/client.js"></script>
</body>
</html>
`;
