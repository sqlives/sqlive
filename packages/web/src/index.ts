import type { SqlDriver } from '@sqlive/core';
import { WorkerSqlDriver } from './driver';
import type { WorkerOpenOptions } from './protocol';

export { WorkerSqlDriver } from './driver';
export type { WorkerOpenOptions, WorkerOpenResult } from './protocol';

export type WebDriverOptions = Omit<WorkerOpenOptions, 'fileName'> & {
  /** A worker whose file imports `@sqlive/web/worker`. */
  worker: Worker;
  /** File name of the database inside OPFS. */
  fileName: string;
};

/**
 * The driver for browsers: SQLite compiled to WebAssembly, running in a worker and stored in OPFS.
 *
 *     const worker = new Worker(new URL('./db.worker.ts', import.meta.url), { type: 'module' });
 *     const db = await createDatabase({ driver: webDriver({ worker, fileName: 'app.sqlite3' }), collections });
 */
export const webDriver =
  ({ worker, ...options }: WebDriverOptions): (() => Promise<SqlDriver>) =>
  () =>
    WorkerSqlDriver.open(worker, options);
