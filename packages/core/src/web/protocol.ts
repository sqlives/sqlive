import type { ExecuteOptions, SqlRow, SqlStatement } from '../types';
import type { FileError } from './fileErrors';

/** Messages between WorkerSqlDriver (main thread) and startSqliteWasmWorker (inside the worker). */

export type WorkerOpenOptions = {
  /** File name inside the VFS. */
  fileName: string;
  /** Keep the database in OPFS (default). False gives an in-memory database. */
  persistent?: boolean;
  /** Name of the OPFS SAH pool VFS. One per app; tabs of the same origin share it. */
  vfsName?: string;
  /**
   * When to open in memory because the database cannot be opened in OPFS. Writes then succeed and
   * are gone on the next reload, so it has to be asked for:
   * - `never` (default): the open rejects. Where the browser has no OPFS to give, with an error
   *   `isOpfsUnsupported` tells apart.
   * - `unsupported`: only where the browser has no OPFS to give. Any other failure rejects.
   * - `always`: whatever the reason, a full disk included.
   */
  memoryFallback?: 'never' | 'unsupported' | 'always';
  /** How long to keep retrying while another worker holds the pool (a reload). Default 3000. */
  lockWaitMs?: number;
  /**
   * Page size, in bytes, of a database created by this open: a power of two from 512 to 65536.
   * Default the build's: 8192 in `@sqlite.org/sqlite-wasm`. A database that already exists keeps the size it was made with, which
   * `pageSize` in the open result tells.
   */
  pageSize?: number;
  /**
   * Set by the multi-tab driver of the tab that holds the database: the worker also answers the
   * other tabs, on BroadcastChannels named after `channel` (see {@link TabMessage}).
   */
  serve?: { channel: string; tab: string };
};

/**
 * Between tabs of one database, on the BroadcastChannel `<channel>`:
 * - `connect`: a tab asks the worker of the tab holding the database to answer it. The worker
 *   replies `ready` on `<channel>:tab:<tab>`, and from then on takes WorkerRequests on that channel
 *   and posts the WorkerResponses back on it.
 * - `leader`: a tab now holds the database; every other tab connects to it.
 *
 * Changes are published on `<channel>:changes` as `{ from, changes }`.
 */
export type TabMessage =
  | { type: 'connect'; tab: string }
  | { type: 'leader'; tab: string }
  | { type: 'ready'; leader: string; info: WorkerOpenResult };

export type WorkerOpenResult = {
  /** `opfs-sahpool` or `memory`. */
  vfs: string;
  sqliteVersion: string;
  /** Why the database is in memory. */
  fallbackReason?: string;
  /** Page size of the database, in bytes: differs from the `pageSize` asked for when the file already existed. */
  pageSize: number;
  /** Where open spent its time, in ms: loading sqlite-wasm, then installing the VFS and opening. */
  timings?: { initModuleMs: number; openMs: number; attempts: number };
};

export type WorkerRequest =
  | { id: number; type: 'open'; options: WorkerOpenOptions }
  | { id: number; type: 'execute'; statements: SqlStatement[]; options?: ExecuteOptions }
  | { id: number; type: 'close' }
  | { id: number; type: 'destroy' };

export type WorkerResponse =
  | { id: number; ok: true; result: WorkerOpenResult | SqlRow[][] | null; workerMs?: number }
  | { id: number; ok: false; error: WorkerError };

/**
 * An error, as it crosses from the worker. `resultCode`: SQLite's extended result code, when SQLite
 * raised it. `cause`: what the browser said, when SQLite failed because a file operation did.
 */
export type WorkerError = { name: string; message: string; resultCode?: number; cause?: FileError };

/** The error the worker sent, as an `Error` again: its name, SQLite's code for `sqliteErrorCode`, and its cause. */
export const workerError = ({ name, message, resultCode, cause }: WorkerError): Error =>
  Object.assign(
    new Error(message),
    { name },
    resultCode === undefined ? {} : { resultCode },
    cause ? { cause: workerError(cause) } : {}
  );
