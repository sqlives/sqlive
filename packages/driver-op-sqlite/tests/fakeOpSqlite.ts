import { DatabaseSync } from 'node:sqlite';
import type { StatementSync } from 'node:sqlite';
import type { SqlValue } from '@sqlive/core';
import type { OpSqliteDatabase } from '../src';

/**
 * op-sqlite's JS surface over `node:sqlite`, as its native build behaves: `execute` runs on a
 * database thread of its own (here: a later macrotask, one at a time), blobs come back as
 * `ArrayBuffer`, rows are plain objects, and errors carry SQLite's message.
 */
export class FakeOpSqlite implements OpSqliteDatabase {
  private db = new DatabaseSync(':memory:');
  private thread: Promise<unknown> = Promise.resolve();
  closed = false;
  deleted = false;
  /** Statements run, by API: how many crossings to the database thread a call cost. */
  counts = { execute: 0, executeSync: 0, prepared: 0 };

  private run(stmt: StatementSync, params: SqlValue[]) {
    if (this.closed) throw new Error('[op-sqlite] database is closed');
    try {
      return { rows: stmt.all(...(params as any[])).map(toOpRow) };
    } catch (err) {
      throw new Error(`[op-sqlite] SQL execution error: ${(err as Error).message}`);
    }
  }

  private prepareOrThrow(sql: string) {
    if (this.closed) throw new Error('[op-sqlite] database is closed');
    try {
      return this.db.prepare(sql);
    } catch (err) {
      throw new Error(`[op-sqlite] SQL execution error: ${(err as Error).message}`);
    }
  }

  execute(query: string, params: SqlValue[] = []) {
    this.counts.execute++;
    const result = this.thread.then(
      () =>
        new Promise<ReturnType<FakeOpSqlite['run']>>((resolve, reject) => {
          setImmediate(() => {
            try {
              resolve(this.run(this.prepareOrThrow(query), params));
            } catch (err) {
              reject(err);
            }
          });
        })
    );
    this.thread = result.catch(() => undefined);
    return result;
  }

  executeSync(query: string, params: SqlValue[] = []) {
    this.counts.executeSync++;
    return this.run(this.prepareOrThrow(query), params);
  }

  prepareStatement(query: string) {
    const stmt = this.prepareOrThrow(query);
    let bound: SqlValue[] = [];
    return {
      bindSync: (params: SqlValue[]) => {
        bound = params;
      },
      executeSync: () => {
        this.counts.prepared++;
        return this.run(stmt, bound);
      },
    };
  }

  close() {
    this.closed = true;
    this.db.close();
  }

  delete() {
    if (!this.closed) throw new Error('[op-sqlite] close the database before deleting it');
    this.deleted = true;
  }
}

function toOpRow(row: Record<string, unknown>) {
  const out: Record<string, unknown> = {};
  for (const key in row) {
    const value = row[key];
    out[key] = value instanceof Uint8Array ? value.slice().buffer : value;
  }
  return out;
}
