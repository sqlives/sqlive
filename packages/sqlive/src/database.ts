import { Collection } from './collection';
import {
  expandOp,
  isDeferredOnDelete,
  nextOnDeleteJobStatement,
  ON_DELETE_TABLE_NAME,
  onDeleteCreateStatement,
} from './collection';
import type { CollectionHost, OnDeleteJob, Viewed, WithNested, WriteOp } from './collection';
import type { CollectionSchema, DocOf, RelationDef, RelationsOf } from './schema';
import type { Plugin, StatementEvent, StatementSource } from './plugin';
import { Queue, queueCreateStatements, queueNamesStatement, queueStatsStatement } from './queue';
import type { BatchQueue, QueuePayload, QueueStats } from './queue';
import { measureSize } from './size';
import type { DatabaseSize } from './size';
import { layoutIdentity, quoteIdent, TableDef } from './table';
import type { StoredLayout } from './table';
import { createEmptyStats, SqliveError } from './types';
import type { ChangeMap, ExecuteOptions, SqlDriver, SqlRow, SqlStatement, SqlValue, Stats } from './types';

export type { CollectionSize, DatabaseSize } from './size';

export type DatabaseOptions<C extends Record<string, CollectionSchema>> = {
  /** The SQLite backend, or a function that opens it. */
  driver: SqlDriver | (() => Promise<SqlDriver>);
  /** One table per entry. */
  collections: C;
  /** Most write calls folded into one transaction. */
  maxOpsPerTransaction?: number;
  /** Extensions of this database. See {@link Plugin}. */
  plugins?: Plugin[];
  /**
   * Creates the table of {@link Database.queue}: durable FIFO queues on this database. A database
   * may hold queues alone (`collections: {}`), or queues next to collections, so that a batch can
   * apply records to the data and ack them in one transaction.
   */
  queues?: boolean;
  /**
   * Documents set null or removed per transaction by a deferred `onDelete` (see
   * `OnDeleteOptions`). Default 1000: on a phone or in a browser, about 100 ms each.
   */
  onDeleteChunkSize?: number;
  /**
   * Gives the pages freed by deletes back to the file system in the background, a step at a time,
   * as `compact()` does in one go. See {@link AutoCompactOptions}. Needs a database created by
   * SQLive (incremental auto-vacuum); on another it warns and does nothing.
   */
  autoCompact?: boolean | AutoCompactOptions;
};

/** What `db.compact()` frees, and how. */
export type CompactOptions = {
  /**
   * Frees this many bytes per transaction, with a turn of the event loop between them, so reads,
   * live queries and writes go in between. Left out, everything goes in one transaction, and the
   * database answers nothing else until it is done: about half a second per 8 MB in a browser.
   */
  stepBytes?: number;
  /**
   * Leaves this many bytes of free pages in the file. SQLite fills free pages before it grows the
   * file, so space that writes will soon need again is cheaper kept than given back. Default 0.
   */
  keepFreeBytes?: number;
};

export type AutoCompactOptions = {
  /** Starts once this many bytes of the file are free pages. Default 8 MB. */
  minFreeBytes?: number;
  /**
   * Stops once only this many bytes are free, as `compact()` does. Must be below `minFreeBytes`.
   * Default 0: every free page goes back.
   */
  keepFreeBytes?: number;
  /** Freed per step, one transaction each. Default 1 MB: about 150 ms in a browser. */
  stepBytes?: number;
  /** After a commit, waits this long before looking. At most one look per delay. Default 2000 ms. */
  delayMs?: number;
};

/** Before trying deferred `onDelete` work again after it failed. */
const ON_DELETE_RETRY_MS = 1000;

type IsAny<T> = 0 extends 1 & T ? true : false;

/**
 * The documents each relation of schema `S` attaches, by relation name: the document of its `from`
 * collection, or with `many` an array of them. The relations of those documents come along, for a
 * nested `populate`.
 */
export type RelatedDocs<C extends Record<string, CollectionSchema>, S> =
  IsAny<RelationsOf<S>> extends true
    ? Record<string, any>
    : {
        [N in keyof RelationsOf<S>]: RelationsOf<S>[N] extends { from: infer F }
          ? (F extends keyof C ? DocOf<C[F]> : any) extends infer Related
            ? RelationsOf<S>[N] extends { view: (doc: any) => infer V }
              ? Viewed<RelationsOf<S>[N] extends { many: true } ? V[] : V | null, Related>
              : RelationsOf<S>[N] extends { many: true }
                ? Related[]
                : Related | null
            : never
          : never;
      } & WithNested<{
        [N in keyof RelationsOf<S>]: RelationsOf<S>[N] extends { from: infer F extends keyof C }
          ? RelatedDocs<C, C[F]>
          : Record<string, any>;
      }>;

/** Writes that commit together or not at all. A single write call is a unit of one. */
type Unit = { ops: WriteOp[]; resolve: (values: any[]) => void; reject: (err: unknown) => void };

/** Past this many keys changed in one table, other connections are told "many" and re-run their queries. */
const PUBLISH_KEYS_MAX = 2000;

const BATCH_METHODS = [
  'insert',
  'bulkInsert',
  'upsert',
  'bulkUpsert',
  'patch',
  'update',
  'remove',
  'removeByIds',
  'removeWhere',
] as const;

/** The writes of a collection inside a batch. They return nothing: the batch settles for all of them. */
export type BatchCollection<Doc> = {
  [M in (typeof BATCH_METHODS)[number]]: (...args: Parameters<Collection<Doc>[M]>) => void;
};

