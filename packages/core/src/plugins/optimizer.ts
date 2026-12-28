import type { Plugin } from '../plugin';
import type { DriverCandidate } from '../query';
import type { SqlDriver } from '../types';

export type AutoAnalyzeOptions = {
  /** After the database opens, waits this long before the first look. Default 30 000 ms. */
  delayMs?: number;
  /** From the end of one look to the next. 0 looks only once. Default 300 000 ms (5 minutes). */
  intervalMs?: number;
};

export type OptimizerOptions = {
  /**
   * Looks for tables with no statistics, or whose size changed a lot since they were taken, and
   * analyzes those, in the background. `false` leaves it to the app: `refreshStale()` or `refresh()`.
   * Default true.
   */
  autoAnalyze?: boolean | AutoAnalyzeOptions;
  /**
   * Rows ANALYZE looks at per index (`PRAGMA analysis_limit`). Statistics only need to be roughly
   * right to pick a driver, and a low limit keeps ANALYZE quick on a large table. 0 reads every row.
   */
  analysisLimit?: number;
  /** Run `PRAGMA optimize` while closing, which refreshes statistics that grew stale. Default true. */
  optimizeOnClose?: boolean;
};

export type OptimizerPlugin = Plugin & {
  /** Runs ANALYZE on every table now and reloads the statistics. */
  refresh(): Promise<void>;
  /**
   * Analyzes only the tables that need it now, e.g. after a large import, and reloads the
   * statistics. One statement per table, so reads and writes go in between.
   */
  refreshStale(): Promise<void>;
  /** Rows the optimizer expects a candidate to read, or `undefined` without statistics. */
  estimate(candidate: DriverCandidate): number | undefined;
};

/**
 * Picks the most selective condition to drive a sorted, limited read, from SQLite's statistics.
 *
 * Without it, when two conditions could each drive a page (`{ labels: 'bug', status: { $in: [...] } }`
 * with an index for both), the one listed first does. That is the right choice only when it is also
 * the rarer one: the driver's rows are read in order and the other conditions checked on each, so a
 * common driver walks many rows to find a page. With statistics, the driver is the one whose values
 * cover the fewest rows: `values × rows per value`, as `sqlite_stat1` records it.
 *
 * Opening only loads the statistics an earlier run stored: it never waits for `ANALYZE`, which can
 * take a second on a large database. New ones are taken in the background (`autoAnalyze`), table by
 * table (each bounded by `analysisLimit`), and by `PRAGMA optimize` when the database closes.
 */
export const optimizer = (options: OptimizerOptions = {}): OptimizerPlugin => {
  const limit = options.analysisLimit ?? 1000;
  const auto = options.autoAnalyze ?? true;
  const { delayMs = 30_000, intervalMs = 300_000 } = typeof auto === 'object' ? auto : {};
  let driver: SqlDriver | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;
  /** The look at stale tables under way, shared by whoever asks for one meanwhile. */
  let refreshing: Promise<void> | undefined;
  /** Rows per distinct prefix, by index name, and by table name for a WITHOUT ROWID table's key. */
  let stats = new Map<string, number[]>();

  const load = async (db: SqlDriver) => {
    const [[exists]] = await db.execute([
      { sql: "SELECT COUNT(*) AS c FROM sqlite_master WHERE type = 'table' AND name = 'sqlite_stat1'" },
    ]);
    const next = new Map<string, number[]>();
    if (Number(exists.c)) {
      const [rows] = await db.execute([{ sql: 'SELECT tbl, idx, stat FROM sqlite_stat1 WHERE idx IS NOT NULL' }]);
      rows.forEach((row) => {
        const values = String(row.stat).split(' ').map(Number);
        next.set(String(row.idx), values);
        if (String(row.idx).startsWith('sqlite_autoindex_')) next.set(String(row.tbl), values);
      });
    }
    stats = next;
  };

  const limited = (sql: string) => [{ sql: `PRAGMA analysis_limit=${Math.max(0, Math.floor(limit))}` }, { sql }];

  const analyzeStale = async (db: SqlDriver) => {
    // The mask -1 looks at every table and only lists the statements to run. Without it the pragma
    // leaves out grown tables this connection has not queried, and runs the rest in one go. Empty
    // tables are not listed: ANALYZE stores nothing for them.
    const [, stale] = await db.execute(limited('PRAGMA optimize(-1)'));
    for (const row of stale) {
      if (stopped) return;
      await db.execute(limited(String(Object.values(row)[0])));
      // A turn of the event loop, for the reads and writes that came meanwhile.
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    // Also with nothing stale: another tab may have taken new statistics.
    if (!stopped) await load(db);
  };

  const refreshStale = (db: SqlDriver) =>
    (refreshing ??= analyzeStale(db).finally(() => {
      refreshing = undefined;
    }));

  const schedule = (db: SqlDriver, waitMs: number) => {
    timer = setTimeout(async () => {
      try {
        await refreshStale(db);
      } catch (err) {
        if (!stopped) console.warn('[SQLive] could not refresh the statistics', err);
      }
      if (!stopped && intervalMs > 0) schedule(db, intervalMs);
    }, waitMs);
    // Node: a pending look does not keep the process running.
    (timer as { unref?: () => void }).unref?.();
  };

  const estimate = (candidate: DriverCandidate): number | undefined => {
    const stat = stats.get(candidate.source);
    const perValue = stat?.[candidate.pinned];
    return perValue === undefined || Number.isNaN(perValue) ? undefined : perValue * candidate.values;
  };

  return {
    name: 'optimizer',
    async onOpen(context) {
      driver = context.driver;
      stopped = false;
      await load(context.driver);
      if (auto) schedule(context.driver, delayMs);
    },
    chooseDriver(_table, candidates) {
      let best: number | undefined;
      let bestRows = Infinity;
      for (let i = 0; i < candidates.length; i++) {
        const rows = estimate(candidates[i]);
        // One candidate without statistics and the comparison means nothing.
        if (rows === undefined) return undefined;
        if (rows < bestRows) {
          bestRows = rows;
          best = i;
        }
      }
      return best;
    },
    async onStop() {
      stopped = true;
      clearTimeout(timer);
      // Its failure is reported to whoever started it.
      await refreshing?.catch(() => undefined);
    },
    async onClose(db) {
      if (options.optimizeOnClose === false) return;
      await db.execute(limited('PRAGMA optimize'));
    },
    async refresh() {
      if (!driver) throw new Error('the database is not open');
      await driver.execute(limited('ANALYZE'));
      await load(driver);
    },
    async refreshStale() {
      if (!driver) throw new Error('the database is not open');
      await refreshStale(driver);
    },
    estimate,
  };
};
