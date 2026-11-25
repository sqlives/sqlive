import type { ExecuteOptions, SqlRow, SqlStatement } from '../types';

/** Messages between WorkerSqlDriver (main thread) and startSqliteWasmWorker (inside the worker). */

export type WorkerOpenOptions = {
  /** File name inside the VFS. */
  fileName: string;
  /** Keep the database in OPFS. False, or OPFS unavailable, gives an in-memory database. */
  persistent?: boolean;
  /** Name of the OPFS SAH pool VFS. One per app; tabs of the same origin share it. */
  vfsName?: string;
  /** How long to keep retrying while another worker holds the pool (a reload). Default 3000. */
  lockWaitMs?: number;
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
  /** Why the database ended up in memory when persistence was asked for. */
  fallbackReason?: string;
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
  | { id: number; ok: false; error: { name: string; message: string } };
