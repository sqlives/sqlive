import { describe, expect, it } from 'vitest';
import { createDatabase, defineCollection, sqliteCodeName, sqliteErrorCode, t } from '../src';
import type { StatementEvent } from '../src';
import { NodeSqliteDriver } from '../src/node';

const tasks = defineCollection({ fields: { id: t.int(), title: t.string() }, primaryKey: 'id' });

describe('sqliteCodeName', () => {
  it.each([
    [10, 'SQLITE_IOERR'],
    [13, 'SQLITE_FULL'],
    [1034, 'SQLITE_IOERR_FSYNC'],
    [5386, 'SQLITE_IOERR_SHMMAP'],
    [1555, 'SQLITE_CONSTRAINT_PRIMARYKEY'],
    [2067, 'SQLITE_CONSTRAINT_UNIQUE'],
    [517, 'SQLITE_BUSY_SNAPSHOT'],
    [1032, 'SQLITE_READONLY_DBMOVED'],
  ])('names %i %s', (code, name) => {
    expect(sqliteCodeName(code)).toBe(name);
  });

  it('falls back to the primary name for an extended code it does not know', () => {
    expect(sqliteCodeName(10 | (99 << 8))).toBe('SQLITE_IOERR');
  });

  it('says when it does not know the code at all', () => {
    expect(sqliteCodeName(99)).toBe('SQLITE_UNKNOWN(99)');
  });
});

describe('sqliteErrorCode', () => {
  it('reads node:sqlite, through the driver', async () => {
    const driver = new NodeSqliteDriver();
    await driver.execute([{ sql: 'CREATE TABLE t (a PRIMARY KEY)' }, { sql: 'INSERT INTO t VALUES (1)' }]);
    const duplicate = await driver.execute([{ sql: 'INSERT INTO t VALUES (1)' }]).catch((err) => err);
    expect(sqliteErrorCode(duplicate)).toEqual({ code: 19, extendedCode: 1555, name: 'SQLITE_CONSTRAINT_PRIMARYKEY' });
    const syntax = await driver.execute([{ sql: 'SELEC 1' }]).catch((err) => err);
    expect(sqliteErrorCode(syntax)).toEqual({ code: 1, extendedCode: 1, name: 'SQLITE_ERROR' });
    await driver.close();
  });

  it('reads the error a plugin sees in onStatement', async () => {
    const failed: StatementEvent[] = [];
    const db = await createDatabase({
      driver: new NodeSqliteDriver(),
      collections: { tasks },
      plugins: [{ name: 'errors', onStatement: (event) => event.error && failed.push(event) }],
    });
    await db.driver.execute([{ sql: 'SELECT * FROM missing' }]).catch(() => undefined);
    await db.close();
    expect(failed).toHaveLength(1);
    expect(sqliteErrorCode(failed[0].error)?.name).toBe('SQLITE_ERROR');
  });

  it('reads op-sqlite: extendedCode, with the primary code as code', () => {
    const err = Object.assign(new Error('[op-sqlite] disk I/O error (code 10, extended code 1034)'), {
      code: 10,
      extendedCode: 1034,
    });
    expect(sqliteErrorCode(err)).toEqual({ code: 10, extendedCode: 1034, name: 'SQLITE_IOERR_FSYNC' });
  });

  it('reads sqlite-wasm: resultCode', () => {
    const err = Object.assign(new Error('SQLITE_FULL: sqlite3 result code 13: database or disk is full'), {
      name: 'SQLite3Error',
      resultCode: 13,
    });
    expect(sqliteErrorCode(err)).toEqual({ code: 13, extendedCode: 13, name: 'SQLITE_FULL' });
  });

  it('looks into the errors it was wrapped in', () => {
    const cause = Object.assign(new Error('disk I/O error'), { errcode: 4874 });
    const wrapped = new Error('could not save the draft', { cause: new Error('write failed', { cause }) });
    expect(sqliteErrorCode(wrapped)?.name).toBe('SQLITE_IOERR_SHMSIZE');
  });

  it('gives nothing for an error SQLite did not raise', () => {
    expect(sqliteErrorCode(new Error('closed'))).toBeUndefined();
    // A DOMException has a numeric `code` of its own: 20 is an AbortError, not SQLITE_MISMATCH
    expect(sqliteErrorCode(new DOMException('aborted', 'AbortError'))).toBeUndefined();
    // Node's own `code` is a string
    expect(sqliteErrorCode(Object.assign(new Error('x'), { code: 'ERR_SQLITE_ERROR' }))).toBeUndefined();
    expect(sqliteErrorCode('disk I/O error')).toBeUndefined();
    expect(sqliteErrorCode(undefined)).toBeUndefined();
  });
});
