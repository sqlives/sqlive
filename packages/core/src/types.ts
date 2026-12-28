/**
 * The driver contract every SQLite backend implements: sqlite-wasm in a Worker on the web,
 * op-sqlite on React Native, node:sqlite on Node.
 *
 * It is deliberately one call per round trip. A Worker or a JSI hop costs far more than the
 * statement itself, so a whole transaction — every statement of every write grouped into it — is
 * shipped in a single `execute`, and the rows of each statement come back in one reply.
 */

export type SqlValue = string | number | null | Uint8Array;

export type SqlRow = Record<string, any>;

export type SqlStatement = {
  sql: string;
  params?: SqlValue[];
  /**
   * Runs the same statement once per parameter set, reusing one prepared statement. Rows of every
   * run are concatenated. Used for bulk upserts, where repeating the SQL text per row would only
   * add bytes to the message that crosses into the worker.
   */
  batchParams?: SqlValue[][];
};

export type ExecuteOptions = {
  /** Wrap the statements in BEGIN IMMEDIATE / COMMIT, rolling back on the first error. */
  transaction?: boolean;
};

export interface SqlDriver {
  /** Short name for logs and stats, e.g. `wasm:opfs-sahpool`. */
  readonly name: string;
  /**
   * Runs `statements` in order and returns the rows of each one, in the same order. Implementations
   * must run calls one at a time, in the order they were made: the database relies on that to know
   * a read issued after a write sees the write. Every call runs on the same connection, so a
   * `BEGIN` sent in one call holds until a `COMMIT` or `ROLLBACK` in a later one (the migration
   * plugin rewrites a collection that way, one batch per call).
   */
  execute(statements: SqlStatement[], options?: ExecuteOptions): Promise<SqlRow[][]>;
  close(): Promise<void>;
  /** Closes the database and deletes its file. */
  destroy(): Promise<void>;
  /**
   * Set by a driver whose database other connections write to as well (browser tabs sharing one
   * file). The database then tells the others what each of its commits changed, and re-reads what
   * theirs changed, so live queries in every connection stay current.
   */
  readonly shared?: SharedChanges;
}

/** What one commit changed in one table: the primary keys, or `null` when there were too many to list. */
export type TableChange = { table: string; keys: string[] | null };

export interface SharedChanges {
  /** Called after each local commit. */
  publish(changes: TableChange[]): void;
  /** Called with the changes of every commit made by another connection; returns the unsubscribe. */
  subscribe(listener: (changes: TableChange[]) => void): () => void;
}

export type SqlDriverGetter = () => Promise<SqlDriver>;

/**
 * What one committed transaction did to one collection, keyed by primary key: the stored document
 * after the write, or `null` when it was removed. Only the latest state of each key is kept.
 */
export type ChangedDoc = { raw: string; doc: any } | null;
export type ChangeMap = Map<string, ChangedDoc>;

export type Stats = {
  transactions: number;
  writeOps: number;
  statements: number;
  /** Total time spent waiting for transactions to commit, driver round trip included. */
  txnTotalMs: number;
  lastTxnMs: number;
  /** Write ops that shared a transaction with at least one other op. */
  groupedOps: number;
  liveQueries: number;
  /** Change sets a live query answered without asking the database. */
  fastPath: number;
  /** Change sets that touched a live query's result but needed a re-run to answer. */
  requery: number;
  requeryTotalMs: number;
  emissions: number;
  /** verify mode only: fast-path results that disagreed with the database. */
  verifyMismatches: number;
  /** Statements sent to read: finds, counts, gets, searches, live queries' runs. */
  reads: number;
  /** Total time spent waiting for reads, driver round trip included. */
  readTotalMs: number;
  /** Steps `autoCompact` took, each freeing up to `stepBytes`. */
  compactSteps: number;
};

export const createEmptyStats = (): Stats => ({
  transactions: 0,
  writeOps: 0,
  statements: 0,
  txnTotalMs: 0,
  lastTxnMs: 0,
  groupedOps: 0,
  liveQueries: 0,
  fastPath: 0,
  requery: 0,
  requeryTotalMs: 0,
  emissions: 0,
  verifyMismatches: 0,
  reads: 0,
  readTotalMs: 0,
  compactSteps: 0,
});

export class SqliveError extends Error {
  constructor(message: string) {
    super(`SQLive: ${message}`);
    this.name = 'SqliveError';
  }
}

/** A query or update the compiler cannot express. Thrown instead of guessing a meaning. */
export class SqliveQueryError extends SqliveError {
  constructor(message: string) {
    super(`query: ${message}`);
    this.name = 'SqliveQueryError';
  }
}

type Comparable<T> = {
  $eq?: T | null;
  $ne?: T | null;
  $gt?: T;
  $gte?: T;
  $lt?: T;
  $lte?: T;
  $in?: readonly (T | null)[];
  $nin?: readonly (T | null)[];
  $exists?: boolean;
  $not?: Condition<T>;
};

/** What a field can be compared with: a value, operators, or for an array field one of its elements. */
export type Condition<T> =
  // In brackets, so a union (`'open' | 'done'`) is compared as a whole: `$in: ['open', 'done']`.
  | ([NonNullable<T>] extends [readonly (infer E)[]]
      ? E | Comparable<E> | { $size?: number } | (null extends T ? null : never)
      : T | null | Comparable<NonNullable<T>>)
  | NestedLogic;

/** `{ author: { $or: [{ 'author.id': 1 }, { 'author.id': 2 }] } }`: whole selectors, absolute paths. */
type NestedLogic = { $and?: Selector[]; $or?: Selector[]; $nor?: Selector[] };

/**
 * A Mango-style selector. It is plain JSON, so the same description compiles to SQL and to the
 * JavaScript matcher a live query runs. Known fields are type-checked; dotted paths
 * (`'author.id'`) are accepted as they are.
 */
export type Selector<Doc = any> = { [K in keyof Doc]?: Condition<Doc[K]> } & {
  $and?: Selector<Doc>[];
  $or?: Selector<Doc>[];
  $nor?: Selector<Doc>[];
} & { [path: string]: any };

export type SortDirection = 'asc' | 'desc';

export type Query<Doc = any> = {
  selector?: Selector<Doc>;
  /** `[{ updated_at: 'desc' }, { id: 'desc' }]`. The primary key is always the last tie-break. */
  sort?: Partial<Record<keyof Doc & string, SortDirection>>[] | Record<string, SortDirection>[];
  limit?: number;
  skip?: number;
  /**
   * Starts right after the row with these sort values: one per `sort` term, in order, then the
   * primary key. This is how a list pages without OFFSET: pass the values of the last row of the
   * page before (see `Collection.cursorOf`). Fewer values compare a prefix. Rows whose compared
   * sort value is null never match a cursor, as in SQL.
   */
  startAfter?: unknown[];
  /** Like `startAfter`, but includes the row at the cursor. */
  startAt?: unknown[];
};

export type UpdateQuery<Doc = any> = {
  $set?: Partial<Doc> & Record<string, any>;
  $unset?: Partial<Record<keyof Doc, any>> & Record<string, any>;
  $inc?: Partial<Record<keyof Doc, number>> & Record<string, number>;
  /** Takes a value, or `{ $in: [...] }` of values, out of an array: numbers and strings. */
  $pull?: Record<string, string | number | { $in: (string | number)[] }>;
};
