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
   * a read issued after a write sees the write.
   */
  execute(statements: SqlStatement[], options?: ExecuteOptions): Promise<SqlRow[][]>;
  close(): Promise<void>;
  /** Closes the database and deletes its file. */
  destroy(): Promise<void>;
}

export type SqlDriverGetter = () => Promise<SqlDriver>;

/** The JSON schema shape this storage reads: the RxDB schema format. */
export type SqlJsonSchema = {
  version: number;
  primaryKey: string | { key: string; fields: string[]; separator?: string };
  type?: string;
  properties: Record<string, any>;
  required?: string[];
  indexes?: (string | string[])[];
};

/**
 * What one committed transaction did to one collection, keyed by primary key: the stored document
 * after the write, or `null` when it was removed. Only the latest state of each key is kept.
 */
export type ChangedDoc = { raw: string; doc: any } | null;
export type ChangeMap = Map<string, ChangedDoc>;

export type SqlDBStats = {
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
};

export const createEmptyStats = (): SqlDBStats => ({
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
});

export class SqlDBQueryError extends Error {
  constructor(message: string) {
    super(`SqlDB query: ${message}`);
    this.name = 'SqlDBQueryError';
  }
}
