import { SqlDB } from 'sqlive';
import { WorkerSqlDriver } from 'sqlive/wasm';
import { schemas } from './data';

export type OpenedDB = { db: SqlDB; driver: WorkerSqlDriver; openMs: number };

export const openDatabase = async (persistent: boolean): Promise<OpenedDB> => {
  const started = performance.now();
  const worker = new Worker(new URL('./db.worker.ts', import.meta.url), { type: 'module' });
  let driver: WorkerSqlDriver | undefined;
  const db = new SqlDB({
    schemas,
    driverGetter: async () => {
      driver = await WorkerSqlDriver.open(worker, { fileName: 'bench.sqlite3', persistent });
      return driver;
    },
  });
  // Releases the OPFS access handles as the page goes away, so the next page load (a reload) does
  // not have to wait for this worker to die on its own before it can open the database.
  addEventListener('pagehide', () => worker.terminate());
  await db.init();
  return { db, driver: driver!, openMs: performance.now() - started };
};