/** What `Database.batch` hands its callback. */
export type BatchScope<C extends Record<string, CollectionSchema>> = {
  collection<K extends keyof C & string>(name: K): BatchCollection<DocOf<C[K]>>;
  /** The writes of a queue, on a database opened with `queues: true`. */
  queue<P extends QueuePayload = string>(name: string): BatchQueue<P>;
};

const QUEUE_BATCH_METHODS = ['append', 'ack', 'clear'] as const;

/** Where each collection's stored layout is kept, by name. */
export const META_TABLE_NAME = '_sqlive_meta';
const META_TABLE = quoteIdent(META_TABLE_NAME);

/**
 * The tables a collection owns besides its own (`<name>__...`), shortest name first: an FTS5 table
 * comes before the shadow tables named after it (`<fts>_data`, ...), which dropping it removes.
 */
export const ownTables = (tables: string[], collection: string): string[] =>
  tables.filter((table) => table.startsWith(`${collection}__`)).sort((a, b) => a.length - b.length);

/** The identity of a stored signature, as {@link TableDef.signature} gives it; the text itself when it is not JSON. */
const identityOf = (signature: string): string => {
  try {
    return layoutIdentity(JSON.parse(signature) || {});
  } catch {
    return signature;
  }
};

/** A stored signature as a layout. One written by an older release may lack parts; they read as empty. */
export const parseLayout = (signature: string): StoredLayout => {
  let parsed: any = {};
  try {
    parsed = JSON.parse(signature) || {};
  } catch {
    // Not JSON: treated as a layout nothing can be kept from.
  }
  return {
    layout: Number(parsed.layout) || 0,
    version: Number(parsed.version) || 0,
    pk: String(parsed.pk ?? ''),
    integerKey: !!parsed.integerKey,
    columns: Array.isArray(parsed.columns) ? parsed.columns : [],
    indexes: Array.isArray(parsed.indexes) ? parsed.indexes : [],
    multis: Array.isArray(parsed.multis) ? parsed.multis : [],
    ...(Array.isArray(parsed.search) ? { search: parsed.search } : {}),
    ...(typeof parsed.searchSync === 'string' ? { searchSync: parsed.searchSync } : {}),
  };
};

/**
 * The SQLite database: one table per collection, one driver, one write queue.
 *
 * **Writes are group committed.** Every write call becomes an op on a queue. While a transaction is
 * in flight, new ops wait; when it commits, everything that queued up behind it goes into the next
 * transaction together. Under a quiet load that is one op per transaction and no added latency;
 * under a burst — a sync replay, many events arriving at once — hundreds of calls share one commit
 * and one round trip to the driver, without any caller batching on purpose.
 *
 * Ops in a transaction succeed or fail together at the SQL level, which would let one bad write
 * fail its neighbours. So a failed group is retried one unit per transaction, and only the unit
 * that fails on its own is rejected.
 *
 * After a commit, each collection's live queries get one change set for the whole transaction.
 *
 * A table whose layout differs from the schema (see {@link TableDef.signature}) is dropped and
 * rebuilt when the database opens. That is right for a cache whose data can be loaded again and
 * wrong for anything else; keeping the data across a schema change is the `migration` plugin's job.
 */
export class Database<C extends Record<string, CollectionSchema> = Record<string, CollectionSchema>> {
  private sqlDriver?: SqlDriver;
  /** What `driver` hands out: the driver itself, or with `onStatement` plugins, one that tells them. */
  private sharedDriver?: SqlDriver;
  private readonly onStatement?: (event: StatementEvent) => void;
  private readonly collections = new Map<string, Collection<any>>();
  /** The FTS5 tables of the collections' search, for {@link optimizeSearch}. */
  private searchTables: string[] = [];
  private readonly pending: Unit[] = [];
  private readonly queues = new Map<string, Queue<any>>();
  private flushing = false;
  private flushScheduled = false;
  private readonly maxOps: number;
  readonly stats: Stats = createEmptyStats();
  private readonly host: CollectionHost;
  private readonly beforeCommit: NonNullable<Plugin['beforeCommit']>[];
  private readonly afterCommit: NonNullable<Plugin['afterCommit']>[];
  private unsubscribe?: () => void;
  /** Deferred `onDelete` work: whether this database has its table, and the loop that runs it. */
  private onDeleteTable = false;
  private onDeleteRun?: Promise<void>;
  private onDeleteAgain = false;
  private onDeleteRetry?: ReturnType<typeof setTimeout>;
  private onDeleteError?: unknown;
  /** Background compaction: its settings once the file allows it, its timer and its loop. */
  /** The autoCompact options with their defaults; `autoCompact` once open finds it can run. */
  private readonly compactSettings?: Required<AutoCompactOptions>;
  private autoCompact?: Required<AutoCompactOptions>;
  private compactTimer?: ReturnType<typeof setTimeout>;
  private compactRun?: Promise<void>;
  private stopping = false;

