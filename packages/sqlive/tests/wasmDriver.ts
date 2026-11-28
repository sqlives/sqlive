import sqlite3InitModule from '@sqlite.org/sqlite-wasm';
import type { ExecuteOptions, SqlDriver, SqlRow, SqlStatement } from '../src';

let module: Promise<any> | undefined;

/**
 * The browser's SQLite build, run in memory under Node: for tests that depend on what that build
 * was compiled with (FTS5, its tokenizers), which `node:sqlite` cannot vouch for.
 */
export class WasmMemoryDriver implements SqlDriver {
  readonly name = 'wasm:memory';
  private chain: Promise<unknown> = Promise.resolve();

  private constructor(private readonly db: any) {}

  static async open(): Promise<WasmMemoryDriver> {
    // Quiet: the module logs its build details on start.
    const init = sqlite3InitModule as unknown as (options: object) => Promise<any>;
    const sqlite3 = await (module ??= init({ print: () => undefined, printErr: () => undefined }));
    return new WasmMemoryDriver(new sqlite3.oo1.DB(':memory:'));
  }

  private run(statement: SqlStatement): SqlRow[] {
    const rows: SqlRow[] = [];
    const stmt = this.db.prepare(statement.sql);
    try {
      for (const params of statement.batchParams || [statement.params || []]) {
        if (params.length) stmt.bind(params);
        while (stmt.step()) rows.push(stmt.get({}));
        stmt.reset(true);
      }
    } finally {
      stmt.finalize();
    }
    return rows;
  }

  execute(statements: SqlStatement[], options?: ExecuteOptions): Promise<SqlRow[][]> {
    const call = this.chain.then(() => {
      if (!options?.transaction) return statements.map((s) => this.run(s));
      this.db.exec('BEGIN IMMEDIATE');
      try {
        const results = statements.map((s) => this.run(s));
        this.db.exec('COMMIT');
        return results;
      } catch (err) {
        this.db.exec('ROLLBACK');
        throw err;
      }
    });
    this.chain = call.catch(() => undefined);
    return call;
  }

  async close() {
    this.db.close();
  }

  async destroy() {
    this.db.close();
  }
}
