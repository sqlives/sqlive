import { useEffect, useState } from 'react';
import type { StatementSource, Stats } from 'sqlive';
import type { StatsMessage } from 'sqlive/plugins';

type Report = Extract<StatsMessage, { type: 'stats' }>;
/** The last two answers of one tab of the app: rates come from the difference. */
type Tab = { previous?: Report; last: Report; heardAt: number };

const ASK_EVERY_MS = 1000;
/** A tab that has not answered for this long is taken as closed. */
const GONE_AFTER_MS = 3500;

/** Asks the app's tabs for their counters every second and keeps their last two answers. */
function useAppTabs(channelName: string): Tab[] {
  const [tabs, setTabs] = useState<Tab[]>([]);
  useEffect(() => {
    const known = new Map<string, Tab>();
    const channel = new BroadcastChannel(channelName);
    channel.onmessage = (event: MessageEvent<StatsMessage>) => {
      const message = event.data;
      if (message?.type === 'stats') {
        const tab = known.get(message.tab);
        // A tab whose database reset its counters starts over.
        const previous = tab && tab.last.openedAt === message.openedAt ? tab.last : undefined;
        known.set(message.tab, { previous, last: message, heardAt: Date.now() });
      } else if (message?.type === 'bye') {
        known.delete(message.tab);
      }
    };
    const ask = () => {
      const now = Date.now();
      for (const [id, tab] of known) if (now - tab.heardAt > GONE_AFTER_MS) known.delete(id);
      setTabs([...known.values()]);
      channel.postMessage({ type: 'ask' } satisfies StatsMessage);
    };
    ask();
    const timer = setInterval(ask, ASK_EVERY_MS);
    return () => {
      clearInterval(timer);
      channel.close();
    };
  }, [channelName]);
  return tabs;
}

const sum = (tabs: Tab[], pick: (tab: Tab) => number) => tabs.reduce((n, tab) => n + pick(tab), 0);
const num = (n: number, digits = 0) =>
  Number.isFinite(n) ? n.toLocaleString(undefined, { maximumFractionDigits: digits }) : '–';

/** Per second over the last interval, summed over the tabs. */
const rate = (tabs: Tab[], key: keyof Stats) =>
  sum(tabs, ({ previous, last }) =>
    previous && last.at > previous.at ? ((last.stats[key] - previous.stats[key]) * 1000) / (last.at - previous.at) : 0
  );
/** Per second since each tab opened its database, summed over the tabs. */
const sinceOpen = (tabs: Tab[], key: keyof Stats) =>
  sum(tabs, ({ last }) => (last.at > last.openedAt ? (last.stats[key] * 1000) / (last.at - last.openedAt) : 0));
const delta = (tabs: Tab[], key: keyof Stats) =>
  sum(tabs, ({ previous, last }) => (previous ? last.stats[key] - previous.stats[key] : 0));
const total = (tabs: Tab[], key: keyof Stats) => sum(tabs, ({ last }) => last.stats[key]);
const ratio = (a: number, b: number, digits = 2) => (b ? num(a / b, digits) : '–');

type Row = [label: string, value: string, title?: string];

function Group({ title, rows, onTitle }: { title: string; rows: Row[]; onTitle?: () => void }) {
  return (
    <>
      <h3>
        {onTitle ? (
          <button className="sqd-link" title="Show these calls in the Log tab" onClick={onTitle}>
            {`${title} ›`}
          </button>
        ) : (
          title
        )}
      </h3>
      <dl className="sqd-stats">
        {rows.map(([label, value, hint]) => (
          <div key={label} title={hint}>
            <dt>{label}</dt>
            <dd>{value}</dd>
          </div>
        ))}
      </dl>
    </>
  );
}

/**
 * The app's own counters (`db.stats`), from every tab that has it open with the `devtools()`
 * plugin. Rates are over the last second; "since open" from when each tab opened the database.
 */
export function AppStats({
  channel,
  onOpenLog,
}: {
  channel: string;
  /** Opens the Log tab on the calls of one source. */
  onOpenLog?: (source: StatementSource) => void;
}) {
  const tabs = useAppTabs(channel);
  if (!tabs.length) {
    return (
      <>
        <h3>App</h3>
        <p className="sqd-note sqd-pad">
          No tab of the app answers. Add <code>devtools()</code> from <code>sqlive/plugins</code> to its plugins to see
          live queries, writes and reads here.
        </p>
      </>
    );
  }
  const fastPath = total(tabs, 'fastPath');
  const requery = total(tabs, 'requery');
  const mismatches = total(tabs, 'verifyMismatches');
  const live: Row[] = [
    ['live queries', num(total(tabs, 'liveQueries'))],
    ['fast path/s', num(rate(tabs, 'fastPath'), 1), 'Changes answered without asking the database'],
    ['requery/s', num(rate(tabs, 'requery'), 1), 'Changes that needed the query run again'],
    [
      'avg requery ms',
      ratio(delta(tabs, 'requeryTotalMs'), delta(tabs, 'requery')),
      'Over the last second; – when nothing ran again',
    ],
    ['emissions/s', num(rate(tabs, 'emissions'), 1), 'New results handed to subscribers'],
    [
      'fast path share',
      fastPath + requery ? `${num((fastPath * 100) / (fastPath + requery), 1)} %` : '–',
      'Since open: fast path / (fast path + requery)',
    ],
    ['avg requery ms, all', ratio(total(tabs, 'requeryTotalMs'), requery), 'Since open'],
    ...(mismatches ? [['verify mismatches', num(mismatches), 'verify mode: fast path disagreed'] as Row] : []),
  ];
  const writes: Row[] = [
    ['total', num(total(tabs, 'writeOps')), 'Write calls committed since open'],
    ['avg/s since open', num(sinceOpen(tabs, 'writeOps'), 2)],
    ['now/s', num(rate(tabs, 'writeOps'), 1), 'Over the last second'],
    [
      'avg ms',
      ratio(total(tabs, 'txnTotalMs'), total(tabs, 'transactions')),
      'Per commit, round trip included. Writes made together share one commit',
    ],
    ['commits', num(total(tabs, 'transactions'))],
  ];
  const reads: Row[] = [
    ['total', num(total(tabs, 'reads')), 'Statements read since open, live queries’ runs included'],
    ['avg/s since open', num(sinceOpen(tabs, 'reads'), 2)],
    ['now/s', num(rate(tabs, 'reads'), 1), 'Over the last second'],
    ['avg ms', ratio(total(tabs, 'readTotalMs'), total(tabs, 'reads')), 'Round trip included'],
  ];
  return (
    <>
      {tabs.length > 1 && <p className="sqd-note sqd-pad">{`${tabs.length} tabs of the app, summed`}</p>}
      <Group title="Live queries" rows={live} onTitle={onOpenLog && (() => onOpenLog('live'))} />
      <Group title="Writes" rows={writes} onTitle={onOpenLog && (() => onOpenLog('write'))} />
      <Group title="Reads" rows={reads} onTitle={onOpenLog && (() => onOpenLog('read'))} />
    </>
  );
}
