/**
 * The panel's styles, put in its shadow root (`mount`): the page's do not reach the panel, and these
 * do not reach the page. The class names start with `sqd-` all the same, for a page that reads them.
 */
// The dark palette: used by `data-theme='dark'`, and by `data-theme='system'` while the OS prefers dark
const dark = `
    --bg: #11131a; --panel: #181b24; --line: #2a2e3a; --text: #e6e8ee; --muted: #8b92a5;
    --accent: #8b8cf8; --accent-soft: #23253a; --warn: #f2b45a; --error: #f28b82;
    --num: #5fd3c8; --str: #e6e8ee; --bool: #c4a5ff; --null: #6b7280;
`;

export const css = /* css */ `
:host { position: fixed; inset: 0; }
.sqd {
  --bg: #ffffff; --panel: #f6f7f9; --line: #e3e6ea; --text: #1d2125; --muted: #6b7280;
  --accent: #4f46e5; --accent-soft: #eef0ff; --warn: #b45309; --error: #c62828;
  --num: #0b7a75; --str: #1d2125; --bool: #7c3aed; --null: #9ca3af;
  --mono: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  position: absolute; inset: 0; display: grid; grid-template-columns: 300px 1fr; grid-template-rows: auto 1fr;
  font: 13px/1.45 system-ui, -apple-system, 'Segoe UI', sans-serif; color: var(--text); background: var(--bg);
}
@media (prefers-color-scheme: dark) {
  .sqd[data-theme='system'] { ${dark} }
}
.sqd[data-theme='dark'] { ${dark} }
.sqd * { box-sizing: border-box; }
.sqd button, .sqd input, .sqd textarea, .sqd select { font: inherit; color: inherit; }
.sqd button {
  border: 1px solid var(--line); background: var(--panel); border-radius: 6px; padding: 4px 10px; cursor: pointer;
}
.sqd button:hover:not(:disabled) { border-color: var(--accent); }
.sqd button:disabled { opacity: 0.5; cursor: default; }
.sqd button.sqd-primary { background: var(--accent); border-color: var(--accent); color: #fff; }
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
.sqd-status.sqd-bad { color: var(--error); }
.sqd-side { border-right: 1px solid var(--line); overflow: auto; padding: 8px; background: var(--panel); }
.sqd-side h3 {
  margin: 10px 6px 4px; font-size: 11px; letter-spacing: 0.06em; text-transform: uppercase; color: var(--muted);
}
.sqd-item {
  display: flex; justify-content: space-between; gap: 8px; width: 100%; text-align: left; border: 0;
  background: none; padding: 6px 8px; border-radius: 6px;
}
.sqd .sqd-item { border: 1px solid transparent; }
.sqd .sqd-item.sqd-on { background: var(--accent-soft); border-color: var(--accent); }
.sqd-item small { color: var(--muted); font-family: var(--mono); }
.sqd-pad { margin: 4px 8px; }
.sqd-stats { margin: 0 0 6px; padding: 0 8px; }
.sqd-stats div { display: flex; justify-content: space-between; gap: 8px; padding: 2px 0; font-size: 12px; }
.sqd-stats dt { color: var(--muted); }
.sqd-stats dd { margin: 0; font-family: var(--mono); font-variant-numeric: tabular-nums; }
.sqd-main { display: flex; flex-direction: column; min-width: 0; min-height: 0; }
.sqd-tabs { display: flex; gap: 4px; padding: 8px 12px 0; border-bottom: 1px solid var(--line); }
.sqd .sqd-tabs button { border: 0; border-radius: 6px 6px 0 0; background: none; padding: 6px 12px; }
.sqd .sqd-tabs button.sqd-on { background: var(--accent-soft); color: var(--accent); font-weight: 600; }
.sqd-view { flex: 1; overflow: auto; padding: 12px; display: flex; flex-direction: column; gap: 10px; min-height: 0; }
.sqd-view > :not(.sqd-split):not(.sqd-grow) { flex-shrink: 0; }
.sqd-bar { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }
.sqd-bar label { display: flex; gap: 6px; align-items: center; color: var(--muted); }
.sqd-bar .sqd-grow { flex: 1; min-width: 200px; }
.sqd-bar input.sqd-grow { font-family: var(--mono); font-size: 12px; }
.sqd-note { color: var(--muted); font-size: 12px; }
.sqd-error { color: var(--error); font-family: var(--mono); font-size: 12px; white-space: pre-wrap; }
.sqd-warn { color: var(--warn); font-size: 12px; }
.sqd-split {
  display: grid; grid-template-columns: minmax(0, 1fr); grid-template-rows: minmax(0, 1fr); gap: 10px; min-height: 0;
  flex: 1;
}
.sqd-split.sqd-open { grid-template-columns: minmax(0, 1fr) minmax(280px, 38%); }
.sqd-grid { overflow: auto; border: 1px solid var(--line); border-radius: 8px; min-height: 120px; }
.sqd table { border-collapse: collapse; width: 100%; font-family: var(--mono); font-size: 12px; }
.sqd th {
  position: sticky; top: 0; background: var(--panel); text-align: left; font-weight: 600; color: var(--muted);
  font-size: 11px; letter-spacing: 0.03em; padding: 6px 10px; border-bottom: 1px solid var(--line); white-space: nowrap;
}
.sqd table.sqd-fixed { table-layout: fixed; }
.sqd table.sqd-fixed th, .sqd table.sqd-fixed td { overflow: hidden; text-overflow: ellipsis; }
.sqd tr.sqd-spacer td { padding: 0; border: 0; }
.sqd-resize {
  position: absolute; top: 0; right: 0; width: 6px; height: 100%; cursor: col-resize; user-select: none; touch-action: none;
}
.sqd-resize:hover, .sqd-resize.sqd-on { background: var(--accent); }
.sqd td { padding: 5px 10px; border-bottom: 1px solid var(--line); white-space: nowrap; vertical-align: top; }
.sqd tbody tr:hover td { background: var(--accent-soft); }
.sqd tr.sqd-on td { background: var(--accent-soft); }
.sqd tbody.sqd-click tr { cursor: pointer; }
.sqd td.sqd-number { color: var(--num); text-align: right; }
.sqd td.sqd-boolean { color: var(--bool); }
.sqd td.sqd-null, .sqd td.sqd-empty { color: var(--null); }
.sqd td.sqd-object { color: var(--muted); }
.sqd pre {
  margin: 0; font-family: var(--mono); font-size: 12px; white-space: pre-wrap; word-break: break-word;
  background: var(--panel); border: 1px solid var(--line); border-radius: 8px; padding: 10px; overflow: auto;
}
.sqd-detail { display: flex; flex-direction: column; gap: 6px; min-height: 0; }
.sqd-log-list { display: flex; flex-direction: column; min-width: 0; min-height: 0; }
.sqd-log-list > .sqd-grid { flex: 1; }
.sqd-log-detail { overflow: auto; min-height: 0; display: flex; flex-direction: column; gap: 8px; }
.sqd .sqd-log-detail pre { flex: none; overflow: visible; }
.sqd-log-detail h4 { margin: 0; font-size: 11px; letter-spacing: 0.06em; text-transform: uppercase; color: var(--muted); }
.sqd-log-statement { display: flex; flex-direction: column; gap: 4px; }
.sqd .sqd-log-params { color: var(--muted); }
.sqd-side h3 button.sqd-link {
  border: 0; background: none; padding: 0; font: inherit; letter-spacing: inherit; text-transform: inherit;
  color: inherit; cursor: pointer;
}
.sqd-side h3 button.sqd-link:hover { color: var(--accent); }
.sqd-detail.sqd-grow { flex: 1; }
.sqd-detail.sqd-grow .sqd-grid { flex: 1; }
.sqd-detail pre { flex: 1; }
.sqd-detail-title { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; min-width: 0; }
.sqd-detail > .sqd-bar { gap: 4px; }
.sqd-detail > .sqd-bar button { padding: 2px 8px; font-size: 12px; white-space: nowrap; }
.sqd-detail .sqd-code { flex: 1; min-height: 200px; overflow: hidden; }
.sqd-detail .sqd-code[hidden] { display: none; }
.sqd-detail textarea.sqd-edit { flex: 1; min-height: 200px; resize: none; white-space: pre; tab-size: 2; }
.sqd button.sqd-danger { color: var(--error); }
.sqd button.sqd-danger.sqd-primary { background: var(--error); border-color: var(--error); color: #fff; }
.sqd-json {
  flex: 1; overflow: auto; font-family: var(--mono); font-size: 12px; line-height: 1.55; background: var(--panel);
  border: 1px solid var(--line); border-radius: 8px; padding: 8px 10px;
}
.sqd-json .sqd-j-row { white-space: pre-wrap; word-break: break-word; padding-left: 14px; }
.sqd-json .sqd-j-branch { padding-left: 0; cursor: pointer; border-radius: 4px; }
.sqd-json .sqd-j-branch:hover { background: var(--accent-soft); }
.sqd-json .sqd-j-toggle { display: inline-block; width: 14px; color: var(--muted); }
.sqd-json .sqd-j-children { margin-left: 6px; padding-left: 8px; border-left: 1px solid var(--line); }
.sqd-json .sqd-j-key { color: var(--accent); }
.sqd-json .sqd-j-punct, .sqd-json .sqd-j-more { color: var(--muted); }
.sqd-json .sqd-j-number { color: var(--num); }
.sqd-json .sqd-j-string { color: var(--str); }
.sqd-json .sqd-j-boolean { color: var(--bool); }
.sqd-json .sqd-j-null { color: var(--null); }
.sqd td.sqd-json { cursor: pointer; color: var(--accent); }
.sqd td.sqd-json:hover { text-decoration: underline dotted; }
.sqd td.sqd-json.sqd-open { background: var(--accent); color: #fff; }
.sqd h4 { margin: 6px 0 2px; font-size: 12px; }
.sqd mark { background: #fde68a; color: #111; border-radius: 2px; }
.sqd .sqd-share { color: var(--muted); }
.sqd tr.sqd-part td:first-child { padding-left: 26px; color: var(--muted); }
.sqd tr.sqd-head td { font-weight: 600; }
`;