  constructor(private readonly options: DatabaseOptions<C>) {
    this.maxOps = options.maxOpsPerTransaction || 1000;
    const plugins = options.plugins || [];
    this.beforeCommit = plugins.flatMap((p) => (p.beforeCommit ? [(writes) => p.beforeCommit!(writes)] : []));
    this.afterCommit = plugins.flatMap((p) => (p.afterCommit ? [(changes) => p.afterCommit!(changes)] : []));
    const loggers = plugins.filter((p) => p.onStatement);
    if (loggers.length) {
      this.onStatement = (event) =>
        loggers.forEach((plugin) => {
          try {
            plugin.onStatement!(event);
          } catch {
            // a log must not break the database
          }
        });
    }
    this.host = {
      read: (statement, source) => this.read(statement, source),
      write: (op) => this.write(op),
      stats: this.stats,
      // Someone wants every change, so collections report them even with no live query running.
      observed: this.afterCommit.length > 0,
    };
    const choosers = plugins.filter((p) => p.chooseDriver);
    if (choosers.length) {
      this.host.chooseDriver = (table, candidates) => {
        for (const plugin of choosers) {
          const picked = plugin.chooseDriver!(table, candidates);
          if (picked !== undefined) return picked;
        }
        return undefined;
      };
    }
    const watchers = plugins.filter((p) => p.onQuery);
    if (watchers.length) this.host.onQuery = (event) => watchers.forEach((plugin) => plugin.onQuery!(event));
    if (options.autoCompact) {
      const given = options.autoCompact === true ? {} : options.autoCompact;
      this.compactSettings = {
        minFreeBytes: given.minFreeBytes ?? 8 * 1024 * 1024,
        keepFreeBytes: given.keepFreeBytes ?? 0,
        stepBytes: given.stepBytes ?? 1024 * 1024,
        delayMs: given.delayMs ?? 2000,
      };
      if (this.compactSettings.keepFreeBytes >= this.compactSettings.minFreeBytes)
        throw new SqliveError('autoCompact: keepFreeBytes must be below minFreeBytes, or it never frees anything');
    }
  }

  /** The driver, for SQL the collections do not cover. Writes made through it bypass live queries. */
  get driver(): SqlDriver {
    if (!this.sharedDriver) throw new SqliveError('the database is not open');
    return this.sharedDriver;
  }

  /** Runs statements on the driver, and tells the `onStatement` plugins once it answers. */
  private exec(
    driver: SqlDriver,
    source: StatementSource,
    statements: SqlStatement[],
    options?: ExecuteOptions
  ): Promise<SqlRow[][]> {
    const report = this.onStatement;
    if (!report) return driver.execute(statements, options);
    const at = Date.now();
    const started = performance.now();
    const transaction = !!options?.transaction;
    return driver.execute(statements, options).then(
      (results) => {
        report({
          source,
          statements,
          transaction,
          at,
          ms: performance.now() - started,
          rows: results.map((r) => r.length),
        });
        return results;
      },
      (error) => {
        report({ source, statements, transaction, at, ms: performance.now() - started, error });
        throw error;
      }
    );
  }

  /** {@link exec} on the open driver. */
  private run(source: StatementSource, statements: SqlStatement[], options?: ExecuteOptions) {
    return this.exec(this.sqlDriver!, source, statements, options);
  }

