import type { WriteOp } from './collection';
import type { StatementSource } from './plugin';
import { quoteIdent } from './table';
import { SqliveError } from './types';
import type { SqlRow, SqlStatement } from './types';

/** The table every queue of a database shares, created when it opens with `queues: true`. */
export const QUEUE_TABLE_NAME = '_sqlive_queue';
const TABLE = quoteIdent(QUEUE_TABLE_NAME);

/**
 * `seq` is the rowid, and `AUTOINCREMENT` makes SQLite remember the largest one ever handed out:
 * a seq is never reused, not after its record is acked, not after the whole table was emptied,
 * whichever connection appended it. `payload` has no declared type, so it keeps the type it was
 * written with: text stays text, bytes stay bytes.
 *
 * `(queue)` carries the rowid, so a peek walks it in seq order and stops at the limit, and a count
 * of one queue reads its entries alone.
 */
export const queueCreateStatements = (): SqlStatement[] => [
  {
    sql:
      `CREATE TABLE IF NOT EXISTS ${TABLE} ` +
      '(seq INTEGER PRIMARY KEY AUTOINCREMENT, queue TEXT NOT NULL, payload NOT NULL)',
  },
  { sql: `CREATE INDEX IF NOT EXISTS ${quoteIdent(`${QUEUE_TABLE_NAME}__queue`)} ON ${TABLE} (queue)` },
];

/**
 * The names of the queues that hold records, in name order. A loose index scan: each step jumps to
 * the first name after the one before, so it costs a lookup per queue, however many records they hold.
 */
const NAMES_CTE =
  `WITH RECURSIVE names(name) AS (SELECT MIN(queue) FROM ${TABLE} ` +
  `UNION ALL SELECT (SELECT MIN(queue) FROM ${TABLE} WHERE queue > names.name) FROM names WHERE names.name IS NOT NULL)`;

export const queueNamesStatement = (): SqlStatement => ({
  sql: `${NAMES_CTE} SELECT name FROM names WHERE name IS NOT NULL`,
});

export const queueStatsStatement = (): SqlStatement => ({
  sql:
    `${NAMES_CTE} SELECT name, ` +
    `(SELECT COUNT(*) FROM ${TABLE} WHERE queue = name) AS size, ` +
    `(SELECT MIN(seq) FROM ${TABLE} WHERE queue = name) AS oldest, ` +
    `(SELECT MAX(seq) FROM ${TABLE} WHERE queue = name) AS newest ` +
    'FROM names WHERE name IS NOT NULL',
});

/** One queue in `db.queueStats()`. */
export type QueueStats = {
  /** How many records it holds. */
  size: number;
  /** The seq of its oldest record: the one `peek` returns first. */
  oldestSeq: number;
  /** The seq of its newest record. */
  newestSeq: number;
};

/** What a queue stores: text (JSON, usually) or bytes. */
export type QueuePayload = string | Uint8Array;

/** One record to append. */
export type QueueItem<P extends QueuePayload = string> = { payload: P };

/** A stored record. */
export type QueueRecord<P extends QueuePayload = string> = { seq: number; payload: P };

export type PeekOptions = {
  /** Only records past this seq: a consumer that still holds the ones it read reads on behind them. */
  after?: number;
};

/** How a queue reaches its database: the same read and write paths the collections use. */
export type QueueHost = {
  read(statement: SqlStatement, source?: StatementSource): Promise<SqlRow[]>;
  write<T>(op: WriteOp): Promise<T>;
};

/** The writes of a queue inside a batch. They return nothing: the batch settles for all of them. */
export type BatchQueue<P extends QueuePayload = string> = {
  append(items: readonly QueueItem<P>[]): void;
  ack(seqs: readonly number[]): void;
  clear(): void;
};

const unchanged = { value: undefined };

