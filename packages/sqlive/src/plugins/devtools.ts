import { planLines, planWarnings } from '../explain';
import type { Plugin, QueryEvent } from '../plugin';
import type { SqlDriver, Stats } from '../types';

/** A query whose plan has steps that grow with the table. */
export type QueryReport = QueryEvent & { plan: string[]; warnings: string[] };

export type DevtoolsOptions = {
  /** Called once per distinct statement whose plan has warnings. Default: `console.warn`. */
  onWarning?: (report: QueryReport) => void;
  /** Distinct statements remembered, so each is explained once. Default 500. */
  maxStatements?: number;
  /**
   * Answer the devtools page with this database's counters (`db.stats`) when it asks, so it can
   * show live queries, writes and reads. Only on the web, with the multi-tab driver. Default true.
   */
  shareStats?: boolean;
};

/** What a tab of the app answers on {@link statsChannelName} when the devtools page asks. */
export type StatsMessage =
  | { type: 'ask' }
  | { type: 'stats'; tab: string; openedAt: number; at: number; stats: Stats }
  | { type: 'bye'; tab: string };

/** The channel the devtools page asks for counters on, from the driver's `channel`. */
export const statsChannelName = (driverChannel: string) => `${driverChannel}:stats`;

/**
 * Answers every `ask` with a copy of the counters. Nothing is sent until a devtools page asks, so
 * an app with no page open pays one idle channel.
 */
const shareStats = (driver: SqlDriver, stats: Readonly<Stats>) => {
  const channelName = (driver as { channel?: unknown }).channel;
  if (typeof channelName !== 'string' || typeof BroadcastChannel === 'undefined') return undefined;
  const channel = new BroadcastChannel(statsChannelName(channelName));
  const tab = Math.random().toString(36).slice(2);
  const openedAt = Date.now();
  channel.onmessage = (event: { data: StatsMessage }) => {
    if (event.data?.type !== 'ask') return;
    channel.postMessage({ type: 'stats', tab, openedAt, at: Date.now(), stats: { ...stats } } satisfies StatsMessage);
  };
  return () => {
    channel.postMessage({ type: 'bye', tab } satisfies StatsMessage);
    channel.close();
  };
};

/**
 * Checks the plan of every query the collections compile, while developing.
 *
 * Each distinct statement is explained once (`EXPLAIN QUERY PLAN`, off the query's own path) and
 * reported when SQLite would scan a whole table or sort every match to answer it: the two usual
 * reasons a list that was quick with test data gets slow with real data. The fix is nearly always
 * an index; the warning says which step needs one.
 *
 * Not for production: explaining costs a round trip per new statement.
 */
export const devtools = (options: DevtoolsOptions = {}): Plugin => {
  const max = options.maxStatements ?? 500;
  const onWarning =
    options.onWarning ||
    ((report: QueryReport) =>
      console.warn(
        `[SQLive] ${report.collection} ${report.kind}: ${report.warnings.join('; ')}\n  ${report.statement.sql}`
      ));
  const seen = new Set<string>();
  let driver: SqlDriver | undefined;
  let stopSharing: (() => void) | undefined;

  return {
    name: 'devtools',
    onOpen(context) {
      driver = context.driver;
      if (options.shareStats ?? true) stopSharing = shareStats(context.driver, context.stats);
    },
    onClose() {
      stopSharing?.();
      stopSharing = undefined;
    },
    onQuery(event) {
      const key = `${event.collection}\n${event.statement.sql}`;
      if (!driver || seen.has(key)) return;
      if (seen.size >= max) seen.delete(seen.values().next().value!);
      seen.add(key);
      const { sql, params } = event.statement;
      driver
        .execute([{ sql: `EXPLAIN QUERY PLAN ${sql}`, params }])
        .then(([rows]) => {
          const lines = planLines(rows);
          // A planned page merges its branches' pages at the top; that sort is expected.
          const warnings = planWarnings(lines, !!event.driver);
          if (!warnings.length) return;
          onWarning({
            ...event,
            plan: lines.map(({ depth, detail }) => `${'  '.repeat(depth)}${detail}`),
            warnings,
          });
        })
        .catch(() => undefined);
    },
  };
};
