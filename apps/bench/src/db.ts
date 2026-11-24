import { createDatabase } from 'sqlive';
import type { Database } from 'sqlive';
import { WorkerSqlDriver } from 'sqlive/web';
import { collections } from '@sqlive/bench';
import type { Collections } from '@sqlive/bench';

export type BenchDB = Database<Collections>;
export type OpenedDB = { db: BenchDB; driver: WorkerSqlDriver; openMs: number };

export const openDatabase = async (persistent: boolean): Promise<OpenedDB> => {
  const started = performance.now();
  const worker = new Worker(new URL('./db.worker.ts', import.meta.url), { type: 'module' });
  // Releases the OPFS access handles as the page goes away, so the next page load (a reload) does
  // not have to wait for this worker to die on its own before it can open the database.
  addEventListener('pagehide', () => worker.terminate());
  const driver = await WorkerSqlDriver.open(worker, { fileName: 'bench.sqlite3', persistent });
  const db = await createDatabase({ driver, collections });
  return { db, driver, openMs: performance.now() - started };
};