  /** Opens the driver and brings the tables in line with the schemas. `createDatabase` calls this. */
  async open(): Promise<this> {
    const driver = typeof this.options.driver === 'function' ? await this.options.driver() : this.options.driver;
    // Plugins and `db.driver` get one whose calls `onStatement` sees too.
    const shared = this.onStatement
      ? watchDriver(driver, (statements, options) => this.exec(driver, 'driver', statements, options))
      : driver;
    const schemas = this.options.collections;
    const plugins = this.options.plugins || [];
    const defs = Object.keys(schemas).map((name) => new TableDef(name, schemas[name]));
    // A write that fires a trigger (every array index has some) keeps a statement journal, and by
    // default SQLite puts that in a temp file: measured, it made such writes five times slower.
    await this.exec(driver, 'open', [{ sql: 'PRAGMA temp_store=MEMORY' }]);
    const [[objects], [vacuum]] = await this.exec(driver, 'open', [
      { sql: 'SELECT COUNT(*) AS c FROM sqlite_master' },
      { sql: 'PRAGMA auto_vacuum' },
    ]);
    // Only a database with no tables yet can switch: with it, deleted rows give their pages back
    // through compact() instead of the file staying at its high-water mark.
    if (Number(objects.c) === 0 && Number(Object.values(vacuum || {})[0]) === 0) {
      // The VACUUM is what applies it: a driver that already switched the journal mode has written
      // the file header, and from then on the pragma alone is only a request.
      await this.exec(driver, 'open', [{ sql: 'PRAGMA auto_vacuum=INCREMENTAL' }, { sql: 'VACUUM' }]);
    }
    const [, stored, existing] = await this.exec(driver, 'open', [
      { sql: `CREATE TABLE IF NOT EXISTS ${META_TABLE} (name TEXT PRIMARY KEY, signature TEXT NOT NULL)` },
      { sql: `SELECT name, signature FROM ${META_TABLE}` },
      { sql: "SELECT name FROM sqlite_master WHERE type = 'table'" },
    ]);
    const signatures = new Map(stored.map((row) => [String(row.name), String(row.signature)]));
    const statements: SqlStatement[] = [];
    for (const def of defs) {
      const recorded = def.storedLayout();
      const previous = signatures.get(def.name);
      const meta: SqlStatement = {
        sql: `INSERT OR REPLACE INTO ${META_TABLE} (name, signature) VALUES (?, ?)`,
        params: [def.name, recorded],
      };
      if (previous !== undefined && previous !== recorded && identityOf(previous) === def.signature()) {
        // Only what ranks results changed (or a release that did not record it wrote it): the table stays.
        statements.push(meta);
      } else if (previous !== recorded) {
        // Its index tables go with it, including those of indexes the schema no longer declares.
        const drop: SqlStatement[] = ownTables(
          existing.map((row) => String(row.name)),
          def.name
        ).map((name) => ({ sql: `DROP TABLE IF EXISTS ${quoteIdent(name)}` }));
        drop.push(...def.dropStatements());
        let kept = false;
        if (previous !== undefined) {
          const mismatch = { table: def, stored: parseLayout(previous), dropStatements: drop, metaStatement: meta };
          for (const plugin of plugins) {
            if (plugin.onSchemaMismatch && (await plugin.onSchemaMismatch(mismatch, shared))) {
              kept = true;
              break;
            }
          }
        }
        if (!kept) statements.push(...drop, meta);
      }
      statements.push(...def.createStatements());
    }
    if (this.options.queues) statements.push(...queueCreateStatements());
    const defers = defs.some((def) =>
      Object.values((def.schema.relations || {}) as Record<string, RelationDef>).some((relation) =>
        isDeferredOnDelete(relation.onDelete)
      )
    );
    // Kept while it may hold work left by an older schema, so that work is still finished or dropped.
    this.onDeleteTable = defers || existing.some((row) => row.name === ON_DELETE_TABLE_NAME);
    if (defers) statements.push(onDeleteCreateStatement());
    await this.exec(driver, 'open', statements, { transaction: true });
    this.sqlDriver = driver;
    this.sharedDriver = shared;
    if (driver.shared) this.host.shared = true;
    defs.forEach((def) => this.collections.set(def.name, new Collection(this.host, def)));
    this.searchTables = defs.flatMap((def) =>
      [def.search?.wordTable, def.search?.substringTable].filter((table): table is string => !!table)
    );
    this.collections.forEach((collection) => collection.linkRelations((name) => this.collections.get(name)));
    checkCascades([...this.collections.values()]);
    for (const def of defs) {
      if (def.schema.cache === 'memory') await this.collections.get(def.name)!.loadMemory();
    }
    this.unsubscribe = driver.shared?.subscribe((changes) => {
      for (const { table, keys } of changes) {
        this.collections
          .get(table)
          ?.refresh(keys)
          .catch((err) => console.warn(`[SQLive] could not apply another connection's changes to ${table}`, err));
      }
    });
    // Collections a past schema had and this one does not: their tables stay unless a plugin drops them.
    const tableNames = existing.map((row) => String(row.name));
    const removed = [...signatures.keys()]
      .filter((name) => !defs.some((def) => def.name === name))
      .map((name) => ({
        name,
        dropStatements: [
          ...[...ownTables(tableNames, name), name].map((table) => ({
            sql: `DROP TABLE IF EXISTS ${quoteIdent(table)}`,
          })),
          { sql: `DELETE FROM ${META_TABLE} WHERE name = ?`, params: [name] },
        ],
      }));
    for (const plugin of plugins)
      await plugin.onOpen?.({ database: this, driver: shared, tables: defs, removed, stats: this.stats });
    if (this.compactSettings) {
      const [[mode]] = await this.exec(driver, 'open', [{ sql: 'PRAGMA auto_vacuum' }]);
      if (Number(Object.values(mode || {})[0]) === 2) {
        this.autoCompact = this.compactSettings;
      } else {
        console.warn(
          '[SQLive] autoCompact needs incremental auto-vacuum, which only a database SQLive created has: it is off'
        );
      }
    }
    // Work a closed or reloaded page left unfinished, then pages it left free.
    this.runOnDelete();
    this.scheduleCompact();
    return this;
  }

  hasCollection(name: string): boolean {
    return this.collections.has(name);
  }

  collection<K extends keyof C & string>(name: K): Collection<DocOf<C[K]>, RelatedDocs<C, C[K]>> {
    const found = this.collections.get(name);
    if (!found) throw new SqliveError(`unknown collection ${name}`);
    return found as Collection<any, any>;
  }

  /**
   * A durable FIFO queue, on a database opened with `queues: true`. Queues need no declaring: a
   * name is a queue, and every queue lives in one table.
   *
   *   const events = db.queue('events');
   *   await events.append([{ payload: JSON.stringify(event) }]);
   *   const records = await events.peek(100);
   *   await db.batch((tx) => {
   *     tx.collection('messages').bulkUpsert(records.map((r) => JSON.parse(r.payload)));
   *     tx.queue('events').ack(records.map((r) => r.seq));
   *   });
   */
  queue<P extends QueuePayload = string>(name: string): Queue<P> {
    this.requireQueues();
    let found = this.queues.get(name);
    if (!found) {
      found = new Queue(name, this.host);
      this.queues.set(name, found);
    }
    return found as Queue<P>;
  }

  /**
   * The names of the queues that hold records, in name order: what to resume after a restart. It
   * costs one index lookup per queue, however many records they hold.
   */
  async queueNames(): Promise<string[]> {
    this.requireQueues();
    return (await this.read(queueNamesStatement())).map((row) => String(row.name));
  }

  /**
   * Every queue that holds records, by name, with its size and the seqs of its oldest and newest
   * records. Counting reads each record's index entry, so it takes longer the more records there
   * are (about 30 ms for a million on a laptop): call it when starting up, not in a loop. For the
   * names alone, `queueNames` is instant.
   */
  async queueStats(): Promise<Record<string, QueueStats>> {
    this.requireQueues();
    const stats: Record<string, QueueStats> = {};
    for (const row of await this.read(queueStatsStatement())) {
      stats[String(row.name)] = {
        size: Number(row.size),
        oldestSeq: Number(row.oldest),
        newestSeq: Number(row.newest),
      };
    }
    return stats;
  }

