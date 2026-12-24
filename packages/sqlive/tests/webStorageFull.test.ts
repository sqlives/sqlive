import sqlite3InitModule from '@sqlite.org/sqlite-wasm';
import { describe, expect, it } from 'vitest';
import { isOpfsUnsupported, isStorageFull, sqliteErrorCode } from '../src';
import { workerError } from '../src/web/protocol';
import type { WorkerOpenOptions, WorkerResponse } from '../src/web/protocol';
import { startSqliteWasmWorker } from '../src/web/runtime';

const init = sqlite3InitModule as unknown as (options: object) => Promise<any>;
let module: Promise<any> | undefined;
const real = () => (module ??= init({ print: () => undefined, printErr: () => undefined }));

/** Stands for a statement that writes to the file. */
const WRITE = 'WRITE';

const quotaError = () => new DOMException('No space available for this operation', 'QuotaExceededError');

/**
 * A browser with OPFS, as far as the runtime sees it: Node has none. Opening the pool fails with
 * `disk.openError`, and `WRITE` with `disk.writeError`, thrown by the access handle and turned into
 * a plain SQLITE_IOERR as sqlite-wasm does. A database itself is in memory.
 */
type Disk = { openError?: unknown; writeError?: unknown; opens: number };

const browser = (disk: Disk, { opfs = true, getDirectory = async () => ({}) } = {}) => {
  class FileSystemSyncAccessHandle {
    write() {
      if (disk.writeError) throw disk.writeError;
    }
  }
  class FileSystemFileHandle {
    createSyncAccessHandle() {}
  }
  const scope: any = opfs
    ? { FileSystemSyncAccessHandle, FileSystemFileHandle, navigator: { storage: { getDirectory } } }
    : {};
  const sqlite3InitWithPool = async () => {
    const sqlite3 = await real();
    class OpfsSAHPoolDb extends sqlite3.oo1.DB {
      constructor() {
        super(':memory:', 'c');
      }
      prepare(sql: string) {
        if (sql !== WRITE) return super.prepare(sql);
        const step = () => {
          try {
            new FileSystemSyncAccessHandle().write();
          } catch {
            const err = new Error('SQLITE_IOERR: sqlite3 result code 10: disk I/O error');
            throw Object.assign(err, { name: 'SQLite3Error', resultCode: 10 });
          }
          return false;
        };
        return { step, reset: () => undefined, finalize: () => undefined };
      }
    }
    return {
      ...sqlite3,
      installOpfsSAHPoolVfs: async () => {
        disk.opens++;
        if (disk.openError) throw disk.openError;
        return { OpfsSAHPoolDb };
      },
    };
  };
  return { scope, sqlite3InitModule: sqlite3InitWithPool };
};

const startWorker = (disk: Disk, options?: Parameters<typeof browser>[1]) => {
  const { scope, sqlite3InitModule: initModule } = browser(disk, options);
  const replies = new Map<number, (response: WorkerResponse) => void>();
  scope.postMessage = (response: WorkerResponse) => replies.get(response.id)?.(response);
  startSqliteWasmWorker(scope, { sqlite3InitModule: initModule });
  let id = 0;
  const call = (request: object) =>
    new Promise<WorkerResponse>((resolve) => {
      replies.set(++id, resolve);
      scope.onmessage({ data: { ...request, id } });
    });
  return {
    scope,
    call,
    open: (open: Partial<WorkerOpenOptions> = {}) =>
      call({ type: 'open', options: { fileName: 'test.sqlite3', lockWaitMs: 0, ...open } }),
  };
};

describe('isStorageFull', () => {
  it('knows SQLITE_FULL and the error of a browser, also wrapped', () => {
    expect(isStorageFull(Object.assign(new Error('full'), { extendedCode: 13 }))).toBe(true);
    expect(isStorageFull(quotaError())).toBe(true);
    expect(isStorageFull(new Error('not saved', { cause: quotaError() }))).toBe(true);
  });

  it('is false for any other error', () => {
    expect(isStorageFull(Object.assign(new Error('disk I/O error'), { resultCode: 10 }))).toBe(false);
    expect(isStorageFull(new Error('closed'))).toBe(false);
    expect(isStorageFull(undefined)).toBe(false);
  });
});

describe('web runtime: memoryFallback', () => {
  it('always: opens in memory, and does not wait when there is no room', async () => {
    const disk: Disk = { openError: quotaError(), opens: 0 };
    const opened = await startWorker(disk).open({ memoryFallback: 'always', lockWaitMs: 60_000 });
    expect(opened).toMatchObject({
      ok: true,
      result: { vfs: 'memory', fallbackReason: 'No space available for this operation' },
    });
    expect(disk.opens).toBe(1);
  });

  it.each([undefined, 'never', 'unsupported'] as const)(
    '%s: rejects the open on a full disk',
    async (memoryFallback) => {
      const opened = await startWorker({ openError: quotaError(), opens: 0 }).open({ memoryFallback });
      expect(opened.ok).toBe(false);
      if (opened.ok) return;
      expect(isStorageFull(workerError(opened.error))).toBe(true);
      expect(isOpfsUnsupported(workerError(opened.error))).toBe(false);
    }
  );

  it('unsupported: rejects when the pool is held by another worker', async () => {
    const disk: Disk = { openError: new DOMException('locked', 'NoModificationAllowedError'), opens: 0 };
    const opened = await startWorker(disk).open({ memoryFallback: 'unsupported' });
    expect(opened).toMatchObject({ ok: false, error: { name: 'NoModificationAllowedError' } });
  });

  it.each([
    ['the browser has no OPFS', { opfs: false }],
    [
      'a private window refuses it',
      {
        getDirectory: async () => {
          throw new DOMException('denied', 'SecurityError');
        },
      },
    ],
  ])('tells it apart, or with unsupported opens in memory, when %s', async (_name, options) => {
    const disk: Disk = { openError: new Error('Missing required OPFS APIs.'), opens: 0 };
    const opened = await startWorker(disk, options).open({ memoryFallback: 'unsupported' });
    expect(opened).toMatchObject({ ok: true, result: { vfs: 'memory' } });
    const refused = await startWorker(disk, options).open();
    expect(refused.ok).toBe(false);
    expect(!refused.ok && isOpfsUnsupported(workerError(refused.error))).toBe(true);
  });
});

describe('web runtime: the error of the browser', () => {
  const execute = (sql: string) => ({ type: 'execute', statements: [{ sql }] });

  it('is the cause of the SQLite error it led to', async () => {
    const disk: Disk = { opens: 0 };
    const worker = startWorker(disk);
    await worker.open();
    expect((await worker.call(execute(WRITE))).ok).toBe(true);

    disk.writeError = quotaError();
    const response = await worker.call(execute(WRITE));
    expect(response).toMatchObject({ ok: false, error: { resultCode: 10, cause: { name: 'QuotaExceededError' } } });
    const err = workerError((response as any).error);
    expect(sqliteErrorCode(err)?.name).toBe('SQLITE_IOERR');
    expect(isStorageFull(err)).toBe(true);
  });

  it('does not stick to later errors', async () => {
    const disk: Disk = { opens: 0, writeError: quotaError() };
    const worker = startWorker(disk);
    await worker.open();
    await worker.call(execute(WRITE));
    const response = await worker.call(execute('SELECT nope'));
    expect(response.ok).toBe(false);
    expect(!response.ok && response.error.cause).toBeUndefined();
  });
});
