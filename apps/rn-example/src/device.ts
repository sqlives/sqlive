import { open } from '@op-engineering/op-sqlite';
import { OpSqliteDriver } from '@sqlive/driver-op-sqlite';
import { sqliveDevtools } from '@sqlive/devtools-rozenite';
import { collections } from '@sqlive/bench';
import type { Collections } from '@sqlive/bench';
import { createDatabase } from '@sqlive/core';
import type { Database } from '@sqlive/core';
import { checkDriver } from '@sqlive/core/testing';
import type { DriverCheckResult } from '@sqlive/core/testing';

/**
 * What this app runs on: op-sqlite in either of the driver's modes, plus sync mode with yielding
 * turned off (`sync-raw`), to see what the yields cost and what they save.
 */
export type Mode = 'async' | 'sync' | 'sync-raw';
export const MODES: Mode[] = ['async', 'sync', 'sync-raw'];

export const MODE_HINTS: Record<Mode, string> = {
  async: 'runs on its own thread',
  sync: 'runs on the JS thread, gives it back every 8 ms',
  'sync-raw': 'runs on the JS thread, never gives it back',
};

const driverOptions = (mode: Mode) =>
  mode === 'async' ? {} : { sync: true, yieldAfterMs: mode === 'sync-raw' ? (false as const) : undefined };

let fileCount = 0;
const freshName = (what: string, mode: Mode) => `${what}-${mode}-${Date.now()}-${fileCount++}.db`;

/** A driver on a new, empty database file. */
export const freshDriver = (what: string, mode: Mode) =>
  new OpSqliteDriver(open({ name: freshName(what, mode) }), driverOptions(mode));

export const runChecks = (mode: Mode): Promise<DriverCheckResult[]> =>
  checkDriver(async () => freshDriver('check', mode));

export type PlaygroundDB = Database<Collections>;

/** The playground's database in React Native DevTools (the SQLive panel), while developing. */
export const devtoolsLink = sqliveDevtools();

/**
 * The playground's database: one file shared by both modes, kept across launches like an app's
 * own data. Switching mode closes it and opens it again with the other driver mode.
 */
export const openPlayground = async (mode: Mode): Promise<{ db: PlaygroundDB; openMs: number }> => {
  const started = performance.now();
  const driver = new OpSqliteDriver(open({ name: 'playground.db' }), driverOptions(mode));
  const db = await createDatabase({
    driver,
    collections,
    plugins: [devtoolsLink.plugin({ title: 'Playground', allowWrites: true })],
  });
  return { db, openMs: performance.now() - started };
};

/** Results are kept in a database of their own, so they can be read off the device afterwards. */
const resultsDb = open({ name: 'rn-example-results.db' });
resultsDb.executeSync('CREATE TABLE IF NOT EXISTS results (at TEXT NOT NULL, kind TEXT NOT NULL, data TEXT NOT NULL)');

export const saveResult = (kind: string, data: unknown) => {
  const json = JSON.stringify(data);
  console.log(`[rn-example] ${kind} ${json}`);
  return resultsDb.execute('INSERT INTO results (at, kind, data) VALUES (?, ?, ?)', [
    new Date().toISOString(),
    kind,
    json,
  ]);
};

export const sqliteVersion = () => String(resultsDb.executeSync('SELECT sqlite_version() AS v').rows[0]?.v);