/**
 * A durable FIFO queue: records go in at the tail, are read from the head, and leave when acked.
 * Every queue of a database lives in one table, so the queues of a database share one seq: seqs
 * increase within a queue, and are unique across them. Records that belong to different groups
 * (accounts, rooms) and are counted or run apart go in a queue per group.
 *
 * Writes go through the database's write queue, so they are group committed with every other
 * write, and inside `db.batch` they commit together with writes to collections: applying records
 * to the data and acking them is then one transaction. A queue has no live queries and its writes
 * notify none.
 *
 * It stores and hands out; it does not run anything. Leases, retries and handlers are the
 * consumer's: a record stays at the head until it is acked.
 */
export class Queue<P extends QueuePayload = string> {
  constructor(
    readonly name: string,
    private host: QueueHost
  ) {
    if (typeof name !== 'string' || !name) throw new SqliveError('a queue needs a name');
  }

  /** The same queue writing through another host (a batch). */
  withHost(host: QueueHost): Queue<P> {
    const bound: Queue<P> = Object.create(this);
    bound.host = host;
    return bound;
  }

  /** Appends the records in order, in one transaction. Resolves to their seqs, in the same order. */
  append(items: readonly QueueItem<P>[]): Promise<number[]> {
    if (!items.length) return Promise.resolve([]);
    if (items.some(({ payload }) => typeof payload !== 'string' && !(payload instanceof Uint8Array))) {
      return Promise.reject(new SqliveError(`queue ${this.name}: a payload is a string or a Uint8Array`));
    }
    const batchParams = items.map((item) => [this.name, item.payload]);
    return this.host.write(
      this.op({
        statements: [{ sql: `INSERT INTO ${TABLE} (queue, payload) VALUES (?, ?) RETURNING seq`, batchParams }],
        finish: ([rows]) => ({ value: rows.map((row) => Number(row.seq)) }),
      })
    );
  }

  /** The oldest records, up to `limit`, oldest first. They stay until acked. */
  async peek(limit: number, options: PeekOptions = {}): Promise<QueueRecord<P>[]> {
    const after = options.after ?? null;
    const rows = await this.host.read(
      {
        sql:
          `SELECT seq, payload FROM ${TABLE} WHERE queue = ?` +
          (after === null ? '' : ' AND seq > ?') +
          ' ORDER BY seq LIMIT ?',
        params: after === null ? [this.name, limit] : [this.name, after, limit],
      },
      'queue'
    );
    return rows.map((row) => ({ seq: Number(row.seq), payload: row.payload }));
  }

  /** Removes the records with these seqs. Seqs of another queue, or already acked, are ignored. */
  ack(seqs: readonly number[]): Promise<void> {
    if (!seqs.length) return Promise.resolve();
    return this.host.write(
      this.op({
        // One parameter however many seqs: no limit on bound variables to stay under.
        statements: [
          {
            sql: `DELETE FROM ${TABLE} WHERE queue = ? AND seq IN (SELECT value FROM json_each(?))`,
            params: [this.name, JSON.stringify(seqs)],
          },
        ],
        finish: () => unchanged,
      })
    );
  }

  /** Removes every record of this queue. Seqs keep counting from where they were. */
  clear(): Promise<void> {
    return this.host.write(
      this.op({
        statements: [{ sql: `DELETE FROM ${TABLE} WHERE queue = ?`, params: [this.name] }],
        finish: () => unchanged,
      })
    );
  }

  /** How many records the queue holds, read from the index. */
  async size(): Promise<number> {
    const [row] = await this.host.read(
      {
        sql: `SELECT COUNT(*) AS c FROM ${TABLE} WHERE queue = ?`,
        params: [this.name],
      },
      'queue'
    );
    return Number(row?.c ?? 0);
  }

  /** The bytes of every payload of the queue. It reads them all, so it takes time on a long queue. */
  async bytes(): Promise<number> {
    const [row] = await this.host.read(
      {
        sql: `SELECT COALESCE(SUM(LENGTH(CAST(payload AS BLOB))), 0) AS b FROM ${TABLE} WHERE queue = ?`,
        params: [this.name],
      },
      'queue'
    );
    return Number(row?.b ?? 0);
  }

  private op(op: Pick<WriteOp, 'statements' | 'finish'>): WriteOp {
    return { collection: QUEUE_TABLE_NAME, ...op };
  }
}