  private requireQueues() {
    if (!this.options.queues) throw new SqliveError('queues are off: open the database with queues: true');
  }

  /**
   * Commits every write issued inside `fn` in one transaction: all of them, or none. The writes
   * may span collections.
   *
   *   await db.batch((tx) => {
   *     tx.collection('comments').upsert(comment);
   *     tx.collection('tasks').patch(comment.task_id, { updated_at: comment.created_at });
   *   });
   *
   * `fn` must be synchronous and must not await the writes: they are sent when it returns. Reads
   * are not part of the transaction.
   */
  batch(fn: (tx: BatchScope<C>) => void): Promise<void> {
    const ops: WriteOp[] = [];
    const settlers: { resolve: (value: any) => void; reject: (err: unknown) => void }[] = [];
    // Calls that queued nothing: a no-op, or a document that failed validation.
    const checks: Promise<unknown>[] = [];
    let open = true;
    const host: CollectionHost = {
      read: this.host.read,
      stats: this.stats,
      observed: this.host.observed,
      shared: this.host.shared,
      chooseDriver: this.host.chooseDriver,
      onQuery: this.host.onQuery,
      write: <T>(op: WriteOp) => {
        if (!open) return Promise.reject(new SqliveError('this batch has already been sent'));
        // What the write does elsewhere (`onDelete`) goes first, settled with the batch.
        (op.before || []).forEach((other) => {
          ops.push(other);
          settlers.push({ resolve: () => undefined, reject: () => undefined });
        });
        ops.push(op);
        return new Promise<T>((resolve, reject) => settlers.push({ resolve, reject }));
      },
    };
    const bind = (bound: any, methods: readonly string[]) => {
      const call =
        (method: string) =>
        (...args: unknown[]) => {
          const before = ops.length;
          const result: Promise<unknown> = bound[method](...args);
          if (ops.length === before) checks.push(result);
          // The batch's own promise reports a failure.
          result.catch(() => undefined);
        };
      return Object.fromEntries(methods.map((method) => [method, call(method)])) as any;
    };
    const scope: BatchScope<C> = {
      collection: (name) => bind(this.collection(name).withHost(host), BATCH_METHODS),
      queue: (name) => bind(this.queue(name).withHost(host), QUEUE_BATCH_METHODS),
    };
    const fail = (error: unknown) => {
      settlers.forEach((s) => s.reject(error));
      return Promise.reject(error);
    };
    let returned: unknown;
    try {
      returned = fn(scope);
    } finally {
      open = false;
    }
    if (returned && typeof (returned as any).then === 'function') {
      return fail(new SqliveError('the batch callback must be synchronous'));
    }
    const send = () => {
      if (!ops.length) return Promise.resolve();
      return new Promise<void>((resolve, reject) => {
        this.pending.push({
          ops,
          resolve: (values) => {
            settlers.forEach((s, i) => s.resolve(values[i]));
            resolve();
          },
          reject: (err) => {
            settlers.forEach((s) => s.reject(err));
            reject(err);
          },
        });
        this.scheduleFlush();
      });
    };
    // Queued in the same tick as the call whenever possible, so it keeps its place among other writes.
    if (!checks.length) return send();
    return Promise.allSettled(checks).then((results) => {
      const bad = results.find((r) => r.status === 'rejected');
      return bad ? fail((bad as PromiseRejectedResult).reason) : send();
    });
  }

  /**
   * Runs a read-only SQL statement: `` db.sql`SELECT COUNT(*) AS n FROM tasks WHERE status = ${s}` ``.
   * Interpolated values become bound parameters.
   */
  async sql(strings: TemplateStringsArray, ...values: SqlValue[]): Promise<SqlRow[]> {
    return this.read({ sql: strings.join('?'), params: values });
  }

  /**
   * Gives the pages freed by deletes back to the file system, after the writes queued so far.
   * Deleting rows alone never shrinks the file. In one transaction unless `stepBytes` is given; see
   * {@link CompactOptions}. A step `autoCompact` is running finishes first. Resolves early if the
   * database closes meanwhile.
   */
  async compact(options: CompactOptions = {}): Promise<void> {
    await this.drain();
    while (this.compactRun) await this.compactRun;
    const run = (async () => {
      await this.freePages(options, () => this.stopping);
      // Only meaningful in WAL mode; other journal modes answer without doing anything.
      await this.run('compact', [{ sql: 'PRAGMA wal_checkpoint(TRUNCATE)' }]).catch(() => undefined);
    })();
    this.compactRun = run;
    try {
      await run;
    } finally {
      if (this.compactRun === run) this.compactRun = undefined;
    }
  }

  /**
   * Frees pages until `keepFreeBytes` are left, `stepBytes` per transaction with a turn of the
   * event loop between them (all at once without it), until `stop()` says so. Returns the steps.
   */
  private async freePages(options: CompactOptions, stop: () => boolean): Promise<number> {
    const pragma = async (name: string) =>
      Number(Object.values((await this.run('compact', [{ sql: `PRAGMA ${name}` }]))[0][0] || {})[0]) || 0;
    const pageSize = await pragma('page_size');
    const keep = Math.floor((options.keepFreeBytes ?? 0) / pageSize);
    const step = options.stepBytes === undefined ? Infinity : Math.max(1, Math.floor(options.stepBytes / pageSize));
    let steps = 0;
    let free = await pragma('freelist_count');
    while (free > keep && !stop()) {
      // incremental_vacuum(0) would free the whole list, so the count is always at least 1.
      await this.run('compact', [{ sql: `PRAGMA incremental_vacuum(${Math.min(step, free - keep)})` }]);
      steps++;
      this.stats.compactSteps++;
      if (step !== Infinity) await new Promise((resolve) => setTimeout(resolve, 0));
      const left = await pragma('freelist_count');
      // Nothing freed: the file is not in incremental auto-vacuum, and another step would not help.
      if (left >= free) break;
      free = left;
    }
    return steps;
  }

