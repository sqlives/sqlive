import sqlite3InitModule from '@sqlite.org/sqlite-wasm';
import { afterEach, describe, expect, it } from 'vitest';
import { isOpfsUnsupported, isStorageFull, sqliteErrorCode } from '../src';
import { workerError } from '../src/web/protocol';
import type { WorkerOpenOptions, WorkerRequest, WorkerResponse } from '../src/web/protocol';
import { startSqliteWasmWorker } from '../src/web/runtime';
import { TabsSqlDriver } from '../src/web/tabs';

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

describe('several tabs: the next leader cannot open the database', () => {
  const drivers: TabsSqlDriver[] = [];
  afterEach(async () => {
    for (const driver of drivers.splice(0)) await driver.close();
  });

  const openTab = async (disk: Disk) => {
    const createWorker = () => {
      const { scope, sqlite3InitModule: initModule } = browser(disk);
      const worker: any = {
        postMessage: (data: WorkerRequest) => queueMicrotask(() => scope.onmessage({ data })),
        terminate: () => undefined,
      };
      scope.postMessage = (data: WorkerResponse) => queueMicrotask(() => worker.onmessage({ data }));
      startSqliteWasmWorker(scope, { sqlite3InitModule: initModule });
      return worker as Worker;
    };
    const driver = await TabsSqlDriver.open({
      createWorker,
      fileName: 'tabs.sqlite3',
      channel: 'webStorageFull.test',
      lockWaitMs: 0,
    });
    drivers.push(driver);
    return driver;
  };
  const one = [{ sql: 'SELECT 1 AS one' }];

  it('rejects calls while the disk is full, then opens it on a later call', async () => {
    const first = await openTab({ opens: 0 });
    const disk: Disk = { openError: quotaError(), opens: 0 };
    const second = await openTab(disk);
    expect(second.role).toBe('follower');
    await first.close();

    await expect(second.execute(one)).rejects.toMatchObject({ name: 'QuotaExceededError' });
    await expect(second.execute(one)).rejects.toMatchObject({ name: 'QuotaExceededError' });

    disk.openError = undefined;
    expect(await second.execute(one)).toEqual([[{ one: 1 }]]);
    expect(second.role).toBe('leader');
  });

  it('follows another tab that could open it', async () => {
    const first = await openTab({ opens: 0 });
    const second = await openTab({ openError: quotaError(), opens: 0 });
    await first.close();
    await expect(second.execute(one)).rejects.toMatchObject({ name: 'QuotaExceededError' });

    const third = await openTab({ opens: 0 });
    expect(await second.execute(one)).toEqual([[{ one: 1 }]]);
    expect([second.role, third.role]).toEqual(['follower', 'leader']);
  });

  it('leaves the lock to others when the first open fails', async () => {
    await expect(openTab({ openError: quotaError(), opens: 0 })).rejects.toMatchObject({ name: 'QuotaExceededError' });
    expect((await openTab({ opens: 0 })).role).toBe('leader');
  });
});
