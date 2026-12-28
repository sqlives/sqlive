import type { SqlDriver } from '../types';
import { WorkerSqlDriver } from './driver';
import type { WorkerOpenOptions } from './protocol';
import { TabsSqlDriver } from './tabs';

export { WorkerSqlDriver } from './driver';
export { TabsSqlDriver } from './tabs';
export type { TabRole, TabsDriverOptions } from './tabs';
export type { WorkerOpenOptions, WorkerOpenResult } from './protocol';

export type WebDriverOptions = Omit<WorkerOpenOptions, 'fileName' | 'serve'> & {
  /**
   * A worker whose file imports `@sqlive/core/web/worker`, or a function that starts one. Several tabs
   * need the function: only the tab that holds the database starts its worker.
   */
  worker: Worker | (() => Worker);
  /** File name of the database inside OPFS. */
  fileName: string;
  /**
   * Let the app run in several tabs on one database (default `true` when `worker` is a function).
   * One tab holds it and the others go through that tab's worker; live queries in every tab follow
   * the writes of all of them. Without Web Locks or BroadcastChannel it falls back to one tab.
   */
  multiTab?: boolean;
};

/**
 * The driver for browsers: SQLite compiled to WebAssembly, running in a worker and stored in OPFS.
 *
 *     const worker = () => new Worker(new URL('./db.worker.ts', import.meta.url), { type: 'module' });
 *     const db = await createDatabase({ driver: webDriver({ worker, fileName: 'app.sqlite3' }), collections });
 *
 * Passing a started `Worker` instead keeps the database to this tab: a second tab cannot open it.
 */
export const webDriver =
  ({ worker, multiTab, ...options }: WebDriverOptions): (() => Promise<SqlDriver>) =>
  () => {
    if (typeof worker === 'function') {
      if (multiTab !== false && TabsSqlDriver.supported())
        return TabsSqlDriver.open({ ...options, createWorker: worker });
      const started = worker();
      return WorkerSqlDriver.open(started, options).catch((err) => {
        // It may hold the pool already, which would lock out the worker of the next try.
        started.terminate();
        throw err;
      });
    }
    if (multiTab) throw new Error('webDriver: multiTab needs `worker` to be a function that starts one');
    return WorkerSqlDriver.open(worker, options);
  };
