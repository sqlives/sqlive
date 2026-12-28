/**
 * The worker entry. An app's worker file is one line:
 *
 *     import '@sqlive/core/web/worker';
 *
 * and the page starts it with `new Worker(new URL('./db.worker.ts', import.meta.url), { type: 'module' })`.
 */
import sqlite3InitModule from '@sqlite.org/sqlite-wasm';
import { startSqliteWasmWorker } from './runtime';

startSqliteWasmWorker(self, { sqlite3InitModule });
