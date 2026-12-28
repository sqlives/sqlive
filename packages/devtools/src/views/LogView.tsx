import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import type { StatementSource } from '@sqlive/core';
import type { Inspector, LoggedStatement } from '@sqlive/core/plugins';
import { formatMs, inlineParams, tableOf, timeOf } from '../format';
import { Grid } from '../Grid';
import type { LoggedCall, StatementLogStore } from '../statementLog';

const SOURCES: (StatementSource | 'all')[] = [
  'all',
  'read',
  'live',
  'write',
  'queue',
  'open',
  'compact',
  'onDelete',
  'driver',
];
const SOURCE_TITLES: Record<StatementSource | 'all', string> = {
  all: 'Every call',
  read: "A collection's find, count, get or search",
  live: "A live query's run",
  write: 'A write transaction, and the reads that prepare it',
  queue: "A queue's reads",
  open: 'Opening the database',
  compact: 'Compaction',
  onDelete: 'Deferred onDelete work',
  driver: 'db.driver, or a plugin',
};

const LIST_COLUMNS = ['time', 'source', 'table', 'ms', 'rows', 'sql'];
const GROUP_COLUMNS = ['calls', 'total ms', 'avg ms', 'max ms', 'source', 'table', 'sql'];

// The log starts empty, so the widths cannot be guessed from its values.
const WIDTHS: Record<string, number> = {
  time: 116,
  source: 120,
  table: 120,
  ms: 64,
  rows: 64,
  calls: 64,
  'total ms': 84,
  'avg ms': 72,
  'max ms': 72,
  sql: 1200,
};
const oneLine = (sql: string) => sql.replace(/\s+/g, ' ').trim();
const round = (ms: number) => Math.round(ms * 10) / 10;
const sqlOf = (call: LoggedCall) => {
  const first = oneLine(call.statements[0]?.sql || '');
  const more = call.statements.length - 1 + (call.more || 0);
  return more ? `${first}  (+${more})` : first;
};
const rowsOf = (call: LoggedCall) => (call.rows ? call.rows.reduce((n, r) => n + r, 0) : '');
/** What makes two calls the same statement: their SQL, whatever the values. */
const shapeOf = (call: LoggedCall) =>
  call.statements.map((s) => s.sql).join(';\n') + (call.more ? `;+${call.more}` : '');

type Group = { key: string; last: LoggedCall; calls: number; totalMs: number; maxMs: number; sources: Set<string> };

/**
 * Every call the app made to its driver, latest last: what ran, from where, how long it took and
 * how many rows came back. Grouped, the same statement is one line with its count and times,
 * the slowest first: where the time goes.
 */
