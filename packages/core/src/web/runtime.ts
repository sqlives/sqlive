import type { SqlRow, SqlStatement, SqlValue } from '../types';
import { isStorageFull, OPFS_UNSUPPORTED } from '../errors';
import { watchFileErrors } from './fileErrors';
import type { TabMessage, WorkerOpenOptions, WorkerOpenResult, WorkerRequest, WorkerResponse } from './protocol';

/**
 * Worker side of the web driver. Most apps never call it: importing `@sqlive/core/web/worker` in the
 * app's worker file starts it with the `@sqlite.org/sqlite-wasm` the app installed. Call it directly
 * (from `@sqlive/core/web/runtime`) to run on another build of sqlite-wasm:
 *
 *     import sqlite3InitModule from './my-sqlite-build';
 *     import { startSqliteWasmWorker } from '@sqlive/core/web/runtime';
 *     startSqliteWasmWorker(self, { sqlite3InitModule });
 *
 * Storage is the OPFS "SAH pool" VFS. Unlike the default OPFS VFS it needs no COOP/COEP headers and
 * works on Safari 16.4+, at the price of one connection per origin: a second tab cannot open the
 * pool while the first holds it. The multi-tab driver avoids that: one tab's worker holds the pool and answers the
 * others over BroadcastChannels (`serve` in the open options).
 */

type Sqlite3InitModule = () => Promise<any>;

export type StartSqliteWasmWorkerOptions = {
  sqlite3InitModule: Sqlite3InitModule;
  /** Prepared statements kept per connection. */
  statementCacheSize?: number;
};

const DEFAULT_VFS_NAME = 'sqlive';

/** Bytes written to the WAL after which it is checkpointed and truncated. */
const WAL_TRUNCATE_BYTES = 16 * 1024 * 1024;
const VALID_PAGE_SIZES = [512, 1024, 2048, 4096, 8192, 16384, 32768, 65536];
/** `SQLITE_DBSTATUS_CACHE_WRITE`, should the build not name it. */
const DBSTATUS_CACHE_WRITE = 9;
/** Primary result codes a failed file operation ends in: SQLITE_IOERR, SQLITE_FULL, SQLITE_CANTOPEN. */
const FILE_ERROR_CODES = [10, 13, 14];

const hasOpfsApis = (scope: any): boolean =>
  !!scope.FileSystemFileHandle?.prototype?.createSyncAccessHandle && !!scope.navigator?.storage?.getDirectory;

/** Whether the browser has no OPFS to give: an old one, or a private window that refuses it. */
const isOpfsMissing = async (scope: any): Promise<boolean> => {
  if (!hasOpfsApis(scope)) return true;
  try {
    await scope.navigator.storage.getDirectory();
    return false;
  } catch (err) {
    return !isStorageFull(err);
  }
};

