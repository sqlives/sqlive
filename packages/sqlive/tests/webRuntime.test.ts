import sqlite3InitModule from '@sqlite.org/sqlite-wasm';
import { describe, expect, it } from 'vitest';
import { startSqliteWasmWorker } from '../src/web/runtime';
import { sqliteErrorCode } from '../src';
import { workerError } from '../src/web/protocol';
import type { WorkerOpenOptions, WorkerResponse } from '../src/web/protocol';

const init = sqlite3InitModule as unknown as (options: object) => Promise<any>;
let module: Promise<any> | undefined;
// Quiet: the module logs its build details on start.
const sqlite3InitQuiet = () => (module ??= init({ print: () => undefined, printErr: () => undefined }));

/**
 * The worker side run under Node, on the scope of a fake worker. Node has no OPFS, so these open
 * in memory (`persistent: false`); the OPFS path is the same code after the VFS is installed.
 */
const startWorker = () => {
  const replies = new Map<number, (response: WorkerResponse) => void>();
  const scope: any = { postMessage: (response: WorkerResponse) => replies.get(response.id)?.(response) };
  startSqliteWasmWorker(scope, { sqlite3InitModule: sqlite3InitQuiet });
  let id = 0;
  const call = (request: object) =>
    new Promise<WorkerResponse>((resolve) => {
      const requestId = ++id;
      replies.set(requestId, resolve);
      scope.onmessage({ data: { ...request, id: requestId } });
    });
  return {
    call,
    open: (options: Partial<WorkerOpenOptions> = {}) =>
      call({ type: 'open', options: { fileName: 'test.sqlite3', persistent: false, ...options } }),
    sql: async (sql: string) => {
      const response = await call({ type: 'execute', statements: [{ sql }] });
      if (!response.ok) throw new Error(response.error.message);
      return (response.result as any[][])[0];
    },
  };
};

describe('web runtime: errors', () => {
  it("sends SQLite's extended code out of the worker, for sqliteErrorCode", async () => {
    const worker = startWorker();
    await worker.open();
    await worker.sql('CREATE TABLE t (a UNIQUE)');
    await worker.sql('INSERT INTO t VALUES (1)');
    const response = await worker.call({ type: 'execute', statements: [{ sql: 'INSERT INTO t VALUES (1)' }] });
    expect(response.ok).toBe(false);
    if (response.ok) return;
    expect(response.error.resultCode).toBe(2067);
    expect(sqliteErrorCode(workerError(response.error))).toEqual({
      code: 19,
      extendedCode: 2067,
      name: 'SQLITE_CONSTRAINT_UNIQUE',
    });
  });

  it('sends no code for an error SQLite did not raise', async () => {
    const worker = startWorker();
    const response = await worker.call({ type: 'execute', statements: [{ sql: 'SELECT 1' }] });
    expect(response).toMatchObject({ ok: false, error: { message: 'database is not open' } });
    expect(!response.ok && 'resultCode' in response.error).toBe(false);
  });
});

describe('web runtime: pageSize', () => {
  it('creates the database with the page size asked for', async () => {
    const worker = startWorker();
    const opened = await worker.open({ pageSize: 16384 });
    expect(opened).toMatchObject({ ok: true, result: { pageSize: 16384 } });
    await worker.sql('CREATE TABLE t (x)');
    expect(await worker.sql('PRAGMA page_size')).toEqual([{ page_size: 16384 }]);
  });

  it("keeps the build's default without it, and tells it", async () => {
    const worker = startWorker();
    const opened = await worker.open();
    await worker.sql('CREATE TABLE t (x)');
    const [{ page_size }] = await worker.sql('PRAGMA page_size');
    // 8192 in @sqlite.org/sqlite-wasm, which is compiled with that default.
    expect(opened).toMatchObject({ ok: true, result: { pageSize: page_size } });
  });

  it.each([0, 1000, 3000, 131072])('refuses %i', async (pageSize) => {
    const worker = startWorker();
    const opened = await worker.open({ pageSize });
    expect(opened.ok).toBe(false);
    expect(!opened.ok && opened.error.message).toMatch(/power of two from 512 to 65536/);
  });
});