export function LogView({
  store,
  inspector,
  onOpenQuery,
}: {
  store: StatementLogStore;
  inspector: Inspector;
  onOpenQuery: (sql: string) => void;
}) {
  const { calls, paused, filter, tabs } = useSyncExternalStore(store.subscribe, store.get);
  const [grouped, setGrouped] = useState(false);
  const [opened, setOpened] = useState<LoggedCall>();
  // Scrolled to the bottom: the list keeps the newest calls in view as they come.
  const [follow, setFollow] = useState(true);
  const list = useRef<HTMLDivElement>(null);

  useEffect(() => {
    store.start();
  }, [store]);

  const shown = useMemo(() => {
    const text = filter.text.trim().toLowerCase();
    return calls.filter(
      (call) =>
        (filter.source === 'all' || call.source === filter.source) &&
        call.ms >= filter.minMs &&
        (!filter.errorsOnly || call.error !== undefined) &&
        (!text || call.statements.some((s) => s.sql.toLowerCase().includes(text)))
    );
  }, [calls, filter]);

  const groups = useMemo(() => {
    if (!grouped) return [];
    const byShape = new Map<string, Group>();
    for (const call of shown) {
      const key = shapeOf(call);
      const group = byShape.get(key);
      if (group) {
        group.calls++;
        group.totalMs += call.ms;
        group.maxMs = Math.max(group.maxMs, call.ms);
        group.last = call;
        group.sources.add(call.source);
      } else {
        byShape.set(key, {
          key,
          last: call,
          calls: 1,
          totalMs: call.ms,
          maxMs: call.ms,
          sources: new Set([call.source]),
        });
      }
    }
    return [...byShape.values()].sort((a, b) => b.totalMs - a.totalMs);
  }, [shown, grouped]);

  const rows = useMemo(
    () =>
      grouped
        ? groups.map((g) => ({
            calls: g.calls,
            'total ms': round(g.totalMs),
            'avg ms': round(g.totalMs / g.calls),
            'max ms': round(g.maxMs),
            source: [...g.sources].join(', '),
            table: tableOf(g.last.statements[0]?.sql || ''),
            sql: sqlOf(g.last),
          }))
        : shown.map((call) => ({
            time: timeOf(call.at),
            source: call.transaction ? `${call.source} · txn` : call.source,
            table: tableOf(call.statements[0]?.sql || ''),
            ms: round(call.ms),
            rows: call.error !== undefined ? 'error' : rowsOf(call),
            sql: sqlOf(call),
          })),
    [grouped, groups, shown]
  );
  const keyOf = (index: number) => (grouped ? groups[index]?.key : `${shown[index]?.tab}:${shown[index]?.seq}`);
  const selected = opened ? (grouped ? shapeOf(opened) : `${opened.tab}:${opened.seq}`) : undefined;

  // Grouped, the slowest are at the top.
  useEffect(() => {
    const grid = list.current?.querySelector('.sqd-grid');
    if (grid && grouped) grid.scrollTop = 0;
  }, [grouped]);

  useEffect(() => {
    if (grouped || !follow) return;
    const grid = list.current?.querySelector('.sqd-grid');
    if (grid) grid.scrollTop = grid.scrollHeight;
  }, [rows, grouped, follow]);

  const totalMs = shown.reduce((n, call) => n + call.ms, 0);
  return (
    <>
      <div className="sqd-bar">
        <button
          className={paused ? 'sqd-primary' : undefined}
          title={paused ? 'Ask the app for calls again' : 'Stop asking the app; it keeps its last calls meanwhile'}
          onClick={() => store.setPaused(!paused)}
        >
          {paused ? 'Resume' : 'Pause'}
        </button>
        <button title="Forget the calls shown" onClick={() => store.clear()}>
          Clear
        </button>
        <input
          className="sqd-grow"
          placeholder="Filter by SQL text"
          value={filter.text}
          spellCheck={false}
          onChange={(event) => store.setFilter({ text: event.target.value })}
        />
        <select
          value={filter.source}
          title={SOURCE_TITLES[filter.source]}
          onChange={(event) => store.setFilter({ source: event.target.value as StatementSource | 'all' })}
        >
          {SOURCES.map((source) => (
            <option key={source} value={source} title={SOURCE_TITLES[source]}>
              {source === 'all' ? 'all sources' : source}
            </option>
          ))}
        </select>
        <label title="Only calls that took at least this long">
          ≥
          <input
            type="number"
            min={0}
            step={1}
            style={{ width: 64 }}
            value={filter.minMs || ''}
            placeholder="0"
            onChange={(event) => store.setFilter({ minMs: Math.max(0, Number(event.target.value) || 0) })}
          />
          ms
        </label>
        <label>
          <input
            type="checkbox"
            checked={filter.errorsOnly}
            onChange={(event) => store.setFilter({ errorsOnly: event.target.checked })}
          />
          errors
        </label>
        <label title="One line per statement, with its count and times, the slowest first">
          <input type="checkbox" checked={grouped} onChange={(event) => setGrouped(event.target.checked)} />
          group
        </label>
      </div>
      <p className="sqd-note">
        {`${shown.length.toLocaleString()} of ${calls.length.toLocaleString()} calls · ${formatMs(totalMs)} in all`}
        {tabs > 1 && ` · ${tabs} tabs of the app`}
        {paused && ' · paused'}
        {!calls.length &&
          !paused &&
          ' · Waiting for the app: it needs the devtools() plugin, which keeps its last calls for this tab.'}
      </p>
      <div className={`sqd-split sqd-log${opened ? ' sqd-open' : ''}`}>
        <div
          ref={list}
          className="sqd-log-list"
          onScrollCapture={(event) => {
            const grid = event.target as HTMLElement;
            setFollow(grid.scrollHeight - grid.scrollTop - grid.clientHeight < 40);
          }}
        >
          <Grid
            columns={grouped ? GROUP_COLUMNS : LIST_COLUMNS}
            rows={rows}
            widths={WIDTHS}
            rowKey={(_row, index) => keyOf(index)}
            selected={selected}
            onSelect={(_row, index) => setOpened(grouped ? groups[index].last : shown[index])}
          />
        </div>
        {opened && (
          <CallPane
            key={`${opened.tab}:${opened.seq}`}
            call={opened}
            inspector={inspector}
            onOpenQuery={onOpenQuery}
            onClose={() => setOpened(undefined)}
          />
        )}
      </div>
    </>
  );
}

