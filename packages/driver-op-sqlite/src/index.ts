import type { ExecuteOptions, SqlDriver, SqlRow, SqlStatement, SqlValue } from 'sqlive';

const MAX_STATEMENTS = 200;

type OpSqliteResult = { rows: Record<string, unknown>[] };

type OpSqliteStatement = {
  bindSync(params: SqlValue[]): void;
  executeSync(): OpSqliteResult;
};

/**
 * The part of an op-sqlite database (`DB`, from `open()`) the driver uses. The app opens the
 * database itself, so the backend (SQLite, SQLCipher), the file location and the key are its own.
 */
export type OpSqliteDatabase = {
  execute(query: string, params?: SqlValue[]): Promise<OpSqliteResult>;
  executeSync(query: string, params?: SqlValue[]): OpSqliteResult;
  prepareStatement(query: string): OpSqliteStatement;
  close(): void;
  delete(): void;
};

export type OpSqliteDriverOptions = {
  /**
   * Runs each call on the JS thread with op-sqlite's synchronous API. A call then costs no thread
   * hop per statement and reuses prepared statements, so a write commits sooner; but the JS thread
   * waits for SQLite while the call runs, which a large bulk write or a slow query makes visible.
   * Default `false`: every statement goes to op-sqlite's database thread, and the JS thread stays
   * free while it runs.
   */
  sync?: boolean;
  /**
   * Sets `journal_mode=WAL` and `synchronous=NORMAL` when the driver opens: writes commit without
   * an fsync each, and reads do not wait for them. Default `true`.
   */
  wal?: boolean;
};

/**
 * Driver for React Native over [op-sqlite](https://github.com/OP-Engineering/op-sqlite):
 *
 *     import { open } from '@op-engineering/op-sqlite';
 *     const driver = new OpSqliteDriver(open({ name: 'app.db' }));
 *
 * Calls run one at a time, in call order, on the one connection: each waits for the one before.
 */
export class OpSqliteDriver implements SqlDriver {
  readonly name: string;
  private readonly sync: boolean;
  private chain: Promise<unknown>;
  private readonly statements = new Map<string, OpSqliteStatement>();

  constructor(
    private readonly db: OpSqliteDatabase,
    options: OpSqliteDriverOptions = {}
  ) {
    this.sync = !!options.sync;
    this.name = this.sync ? 'op-sqlite:sync' : 'op-sqlite';
    // A database that cannot change its journal mode (read-only, in memory) keeps the one it has.
    this.chain =
      options.wal === false
        ? Promise.resolve()
        : db
            .execute('PRAGMA journal_mode=WAL')
            .then(() => db.execute('PRAGMA synchronous=NORMAL'))
            .catch(() => undefined);
  }

  execute(statements: SqlStatement[], options?: ExecuteOptions): Promise<SqlRow[][]> {
    const run = this.chain.then(() =>
      this.sync ? this.runSync(statements, options) : this.runAsync(statements, options)
    );
    this.chain = run.catch(() => undefined);
    return run;
  }

  private async runAsync(statements: SqlStatement[], options?: ExecuteOptions): Promise<SqlRow[][]> {
    const runAll = async () => {
      const results: SqlRow[][] = [];
      for (const statement of statements) {
        const rows: SqlRow[] = [];
        for (const params of statement.batchParams || [statement.params || []]) {
          appendRows(rows, (await this.db.execute(statement.sql, params)).rows);
        }
        results.push(rows);
      }
      return results;
    };
    if (!options?.transaction) return runAll();
    await this.db.execute('BEGIN IMMEDIATE');
    try {
      const results = await runAll();
      await this.db.execute('COMMIT');
      return results;
    } catch (err) {
      // SQLite may have rolled back on its own already (a full disk does); the first error is the one to report.
      await this.db.execute('ROLLBACK').catch(() => undefined);
      throw err;
    }
  }

  private runSync(statements: SqlStatement[], options?: ExecuteOptions): SqlRow[][] {
    const runAll = () =>
      statements.map((statement) => {
        const rows: SqlRow[] = [];
        if (!statement.batchParams) {
          appendRows(rows, this.db.executeSync(statement.sql, statement.params || []).rows);
          return rows;
        }
        const prepared = this.prepare(statement.sql);
        for (const params of statement.batchParams) {
          prepared.bindSync(params);
          appendRows(rows, prepared.executeSync().rows);
        }
        return rows;
      });
    if (!options?.transaction) return runAll();
    this.db.executeSync('BEGIN IMMEDIATE');
    try {
      const results = runAll();
      this.db.executeSync('COMMIT');
      return results;
    } catch (err) {
      try {
        this.db.executeSync('ROLLBACK');
      } catch {
        // As in runAsync: already rolled back.
      }
      throw err;
    }
  }

  /** Prepared statements for `batchParams`, least recently used first; sync mode only. */
  private prepare(sql: string): OpSqliteStatement {
    let stmt = this.statements.get(sql);
    if (stmt) {
      this.statements.delete(sql);
      this.statements.set(sql, stmt);
      return stmt;
    }
    stmt = this.db.prepareStatement(sql);
    this.statements.set(sql, stmt);
    if (this.statements.size > MAX_STATEMENTS) this.statements.delete(this.statements.keys().next().value!);
    return stmt;
  }

  async close() {
    await this.chain;
    this.statements.clear();
    this.db.close();
  }

  async destroy() {
    await this.chain;
    this.statements.clear();
    this.db.close();
    this.db.delete();
  }
}

/**
 * op-sqlite hands a blob back as an `ArrayBuffer` (or, in its Node build, a `Buffer`); sqlive's
 * contract is a plain `Uint8Array`. Rows are op-sqlite's own objects, so they are fixed in place.
 */
function appendRows(into: SqlRow[], rows: Record<string, unknown>[]) {
  for (const row of rows) {
    for (const key in row) {
      const value = row[key];
      if (value === null || typeof value !== 'object') continue;
      if (value instanceof ArrayBuffer) row[key] = new Uint8Array(value);
      else if (ArrayBuffer.isView(value) && value.constructor !== Uint8Array) {
        row[key] = new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
      }
    }
    into.push(row);
  }
}