  /**
   * Merges each search index into one segment, after the writes queued so far, and drops what
   * removed and reindexed documents left in it. FTS5 merges its segments as it is written, and a
   * removal gives its space back soon, so this is seldom needed: it helps after many documents were
   * indexed again (an upsert with `searchSync: 'js'` indexes the text again even when it did not
   * change). It rewrites the whole index, `stepPages` pages per transaction (default 64, about 5 ms)
   * with a turn of the event loop between them, so reads and writes go in between. The pages it
   * frees are free pages of the file: `compact()` gives them back. Resolves early if the database
   * closes meanwhile.
   */
  async optimizeSearch(options: { stepPages?: number } = {}): Promise<void> {
    const pages = Math.max(1, Math.floor(options.stepPages ?? 64));
    await this.drain();
    while (this.compactRun) await this.compactRun;
    const run = (async () => {
      for (const table of this.searchTables) {
        const fts = `"${table.replace(/"/g, '""')}"`;
        // A first step with -N puts every segment on one level and starts merging them all; the next
        // ones, with N, carry that merge on even if writes add segments meanwhile. A step that
        // changes fewer than 2 rows found nothing left to merge.
        for (let first = true; !this.stopping; first = false) {
          const [[before], , [after]] = await this.run('compact', [
            { sql: 'SELECT total_changes() AS n' },
            { sql: `INSERT INTO ${fts}(${fts}, rank) VALUES('merge', ?)`, params: [first ? -pages : pages] },
            { sql: 'SELECT total_changes() AS n' },
          ]);
          if (Number(after?.n) - Number(before?.n) < 2) break;
          await new Promise((resolve) => setTimeout(resolve, 0));
        }
      }
    })();
    this.compactRun = run;
    try {
      await run;
    } finally {
      if (this.compactRun === run) this.compactRun = undefined;
    }
  }

  /**
   * The size of the database, after the writes queued so far. The total reads two numbers from
   * the file header, so it costs nothing. `{ collections: true }` adds each collection split into
   * documents, indexes and search tables; that reads every page of the file, so it takes time on a
   * large database.
   */
  async size(options: { collections?: boolean } = {}): Promise<DatabaseSize> {
    await this.drain();
    return measureSize(this.driver, options.collections ? Object.keys(this.options.collections) : undefined);
  }

  /**
   * Resolves once no deferred `onDelete` work is left: every document that referred to a removed
   * one has been set null or removed. Work queued meanwhile is waited for too. Rejects with the
   * error if a chunk fails (the work is tried again a second later all the same).
   */
  async onDeleteSettled(): Promise<void> {
    if (!this.onDeleteTable) return;
    for (;;) {
      await this.drain();
      if (this.onDeleteRun) {
        await this.onDeleteRun;
        if (this.onDeleteError !== undefined) throw this.onDeleteError;
        continue;
      }
      if (this.stopping || !(await this.read(nextOnDeleteJobStatement())).length) return;
      this.runOnDelete();
    }
  }

  /**
   * Stops the background work, deferred `onDelete`, `autoCompact` and the plugins' own, after its
   * current step. What is left resumes on the next open.
   */
  private async stopBackground() {
    this.stopping = true;
    clearTimeout(this.onDeleteRetry);
    clearTimeout(this.compactTimer);
    await this.onDeleteRun;
    await this.compactRun;
    for (const plugin of this.options.plugins || []) await plugin.onStop?.();
  }

  /** Waits for queued writes, then closes the driver. */
  async close(): Promise<void> {
    await this.stopBackground();
    await this.drain();
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    if (this.sqlDriver) {
      for (const plugin of this.options.plugins || []) await plugin.onClose?.(this.sqlDriver);
    }
    if (this.sqlDriver) await this.sqlDriver.close();
    this.sqlDriver = undefined;
  }

  /** Closes the database and deletes its file. */
  async destroy(): Promise<void> {
    await this.stopBackground();
    await this.drain();
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    if (this.sqlDriver) await this.sqlDriver.destroy();
    this.sqlDriver = undefined;
  }

  resetStats() {
    const liveQueries = this.stats.liveQueries;
    Object.assign(this.stats, createEmptyStats(), { liveQueries });
  }

  // ------------------------------------------------------------------ internals

