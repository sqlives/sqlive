import type { ExecuteOptions, SqlDriver, SqlRow, SqlStatement, SqlValue } from '@sqlive/core';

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
   * Sync mode only: once SQLite work has held the JS thread this long (ms) without a break, the
   * driver hands the thread back (one macrotask) before the next statement or row, so frames and
   * touches get through a bulk write or a long run of calls. A transaction stays open across the
   * break, and later calls still wait for it. One statement cannot be split: a single slow query
   * still holds the thread for as long as it runs. `false` never yields. Default `8`.
   */
  yieldAfterMs?: number | false;
  /**
   * Sets `journal_mode=WAL` and `synchronous=NORMAL` when the driver opens: writes commit without
   * an fsync each, and reads do not wait for them. Default `true`.
   */
  wal?: boolean;
};

const now: () => number =
  typeof performance !== 'undefined' && performance.now ? () => performance.now() : () => Date.now();
const macrotask = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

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
  /** Number of times sync mode handed the JS thread back (for benches and tests). */
  yields = 0;
  private readonly sync: boolean;
  private readonly budget: number;
  private chain: Promise<unknown>;
  private readonly statements = new Map<string, OpSqliteStatement>();
  /**
   * When the current slice of JS-thread work began. A slice ends at the first macrotask after it
   * started: one is queued when it starts, and clears `sliceOpen` when it runs. So a chain of calls
   * joined only by microtasks counts as one slice, and a call that comes after the thread was free
   * starts a new one without waiting.
   */
  private sliceStart = 0;
  private sliceOpen = false;

  constructor(
    private readonly db: OpSqliteDatabase,
    options: OpSqliteDriverOptions = {}
  ) {
    this.sync = !!options.sync;
    this.budget = options.yieldAfterMs === false ? Infinity : (options.yieldAfterMs ?? 8);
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

  /** Opens a slice if none is open; true when the open one has used up its budget. */
  private overBudget(): boolean {
    if (!this.sliceOpen) {
      this.sliceOpen = true;
      this.sliceStart = now();
      setTimeout(() => (this.sliceOpen = false), 0);
      return false;
    }
    return now() - this.sliceStart >= this.budget;
  }

  private async pause() {
    this.yields++;
    // The macrotask queued when the slice opened runs first and closes it; the next check opens a new one.
    await macrotask();
  }

  private async runSync(statements: SqlStatement[], options?: ExecuteOptions): Promise<SqlRow[][]> {
    const yields = this.budget !== Infinity;
    const runAll = async () => {
      const results: SqlRow[][] = [];
      for (const statement of statements) {
        if (yields && results.length && this.overBudget()) await this.pause();
        const rows: SqlRow[] = [];
        results.push(rows);
        if (!statement.batchParams) {
          appendRows(rows, this.db.executeSync(statement.sql, statement.params || []).rows);
          continue;
        }
        const prepared = this.prepare(statement.sql);
        const batch = statement.batchParams;
        for (let i = 0; i < batch.length; i++) {
          // Checked every 64 rows: reading the clock per row would cost more than a row of a bulk insert.
          if (yields && i && (i & 63) === 0 && this.overBudget()) await this.pause();
          prepared.bindSync(batch[i]);
          appendRows(rows, prepared.executeSync().rows);
        }
      }
      return results;
    };
    // A call that follows a long one gives the thread back before it starts, not inside its transaction.
    if (yields && this.overBudget()) await this.pause();
    if (!options?.transaction) return runAll();
    this.db.executeSync('BEGIN IMMEDIATE');
    try {
      const results = await runAll();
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
 * op-sqlite hands a blob back as an `ArrayBuffer` (or, in its Node build, a `Buffer`); SQLive's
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