const isRead = (statement: LoggedStatement) => !statement.batchParams && /^\s*(SELECT|WITH)\b/i.test(statement.sql);

/** One call: its statements with their values, its error, and the plan of a read. */
function CallPane({
  call,
  inspector,
  onOpenQuery,
  onClose,
}: {
  call: LoggedCall;
  inspector: Inspector;
  onOpenQuery: (sql: string) => void;
  onClose: () => void;
}) {
  const [plan, setPlan] = useState<string>();
  const single = call.statements.length === 1 && !call.more ? call.statements[0] : undefined;
  const text = call.statements.map((s) => (s.batchParams ? s.sql : inlineParams(s.sql, s.params))).join(';\n');

  const explain = async () => {
    if (!single) return;
    try {
      const result = await inspector.sql(`EXPLAIN QUERY PLAN ${single.sql}`, single.params || []);
      setPlan(result.rows.map((row) => String(row.detail)).join('\n'));
    } catch (err: any) {
      setPlan(String(err?.message || err));
    }
  };

  return (
    <div className="sqd-detail">
      <div className="sqd-bar">
        <strong className="sqd-detail-title">
          {`${call.source}${call.transaction ? ' · transaction' : ''} · ${formatMs(call.ms)}`}
        </strong>
        <span style={{ flex: 1 }} />
        {single && isRead(single) && (
          <>
            <button title="SQLite's plan for this statement" onClick={() => void explain()}>
              Explain
            </button>
            <button title="Open it in the Query tab, its values written in" onClick={() => onOpenQuery(text)}>
              Query
            </button>
          </>
        )}
        <button onClick={() => void navigator.clipboard?.writeText(text)}>Copy</button>
        <button onClick={onClose}>Close</button>
      </div>
      <div className="sqd-log-detail">
        <p className="sqd-note">
          {`${timeOf(call.at)} · call #${call.seq}`}
          {call.rows && ` · ${call.rows.reduce((n, r) => n + r, 0).toLocaleString()} rows`}
          {call.statements.length + (call.more || 0) > 1 &&
            ` · ${(call.statements.length + (call.more || 0)).toLocaleString()} statements`}
        </p>
        {call.error !== undefined && <p className="sqd-error">{call.error}</p>}
        {plan !== undefined && (
          <>
            <h4>Plan</h4>
            <pre>{plan}</pre>
          </>
        )}
        {call.statements.map((statement, index) => (
          <div key={index} className="sqd-log-statement">
            <pre>{statement.sql}</pre>
            {statement.params && <pre className="sqd-log-params">{JSON.stringify(statement.params)}</pre>}
            {statement.batchParams && (
              <pre className="sqd-log-params">
                {`${statement.runs?.toLocaleString()} runs; the first ${statement.batchParams.length}:\n`}
                {statement.batchParams.map((params) => JSON.stringify(params)).join('\n')}
              </pre>
            )}
            {call.rows?.[index] !== undefined && <span className="sqd-note">{`${call.rows[index]} rows`}</span>}
          </div>
        ))}
        {call.more ? <p className="sqd-note">{`… ${call.more.toLocaleString()} more statements, not kept`}</p> : null}
      </div>
    </div>
  );
}