  /**
   * Starts the loop that works through deferred `onDelete` work, or tells the running one to look
   * again. One chunk is one write, queued like any other, with a turn of the event loop between
   * chunks: reads, live queries and other writes go in between.
   */
  private runOnDelete() {
    if (!this.onDeleteTable || this.stopping) return;
    if (this.onDeleteRun) {
      this.onDeleteAgain = true;
      return;
    }
    clearTimeout(this.onDeleteRetry);
    this.onDeleteError = undefined;
    const size = this.options.onDeleteChunkSize ?? 1000;
    this.onDeleteRun = (async () => {
      try {
        do {
          this.onDeleteAgain = false;
          while (!this.stopping) {
            const [row] = await this.read(nextOnDeleteJobStatement(), 'onDelete');
            if (!row) break;
            const job: OnDeleteJob = {
              id: Number(row.id),
              child: String(row.child),
              relation: String(row.relation),
              key: row.key as SqlValue,
            };
            const child = this.collections.get(job.child);
            if (child) await child.runOnDeleteJob(job, size);
            else
              await this.run('onDelete', [
                { sql: `DELETE FROM ${quoteIdent(ON_DELETE_TABLE_NAME)} WHERE id = ?`, params: [job.id] },
              ]);
            await new Promise((resolve) => setTimeout(resolve, 0));
          }
        } while (this.onDeleteAgain && !this.stopping);
      } catch (err) {
        this.onDeleteError = err;
        if (!this.stopping) {
          console.warn('[SQLive] deferred onDelete failed; trying again', err);
          this.onDeleteRetry = setTimeout(() => this.runOnDelete(), ON_DELETE_RETRY_MS);
        }
      } finally {
        this.onDeleteRun = undefined;
        // Compaction waits for this work: it frees the pages, and goes first when both are due.
        this.scheduleCompact();
      }
    })();
  }

  /** Looks at the free pages `delayMs` from now, unless a look is already due or running. */
  private scheduleCompact() {
    const settings = this.autoCompact;
    if (!settings || this.stopping || this.compactTimer || this.compactRun) return;
    this.compactTimer = setTimeout(() => {
      this.compactTimer = undefined;
      this.runCompact();
    }, settings.delayMs);
  }

  /**
   * Once `minFreeBytes` are free, frees pages down to `keepFreeBytes`, `stepBytes` at a time, then
   * truncates the WAL so the file shrinks. Deferred `onDelete` work goes first: a step is not
   * started while it runs.
   */
  private runCompact() {
    const settings = this.autoCompact;
    if (!settings || this.stopping || this.compactRun) return;
    if (this.onDeleteRun) return; // scheduled again when that work is done
    this.compactRun = (async () => {
      let interrupted = false;
      try {
        const [[row]] = await this.run('compact', [
          { sql: 'SELECT freelist_count * page_size AS free FROM pragma_freelist_count, pragma_page_size' },
        ]);
        if (Number(row?.free) < settings.minFreeBytes) return;
        const steps = await this.freePages(settings, () => this.stopping || !!this.onDeleteRun);
        interrupted = !!this.onDeleteRun;
        // Only meaningful in WAL mode; other journal modes answer without doing anything.
        if (steps) await this.run('compact', [{ sql: 'PRAGMA wal_checkpoint(TRUNCATE)' }]).catch(() => undefined);
      } catch (err) {
        if (!this.stopping) console.warn('[SQLive] autoCompact failed; trying again after the next write', err);
      } finally {
        this.compactRun = undefined;
        // Interrupted by onDelete work: its end schedules the next look, unless it ended while this
        // step was still running, when scheduleCompact() saw compactRun and did nothing.
        if (interrupted && !this.onDeleteRun) this.scheduleCompact();
      }
    })();
  }

  private async read(statement: SqlStatement, source: StatementSource = 'read'): Promise<SqlRow[]> {
    const started = performance.now();
    const [rows] = await this.run(source, [statement]);
    this.stats.reads++;
    this.stats.readTotalMs += performance.now() - started;
    return rows;
  }

  private write<T>(op: WriteOp): Promise<T> {
    const ops = expandOp(op);
    return new Promise<T>((resolve, reject) => {
      this.pending.push({ ops, resolve: (values) => resolve(values[ops.length - 1]), reject });
      this.scheduleFlush();
    });
  }

  private scheduleFlush() {
    if (this.flushing || this.flushScheduled) return;
    this.flushScheduled = true;
    // A microtask, so writes issued in the same tick (a loop, a Promise.all) start out together.
    queueMicrotask(() => {
      this.flushScheduled = false;
      void this.flush();
    });
  }

  private async flush() {
    if (this.flushing) return;
    this.flushing = true;
    try {
      while (this.pending.length) await this.runBatch(this.takeBatch());
    } finally {
      this.flushing = false;
    }
  }

  /**
   * The next units to commit together. A prepared write reads before the transaction starts, so
   * it must not share one with an earlier write to the rows it reads: it would build on the old
   * document and undo that write. Such a unit waits for the next transaction.
   */
  private takeBatch(): Unit[] {
    const batch: Unit[] = [];
    const touched = new Map<string, Set<string> | 'any'>();
    let count = 0;
    while (this.pending.length && count < this.maxOps) {
      const unit = this.pending[0];
      const conflicts = unit.ops.some((op) => {
        const seen = op.prepare && touched.get(op.collection);
        return !!seen && (seen === 'any' || !op.keys || op.keys.some((key) => seen.has(key)));
      });
      if (conflicts && batch.length) break;
      for (const op of unit.ops) {
        if (!op.tracked) continue;
        const seen = touched.get(op.collection);
        if (!op.keys || seen === 'any') touched.set(op.collection, 'any');
        else if (seen) op.keys.forEach((key) => seen.add(key));
        else touched.set(op.collection, new Set(op.keys));
      }
      batch.push(this.pending.shift()!);
      count += unit.ops.length;
    }
    return batch;
  }

  /** Resolves once every queued write has been attempted. */
  private async drain() {
    while (this.pending.length || this.flushing) {
      await new Promise((resolve) => setTimeout(resolve, 0));
      if (!this.flushing && this.pending.length) this.scheduleFlush();
    }
  }

