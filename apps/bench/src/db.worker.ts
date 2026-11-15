import sqlite3InitModule from '@sqlite.org/sqlite-wasm';
import { startSqliteWasmWorker } from 'sqlive/wasm/worker';

startSqliteWasmWorker(self, { sqlite3InitModule });
