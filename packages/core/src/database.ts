import { SqlCollection } from './collection';
import type { CollectionHost, WriteOp } from './collection';
import { quoteIdent, TableDef } from './schema';
import { createEmptyStats } from './types';
import type { ChangeMap, SqlDBStats, SqlDriver, SqlDriverGetter, SqlJsonSchema, SqlRow, SqlStatement } from './types';

export type SqlDBOptions = {
  driverGetter: SqlDriverGetter;
  /** One table per entry. */
  schemas: Record<string, SqlJsonSchema>;
  /** Most write calls folded into one transaction. */
  maxOpsPerTransaction?: number;
};

type QueuedOp = WriteOp & { resolve: (value: any) => void; reject: (err: any) => void };

const META_TABLE = quoteIdent('_sqlive_meta');

/**
 * The SQLite database: one table per collection, one driver, one write queue.
 *
 * **Writes are group committed.** Every write call becomes an op on a queue. While a transaction is
 * in flight, new ops wait; when it commits, everything that queued up behind it goes into the next
 * transaction together. Under a quiet load that is one op per transaction and no added latency;
 * under a burst — a socket replay, many customers writing at once — hundreds of calls share one
 * commit and one round trip, without any caller batching on purpose.
 *
 * Ops in a transaction succeed or fail together at the SQL level, which would let one bad write
 * fail its neighbours. So a failed group is retried one op per transaction, and only the op that
 * fails on its own is rejected.
 *
 * After a commit, each collection's live queries get one change set for the whole transaction.
 *
 * A table whose layout differs from the schema (see {@link TableDef.signature}) is dropped and
 * rebuilt on init. That is right for a cache of server data and wrong for anything else; real
 * migrations are a plugin's job.
 */
export class SqlDB {
  private driver?: SqlDriver;
  private readonly collections = new Map<string, SqlCollection<any>>();
  private readonly queue: QueuedOp[] = [];
  private flushing = false;
  private flushScheduled = false;
  private readonly maxOps: number;
  readonly stats: SqlDBStats = createEmptyStats();
  private readonly host: CollectionHost;

  constructor(private readonly options: SqlDBOptions) {
    this.maxOps = options.maxOpsPerTransaction || 1000;
    this.host = {
      read: (statement) => this.read(statement),
      write: (op) => this.write(op),
      stats: this.stats,
    };
  }

  get driverName(): string {
    return this.driver?.name || 'closed';
  }

  getDriver(): SqlDriver {
    if (!this.driver) throw new Error('SqlDB is not initialised');
    return this.driver;
  }

  async init(): Promise<SqlDB> {
    const driver = await this.options.driverGetter();
    const defs = Object.keys(this.options.schemas).map((name) => new TableDef(name, this.options.schemas[name]));
    const [, stored] = await driver.execute([
      { sql: `CREATE TABLE IF NOT EXISTS ${META_TABLE} (name TEXT PRIMARY KEY, signature TEXT NOT NULL)` },
      { sql: `SELECT name, signature FROM ${META_TABLE}` },
    ]);
    const signatures = new Map(stored.map((row) => [String(row.name), String(row.signature)]));
    const statements: SqlStatement[] = [];
    defs.forEach((def) => {
      const signature = def.signature();
      if (signatures.get(def.name) !== signature) {
        statements.push(...def.dropStatements());
        statements.push({
          sql: `INSERT OR REPLACE INTO ${META_TABLE} (name, signature) VALUES (?, ?)`,
          params: [def.name, signature],
        });
      }
      statements.push(...def.createStatements());
    });
    await driver.execute(statements, { transaction: true });
    this.driver = driver;
    defs.forEach((def) => this.collections.set(def.name, new SqlCollection(this.host, def)));
    return this;
  }

  haveCollection(collection: string): boolean {
    return this.collections.has(collection);
  }

  getCollection<DocType>(collection: string): SqlCollection<DocType> {
    const found = this.collections.get(collection);
    if (!found) throw new Error(`SqlDB: unknown collection ${collection}`);
    return found;
  }

  /** Closes the database and deletes its file. */
  async drop(): Promise<void> {
    await this.drain();
    if (this.driver) await this.driver.destroy();
    this.driver = undefined;
  }

  async destroy(): Promise<void> {
    await this.drain();
    if (this.driver) await this.driver.close();
    this.driver = undefined;
  }

  resetStats() {
    const liveQueries = this.stats.liveQueries;
    Object.assign(this.stats, createEmptyStats(), { liveQueries });
  }

  // ------------------------------------------------------------------ internals

  private async read(statement: SqlStatement): Promise<SqlRow[]> {
    const [rows] = await this.getDriver().execute([statement]);
    return rows;
  }

  private write<T>(op: WriteOp): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      this.queue.push({ ...op, resolve, reject });
      this.scheduleFlush();
    });
  }

  private scheduleFlush() {
    if (this.flushing || this.flushScheduled) return;
    this.flushScheduled = true;
    // A microtask, so writes issued in the same tick (a loop, a Promise.all) start out together.
    queueMicrotask(() => {
      this.flushScheduled = false;
      this.flush();
    });
  }

  private async flush() {
    if (this.flushing) return;
    this.flushing = true;
    try {
      while (this.queue.length) {
        const batch = this.queue.splice(0, this.maxOps);
        await this.runBatch(batch);
      }
    } finally {
      this.flushing = false;
    }
  }

  /** Resolves once every queued write has been attempted. */
  private async drain() {
    while (this.queue.length || this.flushing) {
      await new Promise((resolve) => setTimeout(resolve, 0));
      if (!this.flushing && this.queue.length) this.scheduleFlush();
    }
  }

  private async runBatch(batch: QueuedOp[]): Promise<void> {
    const statements: SqlStatement[] = [];
    batch.forEach((op) => statements.push(...op.statements));
    const started = performance.now();
    let results: SqlRow[][];
    try {
      results = await this.getDriver().execute(statements, { transaction: true });
    } catch (err) {
      if (batch.length === 1) {
        batch[0].reject(err);
        return;
      }
      // Isolate the op that broke the group: every other op commits on its own.
      for (const op of batch) await this.runBatch([op]);
      return;
    }
    const elapsed = performance.now() - started;
    this.stats.transactions++;
    this.stats.writeOps += batch.length;
    this.stats.statements += statements.length;
    this.stats.txnTotalMs += elapsed;
    this.stats.lastTxnMs = elapsed;
    if (batch.length > 1) this.stats.groupedOps += batch.length;

    const changesByCollection = new Map<string, ChangeMap>();
    const settle: (() => void)[] = [];
    let offset = 0;
    batch.forEach((op) => {
      const rows = results.slice(offset, offset + op.statements.length);
      offset += op.statements.length;
      try {
        const { changes, value } = op.finish(rows);
        if (changes && changes.size) {
          let merged = changesByCollection.get(op.collection);
          if (!merged) {
            merged = new Map();
            changesByCollection.set(op.collection, merged);
          }
          const target = merged;
          // Later ops of the same transaction win: only the final state of a document matters.
          changes.forEach((change, key) => {
            target.delete(key);
            target.set(key, change);
          });
        }
        settle.push(() => op.resolve(value));
      } catch (err) {
        settle.push(() => op.reject(err));
      }
    });
    changesByCollection.forEach((changes, name) => this.collections.get(name)?.notify(changes));
    settle.forEach((fn) => fn());
  }
}
