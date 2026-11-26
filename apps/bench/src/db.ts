import { createDatabase } from 'sqlive';
import type { Database } from 'sqlive';
import { TabsSqlDriver, WorkerSqlDriver } from 'sqlive/web';
import { collections } from '@sqlive/bench';
import type { Collections } from '@sqlive/bench';

export type BenchDB = Database<Collections>;
export type BenchDriver = WorkerSqlDriver | TabsSqlDriver;
export type OpenedDB = { db: BenchDB; driver: BenchDriver; openMs: number };

const startWorker = () => new Worker(new URL('./db.worker.ts', import.meta.url), { type: 'module' });

/**
 * Several tabs share the database unless `?tabs=0`: one holds it, the others go through its worker.
 * With `?tabs=0` each tab has its own worker, and a second tab falls back to memory.
 */
export const openDatabase = async (persistent: boolean, multiTab: boolean): Promise<OpenedDB> => {
  const started = performance.now();
  let driver: BenchDriver;
  if (multiTab && TabsSqlDriver.supported()) {
    driver = await TabsSqlDriver.open({ fileName: 'bench.sqlite3', persistent, createWorker: startWorker });
  } else {
    const worker = startWorker();
    // Releases the OPFS access handles as the page goes away, so the next page load (a reload) does
    // not have to wait for this worker to die on its own before it can open the database.
    addEventListener('pagehide', () => worker.terminate());
    driver = await WorkerSqlDriver.open(worker, { fileName: 'bench.sqlite3', persistent });
  }
  const db = await createDatabase({ driver, collections });
  return { db, driver, openMs: performance.now() - started };
};
