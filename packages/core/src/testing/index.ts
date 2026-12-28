import type { SqlDriver, SqlRow } from '../types';

/**
 * Checks that a driver keeps the `SqlDriver` contract, for anyone writing one. They need no test
 * framework; with vitest or jest:
 *
 *     import { driverChecks } from '@sqlive/core/testing';
 *     for (const check of driverChecks) it(check.name, () => check.run(() => openMyDriver()));
 *
 * or, where there is no test runner (a React Native screen, a browser page):
 *
 *     const results = await checkDriver(() => openMyDriver());
 *
 * `open` must give a new, empty database on every call. Each check destroys the driver it opened.
 */
export type DriverCheck = {
  name: string;
  run: (open: () => Promise<SqlDriver>) => Promise<void>;
};

export type DriverCheckResult = { name: string; ok: boolean; error?: string };

class CheckFailure extends Error {
  override name = 'CheckFailure';
}

const describe = (value: unknown) =>
  JSON.stringify(value, (_key, v) => (v instanceof Uint8Array ? `Uint8Array[${Array.from(v).join(',')}]` : v));

const expectEqual = (actual: unknown, expected: unknown, what: string) => {
  if (describe(actual) !== describe(expected)) {
    throw new CheckFailure(`${what}: expected ${describe(expected)}, got ${describe(actual)}`);
  }
};

const expectRejects = async (promise: Promise<unknown>, what: string): Promise<Error> => {
  try {
    await promise;
  } catch (err) {
    return err as Error;
  }
  throw new CheckFailure(`${what}: expected the call to fail`);
};

const values = (rows: SqlRow[], column = 'v') => rows.map((row) => row[column]);

const withDriver = async (open: () => Promise<SqlDriver>, body: (driver: SqlDriver) => Promise<void>) => {
  const driver = await open();
  try {
    await driver.execute([{ sql: 'CREATE TABLE t (id INTEGER PRIMARY KEY, v)' }]);
    await body(driver);
  } finally {
    await driver.destroy();
  }
};

const check = (name: string, body: (driver: SqlDriver) => Promise<void>): DriverCheck => ({
  name,
  run: (open) => withDriver(open, body),
});