  /** Runs the reads of every prepared op in one round trip and returns each op's statements. */
  private async prepare(units: Unit[]): Promise<{ units: Unit[]; statements: Map<WriteOp, SqlStatement[]> }> {
    const statements = new Map<WriteOp, SqlStatement[]>();
    const prepared = units.flatMap((unit) => unit.ops.filter((op) => op.prepare));
    const reads = prepared.flatMap((op) => op.prepare!.reads);
    const rows = reads.length ? await this.run('write', reads) : [];
    let offset = 0;
    const failed = new Set<Unit>();
    for (const unit of units) {
      for (const op of unit.ops) {
        if (!op.prepare) {
          statements.set(op, op.statements || []);
          continue;
        }
        const results = rows.slice(offset, offset + op.prepare.reads.length);
        offset += op.prepare.reads.length;
        if (failed.has(unit)) continue;
        try {
          statements.set(op, op.prepare.build(results));
        } catch (err) {
          failed.add(unit);
          unit.reject(err);
        }
      }
    }
    return { units: units.filter((unit) => !failed.has(unit)), statements };
  }

  private async runBatch(input: Unit[]): Promise<void> {
    let units = input;
    let byOp: Map<WriteOp, SqlStatement[]>;
    const started = performance.now();
    let results: SqlRow[][];
    const statements: SqlStatement[] = [];
    try {
      ({ units, statements: byOp } = await this.prepare(input));
      units.forEach((unit) => unit.ops.forEach((op) => statements.push(...byOp.get(op)!)));
      // Inside the try: a plugin that refuses a write is isolated like a failing statement would be.
      if (this.beforeCommit.length) {
        const writes = units.flatMap((unit) => unit.ops.flatMap((op) => (op.request ? [op.request] : [])));
        this.beforeCommit.forEach((hook) => hook(writes));
      }
      results = statements.length ? await this.run('write', statements, { transaction: true }) : [];
    } catch (err) {
      if (units.length === 1) {
        units[0].reject(err);
        return;
      }
      // Isolate the unit that broke the group: every other one commits on its own.
      for (const unit of units) await this.runBatch([unit]);
      return;
    }
    const elapsed = performance.now() - started;
    const opCount = units.reduce((n, unit) => n + unit.ops.length, 0);
    this.stats.transactions++;
    this.stats.writeOps += opCount;
    this.stats.statements += statements.length;
    this.stats.txnTotalMs += elapsed;
    this.stats.lastTxnMs = elapsed;
    if (opCount > 1) this.stats.groupedOps += opCount;

    const changesByCollection = new Map<string, ChangeMap>();
    const settle: (() => void)[] = [];
    let offset = 0;
    units.forEach((unit) => {
      const values: any[] = [];
      let failure: { err: unknown } | undefined;
      unit.ops.forEach((op) => {
        const length = byOp.get(op)!.length;
        const rows = results.slice(offset, offset + length);
        offset += length;
        try {
          const { changes, value } = op.finish(rows);
          values.push(value);
          if (!changes || !changes.size) return;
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
        } catch (err) {
          failure ??= { err };
        }
      });
      settle.push(() => (failure ? unit.reject(failure.err) : unit.resolve(values)));
    });
    // Memory copies and the caches of relations first, so no live query delivers a result that
    // refers to a document the same commit changed and still sees its old state.
    changesByCollection.forEach((changes, name) => this.collections.get(name)?.changing(changes));
    changesByCollection.forEach((changes, name) => this.collections.get(name)?.notify(changes));
    changesByCollection.forEach((changes, name) => this.collections.get(name)?.changed(changes));
    if (changesByCollection.size) {
      this.afterCommit.forEach((hook) => hook(changesByCollection));
      this.sqlDriver?.shared?.publish(
        [...changesByCollection].map(([table, changes]) => ({
          table,
          // A long list costs more to send and read back than the other side re-running its queries.
          keys: changes.size > PUBLISH_KEYS_MAX ? null : [...changes.keys()],
        }))
      );
    }
    settle.forEach((fn) => fn());
    if (units.some((unit) => unit.ops.some((op) => op.defers))) this.runOnDelete();
    this.scheduleCompact();
  }
}

/**
 * A removal that cascades back to where it started would never end: `onDelete: 'cascade'` must not
 * make a cycle, a relation of a collection into itself included.
 */
const checkCascades = (collections: Collection<any, any>[]) => {
  const done = new Set<Collection<any, any>>();
  const visit = (collection: Collection<any, any>, path: Collection<any, any>[]) => {
    if (path.includes(collection)) {
      const cycle = [...path.slice(path.indexOf(collection)), collection].map((c) => c.name).join(' -> ');
      throw new SqliveError(`onDelete 'cascade' makes a cycle: ${cycle}`);
    }
    if (done.has(collection)) return;
    collection.cascadesTo().forEach((child) => visit(child, [...path, collection]));
    done.add(collection);
  };
  collections.forEach((collection) => visit(collection, []));
};

/**
 * The driver with `execute` replaced, everything else its own: a driver's methods and getters run
 * on the driver itself, so private fields still work.
 */
const watchDriver = (driver: SqlDriver, execute: SqlDriver['execute']): SqlDriver =>
  new Proxy(driver, {
    get(target, key) {
      if (key === 'execute') return execute;
      const value = Reflect.get(target, key, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });

/** Opens a database: connects the driver and creates or updates the tables of every collection. */
export async function createDatabase<C extends Record<string, CollectionSchema>>(
  options: DatabaseOptions<C>
): Promise<Database<C>> {
  return new Database(options).open();
}
