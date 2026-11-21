import type { Plugin } from '../plugin';
import type { DriverCandidate } from '../query';
import type { SqlDriver } from '../types';

export type OptimizerOptions = {
  /**
   * Rows ANALYZE looks at per index (`PRAGMA analysis_limit`). Statistics only need to be roughly
   * right to pick a driver, and a low limit keeps ANALYZE quick on a large table. 0 reads every row.
   */
  analysisLimit?: number;
  /** Run `PRAGMA optimize` while closing, which refreshes statistics that grew stale. Default true. */
  optimizeOnClose?: boolean;
};

export type OptimizerPlugin = Plugin & {
  /** Runs ANALYZE now and reloads the statistics, e.g. after a large import. */
  refresh(): Promise<void>;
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
 * Statistics come from `ANALYZE`, run while opening when they are missing (bounded by
 * `analysisLimit`), and are refreshed by `PRAGMA optimize` when the database closes.
 */
export const optimizer = (options: OptimizerOptions = {}): OptimizerPlugin => {
  const limit = options.analysisLimit ?? 1000;
  let driver: SqlDriver | undefined;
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
    return Number(exists.c) > 0;
  };

  const analyze = async (db: SqlDriver, sql: string) => {
    await db.execute([{ sql: `PRAGMA analysis_limit=${Math.max(0, Math.floor(limit))}` }, { sql }]);
    await load(db);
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
      const analyzed = await load(context.driver);
      // A table with no row in sqlite_stat1 has never been analyzed (or was empty when it was).
      const missing = context.tables.some(
        (table) =>
          table.indexes.some((fields) => !stats.has(table.indexName(fields))) ||
          table.multis.some((multi) => !stats.has(multi.table))
      );
      if (!analyzed || missing) await analyze(context.driver, 'ANALYZE');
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
    async onClose(db) {
      if (options.optimizeOnClose === false) return;
      await db.execute([
        { sql: `PRAGMA analysis_limit=${Math.max(0, Math.floor(limit))}` },
        { sql: 'PRAGMA optimize' },
      ]);
    },
    async refresh() {
      if (!driver) throw new Error('the database is not open');
      await analyze(driver, 'ANALYZE');
    },
    estimate,
  };
};
