import type { Database } from './database';
import type { DriverCandidate } from './query';
import type { StoredLayout, TableDef } from './table';
import type { ChangeMap, Query, SqlDriver, SqlStatement, Stats, UpdateQuery } from './types';

/** A collection whose stored table was created from another schema than the one it is opened with. */
export type SchemaMismatch = {
  /** The collection as the schema now describes it. */
  table: TableDef;
  /** What the stored table was built from. */
  stored: StoredLayout;
  /** Drops the stored table and everything that belongs to it. */
  dropStatements: SqlStatement[];
  /** Records the new layout as the stored one. Must be part of the transaction that makes it true. */
  metaStatement: SqlStatement;
};

/** A collection whose table is stored but that the schema no longer declares. */
export type RemovedCollection = { name: string; dropStatements: SqlStatement[] };

/** A read a collection is about to run, as `onQuery` sees it. */
export type QueryEvent = {
  collection: string;
  /** `find` (also `findOne`), `live`, or `count`. */
  kind: 'find' | 'live' | 'count';
  statement: SqlStatement;
  /** The condition that drives a planned page, when there is one. */
  driver?: DriverCandidate;
};

/**
 * Where a call to the driver came from, as `onStatement` sees it: opening the database, a
 * collection's read (`read`), a live query's run (`live`), a queue's read, a write transaction and
 * the reads that prepare it (`write`), compaction, deferred `onDelete` work, or anyone else holding
 * the driver (`driver`: `db.driver`, a plugin).
 */
export type StatementSource = 'open' | 'read' | 'live' | 'queue' | 'write' | 'compact' | 'onDelete' | 'driver';

/** One call to the driver, after it answered: what `onStatement` sees. */
export type StatementEvent = {
  source: StatementSource;
  statements: readonly SqlStatement[];
  /** Sent as one transaction. */
  transaction: boolean;
  /** When the call was made, `Date.now()`. */
  at: number;
  /** From the call to the answer, the wait behind earlier calls on the driver included. */
  ms: number;
  /** Rows each statement returned, when the call succeeded. */
  rows?: number[];
  /** What the call threw. */
  error?: unknown;
};

/**
 * What one write call asked for, before it runs: `beforeCommit` sees these. A patch or an update
 * is described by its arguments, not its result, which only the commit computes. A `modify` or
 * `bulkModify` is an upsert of the documents its function returned. Treat every value as read-only.
 */
export type PendingWrite = { collection: string } & (
  | { kind: 'insert'; docs: readonly any[] }
  | { kind: 'upsert'; docs: readonly any[]; ifNewer?: string; ifChanged?: boolean; keepFields?: readonly string[] }
  | { kind: 'patch'; key: string | number; patch: Readonly<Record<string, unknown>> }
  | { kind: 'update'; query: Query; update: UpdateQuery }
  | { kind: 'remove'; keys: readonly (string | number)[] }
  | { kind: 'removeWhere'; query?: Query }
);

/**
 * An extension of one database, passed to `createDatabase({ plugins: [...] })`. There is no global
 * registry: two databases can run different plugins.
 *
 * Every hook is optional. Hooks are collected once when the database opens, and a database with no
 * plugin for a hook does not pay for it: no call, no allocation, on the read or the write path.
 */
export type Plugin = {
  name: string;
  /**
   * Called while opening, once per collection whose stored table does not match its schema, before
   * any other access. Return `true` after bringing the stored table in line (and running
   * `metaStatement` in the same transaction). Return `false` to leave it to the next plugin; when
   * none takes it, the table is dropped and created empty. Throw to refuse to open.
   */
  onSchemaMismatch?(mismatch: SchemaMismatch, driver: SqlDriver): Promise<boolean> | boolean;
  /**
   * Called once the database is open and its tables match the schemas. `removed` lists the
   * collections an earlier schema stored and this one does not declare: their tables are still in
   * the file, and `dropStatements` (run in one transaction) removes them and their record.
   * `stats` is the database's own counters, kept current as it runs: read them, never write.
   * `database` is the database being opened, for a plugin that writes through it (devtools).
   */
  onOpen?(context: {
    database: Database<any>;
    driver: SqlDriver;
    tables: TableDef[];
    removed: RemovedCollection[];
    stats: Readonly<Stats>;
  }): Promise<void> | void;
  /**
   * Called with the writes of a transaction right before it is sent: validation, permissions.
   * Throwing rejects the writes of that call (a `batch`, or one write on its own) and nothing of
   * them is written; other writes grouped into the same commit go ahead. To isolate them it may
   * see the same write twice, so count in `afterCommit`, which sees only what was committed.
   */
  beforeCommit?(writes: readonly PendingWrite[]): void;
  /**
   * Called after a transaction commits, with what it changed per collection: each document's
   * final state, or `null` when it was removed. Treat the documents as read-only.
   */
  afterCommit?(changes: ReadonlyMap<string, ChangeMap>): void;
  /**
   * Picks which condition drives a sorted, limited read when more than one could: the index of
   * the chosen candidate. Return `undefined` to leave it to the next plugin; when none decides, the
   * condition listed first in the selector drives. Called while compiling, so keep it cheap.
   */
  chooseDriver?(table: TableDef, candidates: readonly DriverCandidate[]): number | undefined;
  /** Called with every query a collection compiles (once per `live()`, once per `find`). */
  onQuery?(event: QueryEvent): void;
  /**
   * Called after every call to the driver, with its statements, its source and its time: a log of
   * all the SQL the database runs. Called once the call has answered, never on the way; a hook
   * that throws is ignored. Keep it cheap: it is on every read and write.
   */
  onStatement?(event: StatementEvent): void;
  /**
   * Called first when the database closes or is destroyed, before the queued writes finish: stop
   * timers and background work here. The database waits for it.
   */
  onStop?(): Promise<void> | void;
  /** Called while closing, after the last write and before the driver closes. Not when destroyed. */
  onClose?(driver: SqlDriver): Promise<void> | void;
};