/** The button and the docked panel of `mountFloating`, in a shadow root of their own over the app's page. */
export const floatingCss = /* css */ `
.sqd-fab, .sqd-float {
  --fbg: #ffffff; --fbar: #f6f7f9; --fline: #e3e6ea; --ftext: #1d2125; --faccent: #4f46e5;
  z-index: 2147483000; font: 12px/1.4 system-ui, -apple-system, 'Segoe UI', sans-serif;
}
@media (prefers-color-scheme: dark) {
  .sqd-fab, .sqd-float { --fbg: #11131a; --fbar: #181b24; --fline: #2a2e3a; --ftext: #e6e8ee; --faccent: #8b8cf8; }
}
.sqd-fab {
  position: fixed; padding: 6px 12px; border: 0; border-radius: 999px; background: var(--faccent); color: #fff;
  font-weight: 600; letter-spacing: 0.02em; box-shadow: 0 2px 10px rgba(0, 0, 0, 0.25); cursor: pointer;
}
.sqd-fab:hover { filter: brightness(1.1); }
.sqd-fab[hidden], .sqd-float[hidden] { display: none; }
.sqd-float {
  position: fixed; left: 0; right: 0; display: flex; flex-direction: column; background: var(--fbg);
  color: var(--ftext); box-shadow: 0 0 18px rgba(0, 0, 0, 0.3);
}
.sqd-float *, .sqd-fab { box-sizing: border-box; }
.sqd-float-bar {
  display: flex; gap: 8px; align-items: center; padding: 4px 8px; background: var(--fbar);
  border-bottom: 1px solid var(--fline);
}
.sqd-float-bar button {
  font: inherit; color: inherit; background: var(--fbg); border: 1px solid var(--fline); border-radius: 6px;
  padding: 2px 8px;
}
.sqd-float-bar button { cursor: pointer; font-size: 14px; line-height: 1; padding: 3px 8px; }
.sqd-float-bar button:hover { border-color: var(--faccent); }
.sqd-float-grow { flex: 1; }
.sqd-float-body { position: relative; flex: 1; min-height: 0; }
.sqd-float-body > .sqd-host { position: absolute; inset: 0; }
.sqd-float-resize { position: absolute; left: 0; right: 0; height: 6px; cursor: row-resize; z-index: 1; touch-action: none; }
.sqd-float[data-edge='bottom'] .sqd-float-resize { top: -3px; }
.sqd-float[data-edge='top'] .sqd-float-resize { bottom: -3px; }
.sqd-float-resize:hover { background: var(--faccent); }
`;