export const startSqliteWasmWorker = (scope: any, options: StartSqliteWasmWorkerOptions) => {
  const cacheSize = options.statementCacheSize ?? 200;
  const fileErrors = watchFileErrors(scope);
  let sqlite3: any;
  let db: any;
  let pool: any;
  let filePath: string | undefined;
  // Insertion ordered: re-inserting on use makes the first key the least recently used.
  const statements = new Map<string, any>();

  const getStatement = (sql: string) => {
    let stmt = statements.get(sql);
    if (stmt) {
      statements.delete(sql);
      statements.set(sql, stmt);
      return stmt;
    }
    stmt = db.prepare(sql);
    statements.set(sql, stmt);
    if (statements.size > cacheSize) {
      const oldest = statements.keys().next().value as string;
      statements.get(oldest).finalize();
      statements.delete(oldest);
    }
    return stmt;
  };

  const finalizeAll = () => {
    statements.forEach((stmt) => {
      try {
        stmt.finalize();
      } catch {
        // already gone with the connection
      }
    });
    statements.clear();
  };

  const runStatement = (statement: SqlStatement): SqlRow[] => {
    const rows: SqlRow[] = [];
    const stmt = getStatement(statement.sql);
    const runs: SqlValue[][] = statement.batchParams || [statement.params || []];
    for (const params of runs) {
      try {
        if (params.length) stmt.bind(params);
        while (stmt.step()) rows.push(stmt.get({}));
      } finally {
        stmt.reset(true);
      }
    }
    return rows;
  };

  const open = async (openOptions: WorkerOpenOptions): Promise<WorkerOpenResult> => {
    const requestedPageSize = openOptions.pageSize;
    if (requestedPageSize !== undefined && !VALID_PAGE_SIZES.includes(requestedPageSize))
      throw new Error(`pageSize must be a power of two from 512 to 65536, got ${requestedPageSize}`);
    const started = performance.now();
    sqlite3 = await options.sqlite3InitModule();
    const initModuleMs = performance.now() - started;
    let attempts = 0;
    let fallbackReason: string | undefined;
    let openError: unknown;
    if (openOptions.persistent !== false) {
      // On a reload the previous page's worker can still hold the pool's access handles for a
      // moment, and the first attempt fails. Retrying for a few seconds turns what would be an
      // error on most reloads into a short wait. A second open tab keeps failing.
      const deadline = Date.now() + (openOptions.lockWaitMs ?? 3000);
      for (let attempt = 0; ; attempt++) {
        attempts = attempt + 1;
        try {
          pool = await sqlite3.installOpfsSAHPoolVfs({
            name: openOptions.vfsName || DEFAULT_VFS_NAME,
            // sqlite-wasm memoises a failed install per VFS name; without this a retry returns it.
            forceReinitIfPreviouslyFailed: attempt > 0,
          });
          filePath = '/' + openOptions.fileName;
          db = new pool.OpfsSAHPoolDb(filePath);
          fallbackReason = undefined;
          break;
        } catch (err: any) {
          pool = undefined;
          filePath = undefined;
          fallbackReason = String(err?.message || err);
          openError = err;
          // No room, or no OPFS, is not a lock about to be released: waiting does not help.
          if (Date.now() >= deadline || isStorageFull(err) || !hasOpfsApis(scope)) break;
          await new Promise((resolve) => setTimeout(resolve, Math.min(100 * 2 ** attempt, 500)));
        }
      }
    } else {
      fallbackReason = 'persistent: false';
    }
    if (!db && openError !== undefined) {
      const fallback = openOptions.memoryFallback ?? 'never';
      const missing = fallback !== 'always' && (await isOpfsMissing(scope));
      if (fallback === 'never' && missing) {
        const err = new Error(`this browser cannot store the database, it has no OPFS: ${fallbackReason}`);
        err.name = OPFS_UNSUPPORTED;
        throw err;
      }
      if (fallback === 'never' || (fallback === 'unsupported' && !missing)) throw openError;
    }
    if (!db) db = new sqlite3.oo1.DB(':memory:', 'c');
    // Before the journal mode: switching to WAL writes the file header, after which the size is
    // fixed (changing it in WAL mode takes a rewrite of the whole file, which is not done here). On
    // a database that already has pages the pragma does nothing.
    if (requestedPageSize !== undefined) db.exec(`PRAGMA page_size=${requestedPageSize}`);
    // The SAH pool VFS has no shared memory, which WAL needs unless the connection locks the file
    // exclusively. The pool is the only connection anyway, so that costs nothing, and WAL writes one
    // file per commit where a rollback journal writes two: 2.4x the awaited writes per second on
    // OPFS. locking_mode comes first: a file already in WAL mode cannot be read without it.
    if (pool) db.exec('PRAGMA locking_mode=EXCLUSIVE; PRAGMA journal_mode=WAL;');
    db.exec('PRAGMA synchronous=NORMAL; PRAGMA temp_store=MEMORY; PRAGMA cache_size=-16000;');
    const pageSize = Number(db.selectValue('PRAGMA page_size')) || 4096;
    if (pool) {
      walTruncatePages = Math.max(1, Math.floor(WAL_TRUNCATE_BYTES / pageSize));
      walPages = 0;
      takeCacheWrites();
    }
    return {
      vfs: pool ? 'opfs-sahpool' : 'memory',
      sqliteVersion: sqlite3.version.libVersion,
      fallbackReason,
      pageSize,
      timings: { initModuleMs, openMs: performance.now() - started - initModuleMs, attempts },
    };
  };

  /*
   * The pool has no shared memory, so the WAL index lives in this connection's memory only: every
   * open rebuilds it by reading the whole WAL. A checkpoint copies the WAL back into the database
   * but leaves its frames in place until the next write starts it over, and a page that goes away
   * (a reload) never closes the database, which would delete the WAL. One large write therefore
   * left hundreds of MB to read on the next open: 7 s for 400 MB. So once enough pages have gone
   * into the WAL, and no transaction is open, it is checkpointed and truncated. The automatic
   * checkpoint has usually copied those pages already, so that is mostly the truncation (~1 ms).
   */
  let walTruncatePages = 0;
  let walPages = 0;

  /** Pages written out since the last call. */
  const takeCacheWrites = (): number => {
    const { capi, wasm } = sqlite3;
    const stack = wasm.pstack.pointer;
    try {
      const out = wasm.pstack.alloc(8);
      const op = capi.SQLITE_DBSTATUS_CACHE_WRITE ?? DBSTATUS_CACHE_WRITE;
      if (capi.sqlite3_db_status(db.pointer, op, out, out + 4, 1) !== 0) return 0;
      return wasm.peek32(out);
    } finally {
      wasm.pstack.restore(stack);
    }
  };

  const truncateWalIfLarge = () => {
    if (!pool || !walTruncatePages) return;
    walPages += takeCacheWrites();
    if (walPages < walTruncatePages || !sqlite3.capi.sqlite3_get_autocommit(db.pointer)) return;
    walPages = 0;
    try {
      db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    } catch {
      // Tried again after the next writes.
    }
  };

  const execute = (stmts: SqlStatement[], transaction?: boolean): SqlRow[][] => {
    if (!db) throw new Error('database is not open');
    if (!transaction) {
      const results = stmts.map(runStatement);
      truncateWalIfLarge();
      return results;
    }
    db.exec('BEGIN IMMEDIATE');
    let results: SqlRow[][];
    try {
      results = stmts.map(runStatement);
      db.exec('COMMIT');
    } catch (err) {
      try {
        db.exec('ROLLBACK');
      } catch {
        // the error may already have rolled the transaction back
      }
      throw err;
    }
    truncateWalIfLarge();
    return results;
  };

  /** The other tabs this worker answers, when its tab holds the database for several. */
  let control: BroadcastChannel | undefined;
  const tabs = new Map<string, BroadcastChannel>();

  const stopServing = () => {
    control?.close();
    control = undefined;
    tabs.forEach((channel) => channel.close());
    tabs.clear();
  };

  const close = () => {
    stopServing();
    finalizeAll();
    if (db) db.close();
    db = undefined;
  };

  const serve = ({ channel: name, tab: leader }: { channel: string; tab: string }, info: WorkerOpenResult) => {
    control = new BroadcastChannel(name);
    control.onmessage = (event: MessageEvent<TabMessage>) => {
      const message = event.data;
      if (message?.type !== 'connect') return;
      let channel = tabs.get(message.tab);
      if (!channel) {
        // Kept for the tab's lifetime: replacing it could drop a request already posted to it.
        const tabChannel = new BroadcastChannel(`${name}:tab:${message.tab}`);
        tabChannel.onmessage = (e: MessageEvent<WorkerRequest>) => {
          const request = e.data;
          if (request?.type === 'close') {
            // That tab is done; the database stays open. After the requests it sent before.
            enqueue(
              request,
              (response) => {
                tabChannel.postMessage(response);
                tabChannel.close();
                tabs.delete(message.tab);
              },
              async () => null
            );
          } else if (request?.type === 'execute') {
            enqueue(request, (response) => tabChannel.postMessage(response));
          } else if (request) {
            tabChannel.postMessage(
              failure(request.id, new Error(`${request.type} is for the tab holding the database`))
            );
          }
        };
        tabs.set(message.tab, tabChannel);
        channel = tabChannel;
      }
      channel.postMessage({ type: 'ready', leader, info } satisfies TabMessage);
    };
  };

  const handle = async (request: WorkerRequest) => {
    switch (request.type) {
      case 'open': {
        const info = await open(request.options);
        if (request.options.serve) serve(request.options.serve, info);
        return info;
      }
      case 'execute':
        return execute(request.statements, request.options?.transaction);
      case 'close':
        close();
        return null;
      case 'destroy':
        close();
        if (pool && filePath) pool.unlink(filePath);
        return null;
    }
  };

  const failure = (id: number, err: any): WorkerResponse => {
    // sqlite-wasm's SQLite3Error; extended, as oo1 turns extended result codes on
    const resultCode: number | undefined = typeof err?.resultCode === 'number' ? err.resultCode : undefined;
    // Only on an error a file operation can cause: a checkpoint may have failed in the same request unnoticed.
    const cause =
      resultCode !== undefined && FILE_ERROR_CODES.includes(resultCode & 0xff) ? fileErrors.first() : undefined;
    return {
      id,
      ok: false,
      error: {
        name: err?.name || 'Error',
        message: String(err?.message || err),
        ...(resultCode === undefined ? {} : { resultCode }),
        ...(cause ? { cause } : {}),
      },
    };
  };

  // One request at a time, in arrival order, whichever tab sent it. Every handler but `open` is
  // synchronous, so this only matters while the module initialises — but the driver contract
  // promises it unconditionally.
  let chain: Promise<void> = Promise.resolve();
  const enqueue = (
    request: WorkerRequest,
    reply: (response: WorkerResponse) => void,
    run: (request: WorkerRequest) => Promise<unknown> = handle
  ) => {
    chain = chain.then(async () => {
      const started = performance.now();
      fileErrors.clear();
      let response: WorkerResponse;
      try {
        const result = (await run(request)) as any;
        response = { id: request.id, ok: true, result, workerMs: performance.now() - started };
      } catch (err: any) {
        response = failure(request.id, err);
      }
      try {
        reply(response);
      } catch {
        // The tab's channel closed (the database did, or the tab left): nobody waits for this answer,
        // and a throw here would stop every request after it.
      }
    });
  };
  scope.onmessage = (event: MessageEvent<WorkerRequest>) => enqueue(event.data, (r) => scope.postMessage(r));
};