export const driverChecks: DriverCheck[] = [
  check('returns the rows of each statement, in order', async (driver) => {
    const result = await driver.execute([
      { sql: 'INSERT INTO t (id, v) VALUES (1, ?), (2, ?)', params: ['a', 'b'] },
      { sql: 'SELECT v FROM t ORDER BY id' },
      { sql: 'SELECT count(*) AS n FROM t' },
    ]);
    expectEqual(result.length, 3, 'one result per statement');
    expectEqual(result[0], [], 'rows of a statement that returns none');
    expectEqual(values(result[1]), ['a', 'b'], 'rows of the first select');
    expectEqual(result[2], [{ n: 2 }], 'rows keyed by column name');
  }),

  check('binds and returns every SqlValue type unchanged', async (driver) => {
    const sent = [0, -7, 2 ** 52, 1.5, '', 'café 漢字 🙂', null, new Uint8Array([0, 1, 255])];
    await driver.execute([{ sql: 'INSERT INTO t (v) VALUES (?)', batchParams: sent.map((v) => [v]) }]);
    const [rows] = await driver.execute([{ sql: 'SELECT v FROM t ORDER BY id' }]);
    const got = values(rows);
    expectEqual(got, sent, 'values read back');
    if (!(got[7] instanceof Uint8Array)) throw new CheckFailure('a blob must come back as a Uint8Array');
  }),

  check('runs batchParams once per set and concatenates the rows', async (driver) => {
    const [rows] = await driver.execute([
      {
        sql: 'INSERT INTO t (id, v) VALUES (?, ?) RETURNING id',
        batchParams: [
          [1, 'a'],
          [2, 'b'],
          [3, 'c'],
        ],
      },
    ]);
    expectEqual(values(rows, 'id'), [1, 2, 3], 'rows of every run');
  }),

  check('commits a transaction call as a whole', async (driver) => {
    await driver.execute(
      [{ sql: "INSERT INTO t (id, v) VALUES (1, 'a')" }, { sql: "INSERT INTO t (id, v) VALUES (2, 'b')" }],
      { transaction: true }
    );
    const [rows] = await driver.execute([{ sql: 'SELECT count(*) AS n FROM t' }]);
    expectEqual(rows, [{ n: 2 }], 'rows after commit');
  }),

  check('rolls a transaction call back on its first error, and rejects', async (driver) => {
    await expectRejects(
      driver.execute(
        [{ sql: "INSERT INTO t (id, v) VALUES (1, 'a')" }, { sql: "INSERT INTO t (id, v) VALUES (1, 'duplicate')" }],
        { transaction: true }
      ),
      'a transaction whose second statement fails'
    );
    const [rows] = await driver.execute([{ sql: 'SELECT count(*) AS n FROM t' }]);
    expectEqual(rows, [{ n: 0 }], 'rows after the rollback');
  }),

  check("rejects with SQLite's message and stays usable", async (driver) => {
    const err = await expectRejects(driver.execute([{ sql: 'SELECT nope FROM t' }]), 'a statement with an error');
    if (!(err instanceof Error) || !/nope/.test(err.message)) {
      throw new CheckFailure(`the error should carry SQLite's message, got ${describe(String(err))}`);
    }
    const [rows] = await driver.execute([{ sql: 'SELECT 1 AS v' }]);
    expectEqual(values(rows), [1], 'a call after the failed one');
  }),

  check('runs calls one at a time, in the order they were made', async (driver) => {
    // None awaited before the next is made: each must still see the ones before it.
    const calls = [
      driver.execute([{ sql: "INSERT INTO t (id, v) VALUES (1, 'a')" }], { transaction: true }),
      driver.execute([{ sql: 'SELECT count(*) AS n FROM t' }]),
      driver.execute([{ sql: "INSERT INTO t (id, v) VALUES (1, 'again')" }], { transaction: true }),
      driver.execute([{ sql: "INSERT INTO t (id, v) VALUES (2, 'b')" }]),
      driver.execute([{ sql: 'SELECT count(*) AS n FROM t' }]),
    ];
    const settled = await Promise.allSettled(calls);
    expectEqual(
      settled.map((s) => s.status),
      ['fulfilled', 'fulfilled', 'rejected', 'fulfilled', 'fulfilled'],
      'outcome of each call'
    );
    expectEqual((settled[1] as PromiseFulfilledResult<SqlRow[][]>).value[0], [{ n: 1 }], 'read after the first write');
    expectEqual((settled[4] as PromiseFulfilledResult<SqlRow[][]>).value[0], [{ n: 2 }], 'read after the last write');
  }),

  check('keeps one connection: a BEGIN holds across calls', async (driver) => {
    await driver.execute([{ sql: 'BEGIN IMMEDIATE' }]);
    await driver.execute([{ sql: "INSERT INTO t (id, v) VALUES (1, 'a')" }]);
    await driver.execute([{ sql: 'ROLLBACK' }]);
    const [rows] = await driver.execute([{ sql: 'SELECT count(*) AS n FROM t' }]);
    expectEqual(rows, [{ n: 0 }], 'rows after a rollback sent in a later call');
  }),

  check('has the SQLite features SQLive uses', async (driver) => {
    const [[version], [json], each, [rowValue]] = await driver.execute([
      { sql: 'SELECT sqlite_version() AS v' },
      { sql: `SELECT json_extract('{"a":{"b":2}}', '$.a.b') AS v` },
      { sql: "SELECT value AS v FROM json_each('[1,2,3]')" },
      { sql: 'SELECT (1, 2) > (1, 1) AS v' },
    ]);
    const [major, minor] = String(version.v).split('.').map(Number);
    if (major < 3 || (major === 3 && minor < 38)) {
      throw new CheckFailure(`SQLite ${version.v} is too old: SQLive needs 3.38 or newer`);
    }
    expectEqual(json.v, 2, 'json_extract');
    expectEqual(values(each), [1, 2, 3], 'json_each');
    expectEqual(rowValue.v, 1, 'row value comparison');
  }),
];

/** Runs every check, one after another, and reports each instead of throwing. */
export const checkDriver = async (open: () => Promise<SqlDriver>): Promise<DriverCheckResult[]> => {
  const results: DriverCheckResult[] = [];
  for (const { name, run } of driverChecks) {
    try {
      await run(open);
      results.push({ name, ok: true });
    } catch (err) {
      results.push({ name, ok: false, error: String((err as Error)?.message || err) });
    }
  }
  return results;
};
