/** The panel's styles, all under `.sqd` so they stay out of the page's way. */
export const css = /* css */ `
.sqd {
  --bg: #ffffff; --panel: #f6f7f9; --line: #e3e6ea; --text: #1d2125; --muted: #6b7280;
  --accent: #4f46e5; --accent-soft: #eef0ff; --warn: #b45309; --error: #c62828;
  --num: #0b7a75; --str: #1d2125; --bool: #7c3aed; --null: #9ca3af;
  --mono: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  position: fixed; inset: 0; display: grid; grid-template-columns: 300px 1fr; grid-template-rows: auto 1fr;
  font: 13px/1.45 system-ui, -apple-system, 'Segoe UI', sans-serif; color: var(--text); background: var(--bg);
}
@media (prefers-color-scheme: dark) {
  .sqd {
    --bg: #11131a; --panel: #181b24; --line: #2a2e3a; --text: #e6e8ee; --muted: #8b92a5;
    --accent: #8b8cf8; --accent-soft: #23253a; --warn: #f2b45a; --error: #f28b82;
    --num: #5fd3c8; --str: #e6e8ee; --bool: #c4a5ff; --null: #6b7280;
  }
}
.sqd * { box-sizing: border-box; }
.sqd button, .sqd input, .sqd textarea, .sqd select { font: inherit; color: inherit; }
.sqd button {
  border: 1px solid var(--line); background: var(--panel); border-radius: 6px; padding: 4px 10px; cursor: pointer;
}
.sqd button:hover:not(:disabled) { border-color: var(--accent); }
.sqd button:disabled { opacity: 0.5; cursor: default; }
.sqd button.primary { background: var(--accent); border-color: var(--accent); color: #fff; }
.sqd input, .sqd textarea, .sqd select {
  border: 1px solid var(--line); background: var(--bg); border-radius: 6px; padding: 4px 8px;
}
.sqd textarea { font-family: var(--mono); font-size: 12px; resize: vertical; width: 100%; }
.sqd-top {
  grid-column: 1 / -1; display: flex; gap: 12px; align-items: center; padding: 8px 14px;
  border-bottom: 1px solid var(--line); background: var(--panel);
}
.sqd-top strong { font-size: 14px; }
.sqd-status { color: var(--muted); font-size: 12px; }
.sqd-status.bad { color: var(--error); }
.sqd-side { border-right: 1px solid var(--line); overflow: auto; padding: 8px; background: var(--panel); }
.sqd-side h3 {
  margin: 10px 6px 4px; font-size: 11px; letter-spacing: 0.06em; text-transform: uppercase; color: var(--muted);
}
.sqd-item {
  display: flex; justify-content: space-between; gap: 8px; width: 100%; text-align: left; border: 0;
  background: none; padding: 6px 8px; border-radius: 6px;
}
.sqd .sqd-item { border: 1px solid transparent; }
.sqd .sqd-item.on { background: var(--accent-soft); border-color: var(--accent); }
.sqd-item small { color: var(--muted); font-family: var(--mono); }
.sqd-pad { margin: 4px 8px; }
.sqd-stats { margin: 0 0 6px; padding: 0 8px; }
.sqd-stats div { display: flex; justify-content: space-between; gap: 8px; padding: 2px 0; font-size: 12px; }
.sqd-stats dt { color: var(--muted); }
.sqd-stats dd { margin: 0; font-family: var(--mono); font-variant-numeric: tabular-nums; }
.sqd-main { display: flex; flex-direction: column; min-width: 0; min-height: 0; }
.sqd-tabs { display: flex; gap: 4px; padding: 8px 12px 0; border-bottom: 1px solid var(--line); }
.sqd .sqd-tabs button { border: 0; border-radius: 6px 6px 0 0; background: none; padding: 6px 12px; }
.sqd .sqd-tabs button.on { background: var(--accent-soft); color: var(--accent); font-weight: 600; }
.sqd-view { flex: 1; overflow: auto; padding: 12px; display: flex; flex-direction: column; gap: 10px; min-height: 0; }
.sqd-view > :not(.sqd-split):not(.grow) { flex-shrink: 0; }
.sqd-bar { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }
.sqd-bar label { display: flex; gap: 6px; align-items: center; color: var(--muted); }
.sqd-bar .grow { flex: 1; min-width: 200px; }
.sqd-bar input.grow { font-family: var(--mono); font-size: 12px; }
.sqd-note { color: var(--muted); font-size: 12px; }
.sqd-error { color: var(--error); font-family: var(--mono); font-size: 12px; white-space: pre-wrap; }
.sqd-warn { color: var(--warn); font-size: 12px; }
.sqd-split {
  display: grid; grid-template-columns: minmax(0, 1fr); grid-template-rows: minmax(0, 1fr); gap: 10px; min-height: 0;
  flex: 1;
}
.sqd-split.open { grid-template-columns: minmax(0, 1fr) minmax(280px, 38%); }
.sqd-grid { overflow: auto; border: 1px solid var(--line); border-radius: 8px; min-height: 120px; }
.sqd table { border-collapse: collapse; width: 100%; font-family: var(--mono); font-size: 12px; }
.sqd th {
  position: sticky; top: 0; background: var(--panel); text-align: left; font-weight: 600; color: var(--muted);
  font-size: 11px; letter-spacing: 0.03em; padding: 6px 10px; border-bottom: 1px solid var(--line); white-space: nowrap;
}
.sqd table.fixed { table-layout: fixed; }
.sqd table.fixed th, .sqd table.fixed td { overflow: hidden; text-overflow: ellipsis; }
.sqd tr.spacer td { padding: 0; border: 0; }
.sqd-resize {
  position: absolute; top: 0; right: 0; width: 6px; height: 100%; cursor: col-resize; user-select: none; touch-action: none;
}
.sqd-resize:hover, .sqd-resize.on { background: var(--accent); }
.sqd td { padding: 5px 10px; border-bottom: 1px solid var(--line); white-space: nowrap; vertical-align: top; }
.sqd tbody tr:hover td { background: var(--accent-soft); }
.sqd tr.on td { background: var(--accent-soft); }
.sqd tbody.click tr { cursor: pointer; }
.sqd td.number { color: var(--num); text-align: right; }
.sqd td.boolean { color: var(--bool); }
.sqd td.null, .sqd td.empty { color: var(--null); }
.sqd td.object { color: var(--muted); }
.sqd pre {
  margin: 0; font-family: var(--mono); font-size: 12px; white-space: pre-wrap; word-break: break-word;
  background: var(--panel); border: 1px solid var(--line); border-radius: 8px; padding: 10px; overflow: auto;
}
.sqd-detail { display: flex; flex-direction: column; gap: 6px; min-height: 0; }
.sqd-detail.grow { flex: 1; }
.sqd-detail.grow .sqd-grid { flex: 1; }
.sqd-detail pre { flex: 1; }
.sqd-detail-title { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; min-width: 0; }
.sqd-detail > .sqd-bar { flex-wrap: nowrap; gap: 4px; }
.sqd-detail > .sqd-bar button { padding: 2px 8px; font-size: 12px; white-space: nowrap; }
.sqd-json {
  flex: 1; overflow: auto; font-family: var(--mono); font-size: 12px; line-height: 1.55; background: var(--panel);
  border: 1px solid var(--line); border-radius: 8px; padding: 8px 10px;
}
.sqd-json .j-row { white-space: pre-wrap; word-break: break-word; padding-left: 14px; }
.sqd-json .j-branch { padding-left: 0; cursor: pointer; border-radius: 4px; }
.sqd-json .j-branch:hover { background: var(--accent-soft); }
.sqd-json .j-toggle { display: inline-block; width: 14px; color: var(--muted); }
.sqd-json .j-children { margin-left: 6px; padding-left: 8px; border-left: 1px solid var(--line); }
.sqd-json .j-key { color: var(--accent); }
.sqd-json .j-punct, .sqd-json .j-more { color: var(--muted); }
.sqd-json .j-number { color: var(--num); }
.sqd-json .j-string { color: var(--str); }
.sqd-json .j-boolean { color: var(--bool); }
.sqd-json .j-null { color: var(--null); }
.sqd td.json { cursor: pointer; color: var(--accent); }
.sqd td.json:hover { text-decoration: underline dotted; }
.sqd td.json.open { background: var(--accent); color: #fff; }
.sqd h4 { margin: 6px 0 2px; font-size: 12px; }
.sqd mark { background: #fde68a; color: #111; border-radius: 2px; }
.sqd .share { color: var(--muted); }
.sqd tr.part td:first-child { padding-left: 26px; color: var(--muted); }
.sqd tr.head td { font-weight: 600; }
`;
