import { DatabaseSync } from 'node:sqlite';
import type { ExecuteOptions, SqlDriver, SqlRow, SqlStatement } from '../types';

export type NodeSqliteDriverOptions = {
  /** A file path, or `:memory:` (the default). */
  filename?: string;
};

/**
 * Driver over Node's built-in `node:sqlite` (Node 22.13+): tests, scripts, Electron's main process.
 *
 * `node:sqlite` is synchronous. Each call is pushed onto a promise chain so it behaves like the worker driver: asynchronous, one
 * call at a time, in call order.
 */
export class NodeSqliteDriver implements SqlDriver {
  readonly name = 'node:sqlite';
  private db: DatabaseSync;
  private chain: Promise<unknown> = Promise.resolve();
  /** Every execute call, for tests that count round trips. */
  calls: { statements: number; transaction: boolean }[] = [];
  /** Throw from the next statement whose SQL contains this text. */
  failOn?: string;

  private readonly filename: string;

  constructor(options: NodeSqliteDriverOptions = {}) {
    this.filename = options.filename || ':memory:';
    this.db = new DatabaseSync(this.filename);
    if (this.filename !== ':memory:') this.db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL');
  }

  private runStatement(statement: SqlStatement): SqlRow[] {
    if (this.failOn && statement.sql.includes(this.failOn)) throw new Error(`forced failure: ${this.failOn}`);
    const stmt = this.db.prepare(statement.sql);
    const rows: SqlRow[] = [];
    for (const params of statement.batchParams || [statement.params || []]) {
      for (const row of stmt.all(...(params as any[]))) rows.push({ ...row });
    }
    return rows;
  }

  execute(statements: SqlStatement[], options?: ExecuteOptions): Promise<SqlRow[][]> {
    const run = this.chain.then(async () => {
      this.calls.push({ statements: statements.length, transaction: !!options?.transaction });
      if (!options?.transaction) return statements.map((s) => this.runStatement(s));
      this.db.exec('BEGIN IMMEDIATE');
      try {
        const results = statements.map((s) => this.runStatement(s));
        this.db.exec('COMMIT');
        return results;
      } catch (err) {
        this.db.exec('ROLLBACK');
        throw err;
      }
    });
    this.chain = run.catch(() => undefined);
    return run;
  }

  async close() {
    this.db.close();
  }

  async destroy() {
    this.db.close();
    if (this.filename === ':memory:') return;
    const { rm } = await import('node:fs/promises');
    await Promise.all(['', '-wal', '-shm'].map((suffix) => rm(this.filename + suffix, { force: true })));
  }
}
