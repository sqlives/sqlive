import { createDatabase } from '@sqlive/core';
import { devtools, migration } from '@sqlive/core/plugins';
import type { Database } from '@sqlive/core';
import { TabsSqlDriver, WorkerSqlDriver } from '@sqlive/core/web';
import { collections } from '@sqlive/bench';
import type { Collections } from '@sqlive/bench';

/** The OPFS file of the bench, also opened by the devtools page. */
export const FILE_NAME = 'bench.sqlite3';

export type BenchDB = Database<Collections>;
export type BenchDriver = WorkerSqlDriver | TabsSqlDriver;
export type OpenedDB = { db: BenchDB; driver: BenchDriver; openMs: number };

/** The app's worker; the devtools page (devtools.html) starts the same one. */
export const startWorker = () => new Worker(new URL('./db.worker.ts', import.meta.url), { type: 'module' });

/** The `autoCompact` the database opens with, as the size dialog sets it, in MB. */
export type AutoCompactSetting = { on: boolean; minFreeMb: number; keepFreeMb: number };
/** The `autoCompact` defaults: on, from 8 MB free down to none. */
export const DEFAULT_AUTO_COMPACT: AutoCompactSetting = { on: true, minFreeMb: 8, keepFreeMb: 0 };

/**
 * Per browser. `autoCompact` is an option of `createDatabase`, so a change takes a reload. A value
 * that does not parse (or a blocked storage) gives the defaults.
 */
const AUTO_COMPACT_KEY = 'sqlive-example:autoCompact';
export const savedAutoCompact = (): AutoCompactSetting => {
  try {
    const raw = localStorage.getItem(AUTO_COMPACT_KEY);
    if (raw === 'off') return { ...DEFAULT_AUTO_COMPACT, on: false };
    const saved = raw && raw !== 'on' ? JSON.parse(raw) : {};
    const setting = { ...DEFAULT_AUTO_COMPACT, ...saved };
    return setting.keepFreeMb < setting.minFreeMb ? setting : DEFAULT_AUTO_COMPACT;
  } catch {
    return DEFAULT_AUTO_COMPACT;
  }
};
export const saveAutoCompact = (setting: AutoCompactSetting) => {
  try {
    localStorage.setItem(AUTO_COMPACT_KEY, JSON.stringify(setting));
  } catch {
    // Storage blocked: the defaults stay.
  }
};

const MB = 1024 * 1024;
const autoCompactOption = (setting: AutoCompactSetting) =>
  setting.on && { minFreeBytes: setting.minFreeMb * MB, keepFreeBytes: setting.keepFreeMb * MB };

/**
 * Several tabs share the database unless `?tabs=0`: one holds it, the others go through its worker.
 * With `?tabs=0` each tab has its own worker, and a second tab cannot open the database.
 */
export const openDatabase = async (persistent: boolean, multiTab: boolean): Promise<OpenedDB> => {
  const started = performance.now();
  let driver: BenchDriver;
  if (multiTab && TabsSqlDriver.supported()) {
    driver = await TabsSqlDriver.open({ fileName: FILE_NAME, persistent, createWorker: startWorker });
  } else {
    const worker = startWorker();
    // Releases the OPFS access handles as the page goes away, so the next page load (a reload) does
    // not have to wait for this worker to die on its own before it can open the database.
    addEventListener('pagehide', () => worker.terminate());
    driver = await WorkerSqlDriver.open(worker, { fileName: FILE_NAME, persistent });
  }
  // devtools(): plan warnings in the console, counters for the devtools page, and its Edit and
  // Delete (allowWrites). migration(): a schema change (an index, a search field's cleanup) is
  // applied to the stored data instead of starting the collection over. autoCompact: the space a deleted project leaves goes back to OPFS
  // in the background.
  const db = await createDatabase({
    driver,
    collections,
    plugins: [devtools({ allowWrites: true }), migration()],
    autoCompact: autoCompactOption(savedAutoCompact()),
  });
  return { db, driver, openMs: performance.now() - started };
};
