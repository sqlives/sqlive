import type { SqlRow, SqlStatement, SqlValue } from '../types';
import type { WorkerOpenOptions, WorkerOpenResult, WorkerRequest, WorkerResponse } from './protocol';

/**
 * Worker side of the web driver. Call it from the app's own worker file, handing in sqlite-wasm's
 * init function:
 *
 *     import sqlite3InitModule from '@sqlite.org/sqlite-wasm';
 *     import { startSqliteWasmWorker } from 'sqlive/wasm/worker';
 *     startSqliteWasmWorker(self, { sqlite3InitModule });
 *
 * The init function is injected rather than imported so this package carries no dependency on
 * sqlite-wasm, and the app decides which build of it to ship.
 *
 * Storage is the OPFS "SAH pool" VFS. Unlike the default OPFS VFS it needs no COOP/COEP headers and
 * works on Safari 16.4+, at the price of one connection per origin: a second tab cannot open the
 * pool while the first holds it, and falls back to an in-memory database (reported in the open
 * result).
 */

type Sqlite3InitModule = () => Promise<any>;

export type StartSqliteWasmWorkerOptions = {
  sqlite3InitModule: Sqlite3InitModule;
  /** Prepared statements kept per connection. */
  statementCacheSize?: number;
};

const DEFAULT_VFS_NAME = 'sqlive';

export const startSqliteWasmWorker = (scope: any, options: StartSqliteWasmWorkerOptions) => {
  const cacheSize = options.statementCacheSize ?? 200;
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
    const started = performance.now();
    sqlite3 = await options.sqlite3InitModule();
    const initModuleMs = performance.now() - started;
    let attempts = 0;
    let fallbackReason: string | undefined;
    if (openOptions.persistent !== false) {
      // On a reload the previous page's worker can still hold the pool's access handles for a
      // moment, and the first attempt fails. Retrying for a few seconds turns what would be a silent
      // fall back to memory on most reloads into a short wait. A second open tab keeps failing and
      // still falls back.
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
          if (Date.now() >= deadline) break;
          await new Promise((resolve) => setTimeout(resolve, Math.min(100 * 2 ** attempt, 500)));
        }
      }
    } else {
      fallbackReason = 'persistent: false';
    }
    if (!db) db = new sqlite3.oo1.DB(':memory:', 'c');
    // The SAH pool VFS has no shared memory, which WAL needs unless the connection locks the file
    // exclusively. The pool is the only connection anyway, so that costs nothing, and WAL writes one
    // file per commit where a rollback journal writes two: 2.4x the awaited writes per second on
    // OPFS. locking_mode comes first: a file already in WAL mode cannot be read without it.
    if (pool) db.exec('PRAGMA locking_mode=EXCLUSIVE; PRAGMA journal_mode=WAL;');
    db.exec('PRAGMA synchronous=NORMAL; PRAGMA temp_store=MEMORY; PRAGMA cache_size=-16000;');
    return {
      vfs: pool ? 'opfs-sahpool' : 'memory',
      sqliteVersion: sqlite3.version.libVersion,
      fallbackReason,
      timings: { initModuleMs, openMs: performance.now() - started - initModuleMs, attempts },
    };
  };

  const execute = (stmts: SqlStatement[], transaction?: boolean): SqlRow[][] => {
    if (!db) throw new Error('database is not open');
    if (!transaction) return stmts.map(runStatement);
    db.exec('BEGIN IMMEDIATE');
    try {
      const results = stmts.map(runStatement);
      db.exec('COMMIT');
      return results;
    } catch (err) {
      try {
        db.exec('ROLLBACK');
      } catch {
        // the error may already have rolled the transaction back
      }
      throw err;
    }
  };

  const close = () => {
    finalizeAll();
    if (db) db.close();
    db = undefined;
  };

  const handle = async (request: WorkerRequest) => {
    switch (request.type) {
      case 'open':
        return open(request.options);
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

  // One request at a time, in arrival order. Every handler but `open` is synchronous, so this only
  // matters while the module initialises — but the driver contract promises it unconditionally.
  let chain: Promise<void> = Promise.resolve();
  scope.onmessage = (event: MessageEvent<WorkerRequest>) => {
    const request = event.data;
    chain = chain.then(async () => {
      const started = performance.now();
      let response: WorkerResponse;
      try {
        const result = (await handle(request)) as any;
        response = { id: request.id, ok: true, result, workerMs: performance.now() - started };
      } catch (err: any) {
        response = {
          id: request.id,
          ok: false,
          error: { name: err?.name || 'Error', message: String(err?.message || err) },
        };
      }
      scope.postMessage(response);
    });
  };
};
