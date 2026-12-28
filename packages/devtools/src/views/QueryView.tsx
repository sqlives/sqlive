import { useState } from 'react';
import type { Inspector, SqlResult } from '@sqlive/core/plugins';
import { formatMs, jsonOf } from '../format';
import { Grid } from '../Grid';
import { JsonPane } from '../JsonView';

/** What the side pane shows: one cell's JSON, or a whole row. */
type Opened = { index: number; column?: string; value: unknown };

/** A row with the columns that hold JSON text unpacked, so the tree opens into them. */
const unpack = (row: Record<string, unknown>) =>
  Object.fromEntries(Object.entries(row).map(([key, value]) => [key, jsonOf(value) ?? value]));

const FIRST = "SELECT type, name, tbl_name FROM sqlite_master WHERE name NOT LIKE '%\\_sq%' ESCAPE '\\'";

// Kept while another tab is shown.
let kept = FIRST;

/** Puts a statement in the Query tab, for when it is shown next (from the Log tab). */
export const setQueryText = (text: string) => {
  kept = text;
};

/** One SQL statement that reads, and its rows. */
export function QueryView({ inspector }: { inspector: Inspector }) {
  const [text, setText] = useState(kept);
  const [result, setResult] = useState<SqlResult>();
  const [error, setError] = useState<string>();
  const [running, setRunning] = useState(false);
  const [opened, setOpened] = useState<Opened>();

  const run = async () => {
    setRunning(true);
    setError(undefined);
    try {
      setResult(await inspector.sql(text));
      setOpened(undefined);
    } catch (err: any) {
      setResult(undefined);
      setError(String(err?.message || err));
    } finally {
      setRunning(false);
    }
  };

  return (
    <>
      <textarea
        rows={6}
        value={text}
        spellCheck={false}
        onChange={(event) => {
          kept = event.target.value;
          setText(kept);
        }}
        onKeyDown={(event) => {
          if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
            event.preventDefault();
            void run();
          }
        }}
      />
      <div className="sqd-bar">
        <button className="sqd-primary" disabled={running} onClick={() => void run()}>
          Run
        </button>
        <span className="sqd-note">
          ⌘/Ctrl + Enter. Read-only: one statement, and nothing that would write. Documents are JSON in _data.
        </span>
      </div>
      {error && <p className="sqd-error">{error}</p>}
      {result && (
        <div className="sqd-detail sqd-grow">
          <p className="sqd-note">
            {`${result.rows.length.toLocaleString()} row${result.rows.length === 1 ? '' : 's'}`}
            {result.truncated && ' (cut at 1000)'}
            {` · ${formatMs(result.ms)}`}
          </p>
          {result.columns.length > 0 && (
            <div className={`sqd-split${opened ? ' sqd-open' : ''}`}>
              <Grid
                columns={result.columns}
                rows={result.rows}
                selected={opened ? String(opened.index) : undefined}
                openCell={opened?.column !== undefined ? `${opened.index}:${opened.column}` : undefined}
                onSelect={(row, index) => setOpened({ index, value: unpack(row) })}
                onJson={(column, json, _row, index) => setOpened({ index, column, value: json })}
              />
              {opened && (
                <JsonPane
                  key={`${opened.index}:${opened.column ?? ''}`}
                  title={`row ${opened.index + 1}${opened.column !== undefined ? ` · ${opened.column}` : ''}`}
                  value={opened.value}
                  onClose={() => setOpened(undefined)}
                />
              )}
            </div>
          )}
        </div>
      )}
    </>
  );
}
