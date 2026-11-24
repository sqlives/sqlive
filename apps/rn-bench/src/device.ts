import { open } from '@op-engineering/op-sqlite';
import { OpSqliteDriver } from '@sqlive/driver-op-sqlite';
import { collections } from '@sqlive/bench';
import type { Collections } from '@sqlive/bench';
import { createDatabase } from 'sqlive';
import type { Database } from 'sqlive';
import { checkDriver } from 'sqlive/testing';
import type { DriverCheckResult } from 'sqlive/testing';

/** What this app runs on: op-sqlite, in either of the driver's modes. */
export type Mode = 'async' | 'sync';
export const MODES: Mode[] = ['async', 'sync'];

let fileCount = 0;
const freshName = (what: string, mode: Mode) => `${what}-${mode}-${Date.now()}-${fileCount++}.db`;

/** A driver on a new, empty database file. */
export const freshDriver = (what: string, mode: Mode) =>
  new OpSqliteDriver(open({ name: freshName(what, mode) }), { sync: mode === 'sync' });

export const runChecks = (mode: Mode): Promise<DriverCheckResult[]> =>
  checkDriver(async () => freshDriver('check', mode));

export type PlaygroundDB = Database<Collections>;

/**
 * The playground's database: one file shared by both modes, kept across launches like an app's
 * own data. Switching mode closes it and opens it again with the other driver mode.
 */
export const openPlayground = async (mode: Mode): Promise<{ db: PlaygroundDB; openMs: number }> => {
  const started = performance.now();
  const driver = new OpSqliteDriver(open({ name: 'playground.db' }), { sync: mode === 'sync' });
  const db = await createDatabase({ driver, collections });
  return { db, openMs: performance.now() - started };
};

/** Results are kept in a database of their own, so they can be read off the device afterwards. */
const resultsDb = open({ name: 'rn-bench-results.db' });
resultsDb.executeSync('CREATE TABLE IF NOT EXISTS results (at TEXT NOT NULL, kind TEXT NOT NULL, data TEXT NOT NULL)');

export const saveResult = (kind: string, data: unknown) => {
  const json = JSON.stringify(data);
  console.log(`[rn-bench] ${kind} ${json}`);
  return resultsDb.execute('INSERT INTO results (at, kind, data) VALUES (?, ?, ?)', [
    new Date().toISOString(),
    kind,
    json,
  ]);
};

export const sqliteVersion = () => String(resultsDb.executeSync('SELECT sqlite_version() AS v').rows[0]?.v);
