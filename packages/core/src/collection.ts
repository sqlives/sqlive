import { liveBufferSize, LiveQuery } from './liveQuery';
import type { LiveQueryHost, LiveQueryOptions } from './liveQuery';
import { compileQuery, compileSelector, selectStatement } from './query';
import type { CompiledQuery, DriverCandidate } from './query';
import { planLines, planWarnings } from './explain';
import type { Explanation } from './explain';
import type { PendingWrite, QueryEvent } from './plugin';
import { DATA_COLUMN, jsonPathLiteral, quoteIdent, SIDE_KEY, SIDE_VALUE, toSqlValue } from './table';
import type { OnDelete, OnDeleteOptions } from './schema';
import type { ColumnDef, TableDef } from './table';
import { SqliveError, SqliveQueryError } from './types';
import { compileSearch, searchHits } from './searchQuery';
import type { SearchHit, SearchOptions } from './searchQuery';
import { WindowQuery } from './window';
import type { WindowOptions } from './window';
import { LivePopulator, populateDocs, relationKeys } from './relations';
import type { CollectionWatcher, RelationSource, ResolvedRelation } from './relations';
import type { ChangedDoc, ChangeMap, Query, Selector, SqlRow, SqlStatement, SqlValue, UpdateQuery } from './types';

/** Keeps `IN (...)` lists well under SQLite's variable limit. */
const IDS_PER_STATEMENT = 500;
/** Past this many changed keys, `refresh` re-runs the live queries instead of reading the rows. */
const REFRESH_KEYS_MAX = 2000;
/** How many times `modify` and `bulkModify` read again after another write changed a document under them. */
const MODIFY_ATTEMPTS = 20;

export type Key = string | number;

export type UpsertOptions<Doc = any> = {
  /**
   * A field that orders versions of a document, such as `updated_at`: an existing document is
   * replaced only if its value is not greater than the incoming one, so an event that arrives late
   * cannot undo a newer write. Equal values are written. The comparison runs in SQLite, in the same
   * statement as the write.
   */
  ifNewer?: (keyof Doc & string) | (string & {});
  /**
   * Replaces an existing document only if the incoming one differs from it, so writing again what
   * is stored changes nothing and tells no live query: for data that comes along with others, such
   * as a record embedded in every event, written each time it arrives. Compared as stored (the
   * document's JSON), in SQLite, in the same statement as the write; the same fields in another
   * order count as a change. With `ifNewer` too, both must hold.
   */
  ifChanged?: boolean;
  /**
   * Top-level fields the stored document keeps when the incoming one does not have them: fields set apart from the
   * rest (a choice the user made, say) on documents written whole from data that does not carry them. Carried over in
   * SQLite, in the same statement as the write, so nothing is read first. A field with a column, one an index reads
   * included, keeps its column with it. Not the primary key, nor a field a computed column or the search reads
   * (`TableDef.assertKeepable` throws). With `ifChanged`, the document compared is the one with them.
   */
  keepFields?: readonly ((keyof Doc & string) | (string & {}))[];
};

export type WriteOp = {
  collection: string;
  statements?: SqlStatement[];
  /**
   * For a write SQL cannot do alone: `reads` run first and `build` turns their rows into the
   * statements to commit. The database runs the reads right before the transaction, with no other
   * write in between.
   */
  prepare?: { reads: SqlStatement[]; build: (results: SqlRow[][]) => SqlStatement[] };
  /**
   * Set by collections that use `prepare`, so the database can keep a prepared write out of a
   * transaction that already changes what it reads. `keys` are the rows the op writes when that
   * is known up front; without them it may touch any row.
   */
  tracked?: boolean;
  keys?: string[];
  /** What the call asked for, for plugins. A queue's writes have none: they write no documents. */
  request?: PendingWrite;
  /** Turns the rows its statements returned into the changes it made and the value it resolves to. */
  finish: (results: SqlRow[][]) => { changes?: ChangeMap; value: any };
  /**
   * Writes of other collections that must commit with this one, and before it: what a removal
   * does to the documents that refer to the removed ones (`onDelete`).
   */
  before?: WriteOp[];
  /** Leaves deferred `onDelete` work: the database starts on it once this commits. */
  defers?: boolean;
};

/**
 * Deferred `onDelete` work, one row per relation and removed key that documents referred to when
 * it was removed. What is left of it is not stored: it is whatever still refers to `key`, found
 * through the index the relation needs anyway.
 */
export const ON_DELETE_TABLE_NAME = '_sqlive_ondelete';
const ON_DELETE_TABLE = quoteIdent(ON_DELETE_TABLE_NAME);

export const onDeleteCreateStatement = (): SqlStatement => ({
  sql: `CREATE TABLE IF NOT EXISTS ${ON_DELETE_TABLE} (id INTEGER PRIMARY KEY AUTOINCREMENT, child TEXT NOT NULL, relation TEXT NOT NULL, key)`,
});

/** The oldest piece of deferred `onDelete` work. */
export const nextOnDeleteJobStatement = (): SqlStatement => ({
  sql: `SELECT id, child, relation, key FROM ${ON_DELETE_TABLE} ORDER BY id LIMIT 1`,
});

export type OnDeleteJob = { id: number; child: string; relation: string; key: SqlValue };

/** Whether a relation's `onDelete` is deferred. */
export const isDeferredOnDelete = (rule: OnDelete | OnDeleteOptions | undefined): boolean =>
  typeof rule === 'object' && !!rule && !!rule.deferred;

/** The ops of a write, `before` ones first: the write's own op is the last. */
export const expandOp = (op: WriteOp): WriteOp[] => (op.before?.length ? [...op.before, op] : [op]);

/**
 * SQL for a set of primary keys: the inside of an `IN (...)`, a list of parameters or a sub-select.
 * `values` is set when it is a list.
 */
type KeySet = { sql: string; params: SqlValue[]; values?: SqlValue[] };

/** A relation of another collection into this one, with something to do when its documents go. */
type Referrer = {
  child: Collection<any, any>;
  name: string;
  by: string;
  /** `set` covers `setNull`: a single key becomes `value` (`null` for setNull), or with `many` leaves the array. */
  onDelete: 'cascade' | 'set';
  value: string | number | boolean | null;
  /** Done after the removal, a chunk at a time, instead of in its transaction. */
  deferred: boolean;
  /** With `many`: the side table of the multi index on `by`, and the column it is kept from. */
  multiTable?: string;
  multiColumn?: string;
};

export type CollectionHost = LiveQueryHost & {
  write<T>(op: WriteOp): Promise<T>;
  /** Report every change, even while no live query is running. */
  observed?: boolean;
  /**
   * Other connections share the database: every write reports which keys it changed, so they can
   * be told, even while no live query here runs. Without `observed` or a live query nobody reads
   * the documents, so they are only parsed if asked for.
   */
  shared?: boolean;
  /** From plugins: picks the driver of a planned page. */
  chooseDriver?: (table: TableDef, candidates: DriverCandidate[]) => number | undefined;
  /** From plugins: told about every query compiled. */
  onQuery?: (event: QueryEvent) => void;
};

export type LiveOptions = LiveQueryOptions & PopulateOptions;

declare const viewedValue: unique symbol;
declare const viewedSource: unique symbol;

/**
 * A relation with a `view`, as `RelatedDocs` types it: what reads attach (`Value`), and the
 * documents its `match` tests (`Source`). Type-level only; reads unwrap it.
 */
export type Viewed<Value, Source> = { readonly [viewedValue]: Value; readonly [viewedSource]: Source };

/** What a read attaches for a relation typed `R`. */
type Attached<R> = R extends Viewed<infer Value, any> ? Value : R;

/** The document type a relation's `match` tests: the element of a `many` one, before any view. */
type RelatedDoc<V> = V extends Viewed<any, infer Source> ? Source : V extends readonly (infer D)[] ? D : NonNullable<V>;

declare const nestedRelations: unique symbol;

/**
 * Where `RelatedDocs` keeps the relations of each relation's own documents, by name, for a nested
 * `populate` to be typed. Type-level only.
 */
export type WithNested<Nested> = { readonly [nestedRelations]?: Nested };

/** The relations of the documents that relation `K` of `Rel` attaches. */
type NestedOf<Rel, K> =
  Rel extends WithNested<infer Nested>
    ? unknown extends Nested
      ? Record<string, any>
      : K extends keyof Nested
        ? Nested[K]
        : Record<never, any>
    : Record<string, any>;

/**
 * A relation to attach: its name, or an object to say more.
 *
 * - `match` attaches only the documents that also match it (the schema's own `match` still applies).
 *   As with a schema's `match`, the documents read are not filtered: a `many` relation leaves out
 *   what does not match, and a single one reads as `null`.
 * - `populate` attaches relations of the attached documents in turn, to any depth. Not for a
 *   relation with a `view`.
 *
 * **A live query does not follow what a nested `populate` attaches.** It follows the documents read
 * and the ones attached to them directly. A nested document is read when the document it is attached
 * to is, and stays as it was then until that one is written, or the live query starts again: a
 * change to it delivers nothing, nor does it being stored after it was read as missing (`null`).
 */
export type PopulatePath<P extends string = string, Rel = Record<string, any>> = {
  [K in P]:
    | K
    | {
        path: K;
        match?: Selector<RelatedDoc<K extends keyof Rel ? Rel[K] : any>>;
        populate?: K extends keyof Rel
          ? Rel[K] extends Viewed<any, any>
            ? never
            : readonly PopulatePath<keyof NestedOf<Rel, K> & string, NestedOf<Rel, K>>[]
          : readonly PopulatePath[];
      };
}[P];

/** Entries of `populate` whatever the collection, as `relationsOf` takes them and checks them when it runs. */
export type PopulatePaths = readonly any[];

/** Refuses an option an entry does not have, nested ones included: an inferred type is not checked for those. */
type KnownOptions<P> = P extends string
  ? unknown
  : { readonly [K in Exclude<keyof P, 'path' | 'match' | 'populate'>]: never } & (P extends {
      populate: readonly (infer N)[];
    }
      ? { readonly populate: readonly KnownOptions<N>[] }
      : unknown);

/** What a read of a collection with the relations `Rel` can attach. */
export type PopulateEntry<Rel> = PopulatePath<keyof Rel & string, Rel>;

/**
 * The relations to attach to each document read: see `relations` in `defineCollection`.
 * Relations of the attached documents are attached when asked for too, with a nested `populate`;
 * live queries do not follow those (see {@link PopulatePath}).
 *
 *   populate: ['owner', { path: 'labels', match: { color: 'red' } }]
 *   populate: [{ path: 'task', populate: ['owner'] }]
 */
export type PopulateOptions<P = PopulatePath> = {
  // Nothing of the collection's relations here: `P` is constrained to them where it is inferred. With
  // them, a collection would not be assignable to a `Collection<Doc>` that leaves its relations open.
  populate?: readonly (P & KnownOptions<P>)[];
};

/** The name in an entry of `populate`. */
type PathOf<P> = P extends string ? P : P extends { path: infer K } ? K : never;

/** The nested `populate` entries given for relation `K`. */
type NestedPaths<P, K> = P extends { path: K; populate: readonly (infer N)[] } ? N : never;

/** An attached value (a document, an array of them, or `null`) with its own relations attached. */
type PopulatedValue<Value, Rel, P> = [P] extends [never]
  ? Value
  : Value extends readonly (infer Doc)[]
    ? Populated<Doc, Rel, P>[]
    : Value extends null
      ? Value
      : Populated<Value, Rel, P>;

/** A document with the relations that `P` names (names, or entries of `populate`) attached. */
export type Populated<Doc, Rel, P> = [P] extends [never]
  ? Doc
  : Doc & {
      readonly [K in PathOf<P> & keyof Rel]: PopulatedValue<Attached<Rel[K]>, NestedOf<Rel, K>, NestedPaths<P, K>>;
    };

export type LiveState<Doc> = {
  docs: Doc[];
  status: 'loading' | 'ready' | 'error';
  error?: unknown;
};

/**
 * A live query: its result, kept current as writes commit.
 *
 * The query runs while someone is subscribed. `getSnapshot` returns the same array until the
 * result changes, and documents a change did not touch keep their identity across results, which
 * is what `useSyncExternalStore` and memoised rows need. Treat results as read-only. The methods
 * are bound, so they can be passed on their own.
 */
export interface Live<Doc> {
  /** Calls `listener` with every new result, starting with the current one. Returns the unsubscribe. */
  subscribe(listener: (docs: Doc[]) => void, onError?: (err: unknown) => void): () => void;
  getSnapshot(): Doc[];
  getState(): LiveState<Doc>;
}

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

/** A document a write built in JavaScript, as stored: what its change reads back as. */
type Written = { key: string; doc: any; raw: string };

const EMPTY: any[] = [];
const LOADING: LiveState<any> = { docs: EMPTY, status: 'loading' };

class LiveHandle<Doc> implements Live<Doc> {
  private readonly listeners = new Set<{ next: (docs: Doc[]) => void; error?: (err: unknown) => void }>();
  private state: LiveState<Doc> = LOADING;
  /** Stops what `start` started, while someone is subscribed. */
  private stop?: () => void;

  constructor(private readonly start: (onDocs: (docs: any[]) => void, onError: (err: unknown) => void) => () => void) {
    // Bound, so they can be handed over alone: `useSyncExternalStore(live.subscribe, live.getSnapshot)`.
    this.subscribe = this.subscribe.bind(this);
    this.getSnapshot = this.getSnapshot.bind(this);
    this.getState = this.getState.bind(this);
  }

  subscribe(listener: (docs: Doc[]) => void, onError?: (err: unknown) => void): () => void {
    const entry = { next: listener, error: onError };
    this.listeners.add(entry);
    if (!this.stop) {
      this.stop = this.start(
        (docs) => {
          this.state = { docs, status: 'ready' };
          this.listeners.forEach((l) => l.next(docs));
        },
        (error) => {
          this.state = { docs: this.state.docs, status: 'error', error };
          this.listeners.forEach((l) => l.error?.(error));
        }
      );
    } else if (this.state.status === 'ready') {
      listener(this.state.docs);
    }
    return () => {
      if (!this.listeners.delete(entry) || this.listeners.size || !this.stop) return;
      const stop = this.stop;
      this.stop = undefined;
      this.state = LOADING;
      stop();
    };
  }

  getSnapshot(): Doc[] {
    return this.state.docs;
  }

  getState(): LiveState<Doc> {
    return this.state;
  }
}

const chunk = <T>(items: T[], size: number): T[][] => {
  const chunks: T[][] = [];
  for (let i = 0; i < items.length; i += size) chunks.push(items.slice(i, i + size));
  return chunks;
};

const placeholders = (count: number) => new Array(count).fill('?').join(', ');

const UPDATE_OPERATORS = ['$set', '$unset', '$inc', '$pull'] as const;
type UpdateOperator = (typeof UPDATE_OPERATORS)[number];

/** A relation's `match`, as a function, against the collection it reads from. */
const compileMatch = (def: TableDef, match: Selector) => compileQuery(def, { selector: match }).match;

/** `$set` / `$inc` / `$unset` / `$pull` applied in JavaScript, with the meaning the SQL path gives them. */
const applyUpdate = (doc: any, update: UpdateQuery): any => {
  const next = { ...doc };
  const walk = (path: string, create: boolean): { parent: any; key: string } | undefined => {
    const segments = path.split('.');
    let parent = next;
    for (let i = 0; i < segments.length - 1; i++) {
      const child = parent[segments[i]];
      if (child === null || typeof child !== 'object' || Array.isArray(child)) {
        if (!create) return undefined;
        parent[segments[i]] = {};
      } else {
        parent[segments[i]] = { ...child };
      }
      parent = parent[segments[i]];
    }
    return { parent, key: segments[segments.length - 1] };
  };
  (['$set', '$inc'] as const).forEach((op) => {
    const fields: Record<string, any> = update[op] || {};
    Object.keys(fields).forEach((path) => {
      const { parent, key } = walk(path, true)!;
      if (op === '$set') parent[key] = fields[path] === undefined ? null : fields[path];
      else parent[key] = (typeof parent[key] === 'number' ? parent[key] : 0) + Number(fields[path]);
    });
  });
  Object.keys(update.$unset || {}).forEach((path) => {
    const target = walk(path, false);
    if (target) delete target.parent[target.key];
  });
  Object.keys(update.$pull || {}).forEach((path) => {
    const target = walk(path, false);
    const list = target?.parent[target.key];
    if (!Array.isArray(list)) return;
    const values = pullValues(path, (update.$pull as any)[path]);
    target!.parent[target!.key] = list.filter((item) => !values.includes(item));
  });
  return next;
};

/** The values `$pull` takes out of an array: one value, or `{ $in: [...] }`. Numbers and strings only. */
const pullValues = (path: string, operand: unknown): (string | number)[] => {
  const values =
    operand !== null && typeof operand === 'object' && !Array.isArray(operand) && '$in' in operand
      ? (operand as { $in: unknown }).$in
      : [operand];
  if (!Array.isArray(values) || values.some((v) => typeof v !== 'number' && typeof v !== 'string')) {
    throw new SqliveQueryError(`$pull ${path}: give a number, a string, or { $in: [...] } of them`);
  }
  return values as (string | number)[];
};

/**
 * One collection over a SQLite table.
 *
 * Writes do not read first. An upsert is one `INSERT ... ON CONFLICT DO UPDATE`; a patch is one
 * `UPDATE ... SET _data = json_set(...)` that returns the new document through `RETURNING`. Live
 * queries learn what changed from those results, not from a read-back. The exception is a write a
 * computed field follows but cannot be computed from alone (any write, for one that does not
 * declare its `deps`): SQL cannot run its function, so such a patch or update reads the document,
 * applies the change in JavaScript and writes it back, inside the same commit window.
 */
export class Collection<Doc = any, Rel = Record<string, any>> implements RelationSource {
  private readonly liveQueries = new Set<LiveQuery>();
  /** Told about every commit around the live queries: the relations of other collections' reads. */
  private readonly watchers = new Set<CollectionWatcher>();
  /** Every document, with `cache: 'memory'`, from when the database opens. */
  private memory?: Map<string, Doc>;
  /** The schema's relations, once the database has joined them to their collections. */
  private relations = new Map<string, ResolvedRelation>();
  /** Relations of other collections into this one with an `onDelete`. */
  private readonly referrers: Referrer[] = [];
  /** This collection's own relations with a deferred `onDelete`, by name. */
  private readonly deferredReferrers = new Map<string, Referrer>();
  private readonly table: string;
  private readonly pk: string;
  private readonly data = quoteIdent(DATA_COLUMN);
  /** What a statement selects to read documents back: the JSON and the `inResult` columns. */
  private readonly doc: string;

  constructor(
    private host: CollectionHost,
    readonly def: TableDef
  ) {
    this.table = quoteIdent(def.name);
    this.pk = quoteIdent(def.primaryPath);
    this.doc = `${this.data} AS d${def.resultColumns()}`;
  }

  get name(): string {
    return this.def.name;
  }

  /** The same collection, writing through another host. Live queries stay shared. */
  withHost(host: CollectionHost): Collection<Doc, Rel> {
    const bound: Collection<Doc, Rel> = Object.create(this);
    bound.host = host;
    return bound;
  }

  /**
   * A commit changed this collection, in three steps the database runs for every collection of the
   * commit in turn: `changing` for all of them, then `notify`, then `changed`. So the memory copy
   * and the caches of relations are current before any live query delivers a result.
   */
  changing(changes: ChangeMap | null) {
    if (this.memory && changes) {
      const memory = this.memory;
      changes.forEach((change, key) => (change ? memory.set(key, change.doc) : memory.delete(key)));
    }
    this.watchers.forEach((watcher) => watcher.before(changes));
  }

  /** Called by the database after a transaction that touched this collection commits. */
  notify(changes: ChangeMap) {
    this.liveQueries.forEach((query) => query.onChanges(changes));
  }

  changed(changes: ChangeMap | null) {
    this.watchers.forEach((watcher) => watcher.after(changes));
  }

  // ------------------------------------------------------------------ relations

  /** Loads every document into memory, for a collection with `cache: 'memory'`. The database calls it. */
  async loadMemory(): Promise<void> {
    const rows = await this.host.read({ sql: `SELECT ${this.pk} AS k, ${this.doc} FROM ${this.table}` });
    this.memory = new Map(rows.map((row) => [String(row.k), this.def.parse(row)]));
  }

  get inMemory(): boolean {
    return this.memory !== undefined;
  }

  /**
   * The document with this key, from memory, synchronously: `null` when there is none. Only for a
   * collection with `cache: 'memory'`. The object is shared with every read: treat it as read-only.
   */
  cached(key: Key): Doc | null {
    if (!this.memory) throw new SqliveError(`collection ${this.def.name}: cached() needs cache: 'memory'`);
    return this.memory.get(String(this.def.keyParam(key))) ?? null;
  }

  /** Every document, from memory, in no particular order. Only for a collection with `cache: 'memory'`. */
  cachedAll(): Doc[] {
    if (!this.memory) throw new SqliveError(`collection ${this.def.name}: cachedAll() needs cache: 'memory'`);
    return [...this.memory.values()];
  }

  /** @internal For relations into this collection. */
  memoryDoc(key: string): Doc | null | undefined {
    return this.memory?.get(key) ?? null;
  }

  /** @internal For relations into this collection: the stored documents with these keys, by key. */
  async readByKeys(keys: string[]): Promise<Map<string, Doc>> {
    const found = new Map<string, Doc>();
    for (const part of chunk(
      keys.map((key) => this.def.keyParam(key)),
      IDS_PER_STATEMENT
    )) {
      const rows = await this.host.read({
        sql: `SELECT ${this.pk} AS k, ${this.doc} FROM ${this.table} WHERE ${this.pk} IN (${placeholders(part.length)})`,
        params: part,
      });
      rows.forEach((row) => found.set(String(row.k), this.def.parse(row)));
    }
    return found;
  }

  /** @internal Watches commits to this collection, for relations into it. Returns the unwatch. */
  watch(watcher: CollectionWatcher): () => void {
    this.watchers.add(watcher);
    return () => this.watchers.delete(watcher);
  }

  /** @internal Joins the schema's relations to their collections. The database calls it once it has them all. */
  linkRelations(collectionOf: (name: string) => Collection<any, any> | undefined) {
    const relations = this.def.schema.relations || {};
    this.relations = new Map(
      Object.keys(relations).map((name) => {
        const { from, many = false, match, view } = relations[name];
        const source = collectionOf(from);
        if (!source) throw new SqliveError(`collection ${this.def.name}: relation ${name}: unknown collection ${from}`);
        const read = this.def.relationKeyReaders.get(name)!;
        const resolved: ResolvedRelation = {
          name,
          many,
          source,
          keysOf: (doc) => relationKeys(doc, read, many, source.def),
          match: match ? compileMatch(source.def, match) : undefined,
          view,
        };
        const rule = relations[name].onDelete ?? 'nothing';
        const onDelete = typeof rule === 'object' && rule ? rule.action : rule;
        if (onDelete !== 'nothing') {
          const referrer = this.referrerOf(name, onDelete, rule, isDeferredOnDelete(rule));
          source.addReferrer(referrer);
          if (referrer.deferred) this.deferredReferrers.set(name, referrer);
        }
        return [name, resolved];
      })
    );
  }

  /** Checks that a relation's `onDelete` can be done, in SQL and through an index. */
  private referrerOf(
    name: string,
    onDelete: OnDelete | OnDeleteOptions['action'],
    rule: OnDelete | OnDeleteOptions,
    deferred: boolean
  ): Referrer {
    const { by, many = false } = this.def.schema.relations![name];
    const fail = (why: string): never => {
      throw new SqliveError(`collection ${this.def.name}: relation ${name}: onDelete '${onDelete}' ${why}`);
    };
    if (onDelete !== 'cascade' && onDelete !== 'setNull' && onDelete !== 'set') {
      fail('is not one of nothing, cascade, setNull, set');
    }
    let value: Referrer['value'] = null;
    if (onDelete === 'set') {
      const given = (rule as { value?: unknown }).value;
      if (many) fail(`cannot be used with many: setNull takes the key out of the array`);
      if (!['string', 'number', 'boolean'].includes(typeof given))
        fail('needs a value: a string, a number or a boolean');
      value = given as string | number | boolean;
      const kind = this.def.schema.fields[by]?.kind;
      const expected =
        kind === 'int' || kind === 'float' ? 'number' : kind === 'string' || kind === 'boolean' ? kind : undefined;
      if (expected && typeof value !== expected) fail(`needs a ${expected} value for ${by}`);
    }
    const field = this.def.schema.fields[by];
    let multiTable: string | undefined;
    let multiColumn: string | undefined;
    if (many) {
      const multi = this.def.multis.find((m) => m.path === by && !m.elementPath.length);
      if (!multi) fail(`needs a multi index on ${by}, to find the documents that refer to a removed one`);
      multiTable = multi!.table;
      multiColumn = multi!.column;
    } else if (by !== this.def.primaryPath && !this.def.indexes.some((index) => index[0] === by)) {
      fail(`needs an index that starts with ${by}, to find the documents that refer to a removed one`);
    }
    if (onDelete !== 'cascade') {
      if (field.compute) fail(`cannot change ${by}: it is computed`);
      if (by === this.def.primaryPath) fail(`cannot change ${by}: it is the primary key`);
      if (onDelete === 'setNull' && !many && !field.nullable) fail(`needs ${by} to be nullable`);
      if (this.updateNeedsDoc(this.setUpdate(by, many, value))) {
        fail(`cannot be done in SQL: ${by} feeds a computed field without deps or search text made in JavaScript`);
      }
    }
    return {
      child: this,
      name,
      by,
      onDelete: onDelete === 'cascade' ? 'cascade' : 'set',
      value,
      deferred,
      multiTable,
      multiColumn,
    };
  }

  /** What `setNull` and `set` write: `by` becomes `value`, or with `many` loses the removed keys. */
  private setUpdate(by: string, many: boolean, value: Referrer['value']) {
    return many ? { $pull: { [by]: { $in: [] } } } : { $set: { [by]: value } };
  }

  /** @internal A relation of another collection into this one has an `onDelete`. */
  addReferrer(referrer: Referrer) {
    this.referrers.push(referrer);
  }

  /** @internal The collections a removal here cascades to, for the database's check for cycles. */
  cascadesTo(): Collection<any, any>[] {
    return this.referrers.filter((r) => r.onDelete === 'cascade').map((r) => r.child);
  }

  /** The documents here that refer, through `referrer`, to a key of `keys`. */
  private referringTo(referrer: Referrer, keys: KeySet): KeySet {
    if (referrer.multiTable) {
      return {
        sql: `${this.pk} IN (SELECT ${quoteIdent(SIDE_KEY)} FROM ${quoteIdent(referrer.multiTable)} WHERE ${quoteIdent(SIDE_VALUE)} IN (${keys.sql}))`,
        params: keys.params,
      };
    }
    return { sql: `${quoteIdent(referrer.by)} IN (${keys.sql})`, params: keys.params };
  }

  /**
   * A select of the primary keys (as `k`) of the documents here that refer, through `referrer`, to
   * the one key `value` (SQL: a parameter or a column), straight from the index the relation needs:
   * the side table of a multi index, or an index that starts with `by`.
   */
  private referringKeys(referrer: Referrer, value: string): string {
    return referrer.multiTable
      ? `SELECT ${quoteIdent(SIDE_KEY)} AS k FROM ${quoteIdent(referrer.multiTable)} WHERE ${quoteIdent(SIDE_VALUE)} = ${value}`
      : `SELECT ${this.pk} AS k FROM ${this.table} WHERE ${quoteIdent(referrer.by)} = ${value}`;
  }

  /**
   * What removing the documents with these keys does elsewhere, as ops to run before the removal
   * itself: the parent rows are still there for sub-selects to read. A cascade runs what cascades
   * from it first.
   */
  private onDeleteOps(keys: KeySet): WriteOp[] {
    const ops: WriteOp[] = [];
    for (const referrer of this.referrers) {
      const child = referrer.child;
      if (referrer.deferred) {
        // A note per removed key that something refers to; the work itself comes after the commit.
        const removed: SqlStatement = keys.values
          ? { sql: 'SELECT value FROM json_each(?)', params: [JSON.stringify(keys.values)] }
          : { sql: keys.sql, params: keys.params };
        const refers = child.referringKeys(referrer, 'removed.k');
        ops.push({
          collection: child.def.name,
          defers: true,
          statements: [
            {
              sql:
                `WITH removed(k) AS (${removed.sql}) ` +
                `INSERT INTO ${ON_DELETE_TABLE} (child, relation, key) SELECT ?, ?, k FROM removed ` +
                `WHERE EXISTS (${refers})`,
              params: [...(removed.params || []), child.def.name, referrer.name],
            },
          ],
          finish: () => ({ value: undefined }),
        });
        continue;
      }
      const where = child.referringTo(referrer, keys);
      if (referrer.onDelete === 'cascade') {
        ops.push(
          ...child.onDeleteOps({
            sql: `SELECT ${child.pk} FROM ${child.table} WHERE ${where.sql}`,
            params: where.params,
          })
        );
        ops.push({
          collection: child.def.name,
          tracked: child.def.tracked,
          statements: [
            { sql: `DELETE FROM ${child.table} WHERE ${where.sql} RETURNING ${child.pk} AS k`, params: where.params },
          ],
          finish: (results) => ({ changes: child.removalsFromRows(results), value: undefined }),
        });
      } else {
        const many = !!referrer.multiTable;
        const update = child.setUpdate(referrer.by, many, referrer.value);
        ops.push({
          collection: child.def.name,
          tracked: child.def.tracked,
          statements: [child.updateStatement(update, where, many ? new Map([[referrer.by, keys]]) : undefined)],
          finish: ([rows]) => ({ changes: child.changesFromRows(rows), value: undefined }),
        });
      }
    }
    return ops;
  }

  /**
   * @internal One chunk of deferred `onDelete` work of one of this collection's relations: up to
   * `size` documents that still refer to the removed key are set null or removed. The note goes
   * in the same transaction once nothing refers to the key any more. Resolves once committed.
   */
  async runOnDeleteJob(job: OnDeleteJob, size: number): Promise<void> {
    const referrer = this.deferredReferrers.get(job.relation);
    const finish = () => ({ value: undefined });
    if (!referrer) {
      // The schema changed since: the relation is gone, or no longer deferred.
      await this.host.write({
        collection: this.def.name,
        statements: [{ sql: `DELETE FROM ${ON_DELETE_TABLE} WHERE id = ?`, params: [job.id] }],
        finish,
      });
      return;
    }
    const key = job.key;
    if (referrer.onDelete === 'set' && !referrer.multiTable && toSqlValue(referrer.value) === key) {
      // A removed document whose key is the value written: setting it would leave the documents
      // referring to it still, and the work would never end. They already hold that value.
      await this.host.write({
        collection: this.def.name,
        statements: [{ sql: `DELETE FROM ${ON_DELETE_TABLE} WHERE id = ?`, params: [job.id] }],
        finish,
      });
      return;
    }
    const referring: SqlStatement = { sql: this.referringKeys(referrer, '?'), params: [key] };
    const rows = await this.host.read({ sql: `${referring.sql} LIMIT ${Math.max(1, size)}`, params: referring.params });
    const done: SqlStatement = {
      sql: `DELETE FROM ${ON_DELETE_TABLE} WHERE id = ? AND NOT EXISTS (${referring.sql} LIMIT 1)`,
      params: [job.id, ...referring.params!],
    };
    if (!rows.length) {
      await this.host.write({ collection: this.def.name, statements: [done], finish });
      return;
    }
    // Read before the write, so checked again in it: a document changed in between may no longer refer.
    const stillRefers = referrer.multiColumn
      ? `EXISTS (SELECT 1 FROM json_each(${quoteIdent(referrer.multiColumn)}) WHERE value = ?)`
      : `${quoteIdent(referrer.by)} = ?`;
    const where = {
      sql: `${this.pk} IN (SELECT value FROM json_each(?)) AND ${stillRefers}`,
      params: [JSON.stringify([...new Set(rows.map((row) => row.k))]), key],
    };
    if (referrer.onDelete === 'cascade') {
      await this.host.write({
        collection: this.def.name,
        tracked: this.def.tracked,
        statements: [
          { sql: `DELETE FROM ${this.table} WHERE ${where.sql} RETURNING ${this.pk} AS k`, params: where.params },
          done,
        ],
        finish: (results) => ({ changes: this.removalsFromRows(results), value: undefined }),
        before: this.referrers.length
          ? this.onDeleteOps({ sql: `SELECT ${this.pk} FROM ${this.table} WHERE ${where.sql}`, params: where.params })
          : undefined,
      });
      return;
    }
    const many = !!referrer.multiTable;
    const update = this.setUpdate(referrer.by, many, referrer.value);
    await this.host.write({
      collection: this.def.name,
      tracked: this.def.tracked,
      statements: [
        this.updateStatement(update, where, many ? new Map([[referrer.by, { sql: '?', params: [key] }]]) : undefined),
        done,
      ],
      finish: ([rows]) => ({ changes: this.changesFromRows(rows), value: undefined }),
    });
  }

  /** @internal The relations `paths` name, as reads attach them. */
  relationsOf(paths: PopulatePaths | undefined): ResolvedRelation[] {
    if (!paths || !paths.length) return [];
    const resolved = new Map<string, ResolvedRelation>();
    /** Names given with a `match` or a `populate`: given again, which one holds would be ambiguous. */
    const detailed = new Set<string>();
    for (const entry of paths as readonly PopulatePath[]) {
      const name = typeof entry === 'string' ? entry : entry?.path;
      const relation = typeof name === 'string' ? this.relations.get(name) : undefined;
      if (!relation) throw new SqliveQueryError(`collection ${this.def.name} has no relation ${String(name)}`);
      const { match, populate } = typeof entry === 'string' ? ({} as Exclude<typeof entry, string>) : entry;
      const matches = !!match && Object.keys(match).length > 0;
      const nested = relation.source.relationsOf(populate);
      const plain = !matches && !nested.length;
      if (resolved.has(relation.name)) {
        if (plain && !detailed.has(relation.name)) continue;
        throw new SqliveQueryError(
          `populate names relation ${relation.name} more than once, with a match or a populate`
        );
      }
      if (plain) {
        resolved.set(relation.name, relation);
        continue;
      }
      if (nested.length && relation.view) {
        throw new SqliveQueryError(
          `collection ${this.def.name}: relation ${relation.name} has a view: its documents cannot be populated in turn`
        );
      }
      detailed.add(relation.name);
      // A relation of its own: the live populator keys its cache by relation.
      const own: ResolvedRelation = { ...relation };
      if (matches) {
        const schemaMatch = relation.match;
        const extra = compileMatch(relation.source.def, match!);
        own.match = schemaMatch ? (doc) => schemaMatch(doc) && extra(doc) : extra;
      }
      if (nested.length) own.nested = nested;
      resolved.set(relation.name, own);
    }
    return [...resolved.values()];
  }

  private async populated<T>(docs: T[], options: { populate?: PopulatePaths } | undefined): Promise<T[]> {
    const relations = this.relationsOf(options?.populate);
    if (relations.length) await populateDocs(docs, relations);
    return docs;
  }

  /**
   * Brings live queries up to date after rows changed outside this database: written by another
   * tab, or with raw SQL through `db.driver`. Given `keys`, re-reads those rows and applies them like
   * a local commit (removed when gone); without them, or with many, re-runs every live query.
   */
  async refresh(keys?: Key[] | null): Promise<void> {
    if (!this.liveQueries.size && !this.watchers.size && !this.memory) return;
    if (!keys || keys.length > REFRESH_KEYS_MAX) {
      if (this.memory) await this.loadMemory();
      this.changing(null);
      this.liveQueries.forEach((query) => query.refresh());
      this.changed(null);
      return;
    }
    if (!keys.length) return;
    const changes: ChangeMap = new Map(keys.map((key) => [String(key), null]));
    for (const part of chunk(
      keys.map((key) => this.def.keyParam(key)),
      IDS_PER_STATEMENT
    )) {
      const rows = await this.host.read({
        sql: `SELECT ${this.pk} AS k, ${this.doc} FROM ${this.table} WHERE ${this.pk} IN (${placeholders(part.length)})`,
        params: part,
      });
      rows.forEach((row) => changes.set(String(row.k), { raw: row.d, doc: this.def.parse(row) }));
    }
    this.changing(changes);
    this.notify(changes);
    this.changed(changes);
  }

  private get watched(): boolean {
    return this.readsDocs || !!this.host.shared;
  }

  /** Whether a change's document will be read: otherwise it is parsed only if someone asks. */
  private get readsDocs(): boolean {
    return this.liveQueries.size > 0 || this.watchers.size > 0 || !!this.memory || !!this.host.observed;
  }

  /** The change a row read back makes: `d` and the `inResult` columns. */
  private change(row: SqlRow): NonNullable<ChangedDoc> {
    const def = this.def;
    const raw: string = row.d;
    if (this.readsDocs) return { raw, doc: def.parse(row) };
    let doc: any;
    return {
      raw,
      get doc() {
        return (doc ??= def.parse(row));
      },
    };
  }

  private parseRows(rows: SqlRow[]): Doc[] {
    return rows.map((row) => this.def.parse(row));
  }

  private compile(query: Query<Doc> | undefined): CompiledQuery {
    const choose = this.host.chooseDriver;
    return compileQuery(this.def, query || {}, choose ? { chooseDriver: (c) => choose(this.def, c) } : {});
  }

  private report(kind: QueryEvent['kind'], statement: SqlStatement, compiled?: CompiledQuery) {
    this.host.onQuery?.({ collection: this.def.name, kind, statement, driver: compiled?.driver });
  }

  private op(
    request: DistributiveOmit<PendingWrite, 'collection'>,
    op: Omit<WriteOp, 'collection' | 'tracked' | 'request'>
  ): WriteOp {
    const collection = this.def.name;
    return { collection, tracked: this.def.tracked, request: { collection, ...request } as PendingWrite, ...op };
  }

  // ------------------------------------------------------------------ reads

  async get<const P extends PopulateEntry<Rel> = never>(
    key: Key,
    options?: PopulateOptions<P>
  ): Promise<Populated<Doc, Rel, P> | null> {
    const rows = await this.host.read({
      sql: `SELECT ${this.doc} FROM ${this.table} WHERE ${this.pk} = ?`,
      params: [this.def.keyParam(key)],
    });
    if (!rows.length) return null;
    return (await this.populated([this.def.parse(rows[0])], options))[0];
  }

  async find<const P extends PopulateEntry<Rel> = never>(
    query?: Query<Doc>,
    options?: PopulateOptions<P>
  ): Promise<Populated<Doc, Rel, P>[]> {
    const compiled = this.compile(query);
    const statement = selectStatement(this.def, compiled);
    if (this.host.onQuery) this.report('find', statement, compiled);
    return this.populated(this.parseRows(await this.host.read(statement)) as any[], options);
  }

  /**
   * How SQLite will answer `find(query)`: the statement, its plan, the condition that drives it,
   * and warnings for steps whose cost grows with the table (a full scan, a sort of every match).
   */
  async explain(query?: Query<Doc>): Promise<Explanation> {
    const compiled = this.compile(query);
    const { sql, params = [] } = selectStatement(this.def, compiled);
    const lines = planLines(await this.host.read({ sql: `EXPLAIN QUERY PLAN ${sql}`, params }));
    return {
      sql,
      params,
      plan: lines.map(({ depth, detail }) => `${'  '.repeat(depth)}${detail}`),
      driver: compiled.driver,
      candidates: compiled.candidates || [],
      warnings: planWarnings(lines, !!compiled.plan),
    };
  }

  async findOne<const P extends PopulateEntry<Rel> = never>(
    query?: Query<Doc>,
    options?: PopulateOptions<P>
  ): Promise<Populated<Doc, Rel, P> | null> {
    return (await this.find<P>({ ...query, limit: 1 }, options))[0] ?? null;
  }

  /** Order follows the keys' storage order, not `keys`. */
  async findByIds<const P extends PopulateEntry<Rel> = never>(
    keys: Key[],
    options?: PopulateOptions<P>
  ): Promise<Populated<Doc, Rel, P>[]> {
    const docs: any[] = [];
    for (const part of chunk(
      keys.map((key) => this.def.keyParam(key)),
      IDS_PER_STATEMENT
    )) {
      const rows = await this.host.read({
        sql: `SELECT ${this.doc} FROM ${this.table} WHERE ${this.pk} IN (${placeholders(part.length)})`,
        params: part,
      });
      for (const doc of this.parseRows(rows)) docs.push(doc);
    }
    return this.populated(docs, options);
  }

  /**
   * Attaches relations to documents that were not read from this collection: documents of its
   * shape that come from elsewhere and are shown before, or without, being stored. Returns
   * copies; the documents given are not changed.
   *
   *   const found = await searchTasksElsewhere('report');
   *   const shown = await tasks.populate(found, { populate: ['labels'] });
   */
  async populate<const P extends PopulateEntry<Rel> = never>(
    docs: readonly Doc[],
    options: PopulateOptions<P>
  ): Promise<Populated<Doc, Rel, P>[]> {
    return this.populated(
      docs.map((doc) => ({ ...doc })),
      options
    ) as Promise<Populated<Doc, Rel, P>[]>;
  }

  /** Counts every match. `limit`, `skip` and cursors are ignored. */
  async count(query?: Pick<Query<Doc>, 'selector'>): Promise<number> {
    const { where, params } = compileSelector(this.def, query?.selector);
    const statement = { sql: `SELECT COUNT(*) AS c FROM ${this.table} WHERE ${where}`, params };
    if (this.host.onQuery) this.report('count', statement);
    const rows = await this.host.read(statement);
    return Number(rows[0]?.c || 0);
  }

  /**
   * The cursor of a document under a sort: what `startAfter` takes to continue right after it.
   * `find({ ...query, startAfter: tasks.cursorOf(lastRow, query.sort) })` is the next page.
   */
  cursorOf(doc: Doc, sort?: Query<Doc>['sort']): unknown[] {
    return this.compile({ sort }).cursorOf(doc);
  }

  /**
   * A live query. Nothing runs until it is subscribed to. With `populate`, the relations stay
   * current too: a change to a document the result refers to delivers new objects for the rows
   * that show it, and only those. What a nested `populate` attaches does not: a change to it
   * delivers nothing (see {@link PopulatePath}).
   */
  live<const P extends PopulateEntry<Rel> = never>(
    query?: Query<Doc>,
    options?: LiveQueryOptions & PopulateOptions<P>
  ): Live<Populated<Doc, Rel, P>> {
    const relations = this.relationsOf(options?.populate);
    const visible = query?.limit ?? undefined;
    // Rows held beyond the page, so a row leaving it rarely needs a query. Not with an offset:
    // there every change re-runs the query anyway.
    const held = visible === undefined || query?.skip ? visible : visible + liveBufferSize(visible, options);
    const compiled = this.compile({ ...query, limit: held });
    const select = selectStatement(this.def, compiled);
    return new LiveHandle<Populated<Doc, Rel, P>>((onDocs, onError) => {
      if (this.host.onQuery) this.report('live', select, compiled);
      const populator = relations.length
        ? new LivePopulator(relations, onDocs, onError, options?.throttleMs)
        : undefined;
      const liveQuery = new LiveQuery(
        this.host,
        compiled,
        select,
        this.def.primaryPath,
        populator ? (docs) => populator.onResult(docs) : onDocs,
        onError,
        // With relations, the populator throttles what reaches the listeners, whichever side changed.
        populator ? { ...options, throttleMs: undefined } : options,
        visible
      );
      this.liveQueries.add(liveQuery);
      liveQuery.start();
      return () => {
        liveQuery.stop();
        populator?.stop();
        this.liveQueries.delete(liveQuery);
      };
    });
  }

  /**
   * Full-text search over the fields the schema lists under `search`.
   *
   *   const hits = await tasks.search('echeance', { limit: 20 });
   *   hits[0].fields; // ['title']
   *   highlight(hits[0].doc.title, hits[0].ranges.title); // 'Corriger l’<mark>échéance</mark> du rapport'
   *
   * Case is ignored on both sides, and with the default `normalize: 'fold'` accents too (`đ` is
   * `d`). Each typed word matches the start of a word, in any order; substring fields also match
   * any run of 3 or more characters. Not live: search again when the text changes.
   *
   * `populate` attaches relations to each hit's `doc`, as reads do: with `groupBy`, to the best
   * match of each group.
   */
  async search<const P extends PopulateEntry<Rel> = never>(
    text: string,
    options: SearchOptions<Doc> & PopulateOptions<P> = {}
  ): Promise<SearchHit<Populated<Doc, Rel, P>>[]> {
    // Before the query runs: a relation the schema does not declare fails the search.
    const relations = this.relationsOf(options.populate);
    const choose = this.host.chooseDriver;
    const compiled = compileSearch(this.def, text, options, choose ? { chooseDriver: (c) => choose(this.def, c) } : {});
    if (!compiled) return [];
    const hits = searchHits<any>(this.def, compiled, await this.host.read(compiled.statement));
    if (relations.length)
      await populateDocs(
        hits.map((hit) => hit.doc),
        relations
      );
    return hits;
  }

  /**
   * A live window over a sorted query, for a virtualised list: it pages by cursor and keeps only
   * the pages on screen live. See `WindowQuery`.
   */
  window<const P extends PopulateEntry<Rel> = never>(
    query: Query<Doc>,
    options: WindowOptions<P>
  ): WindowQuery<Populated<Doc, Rel, P>> {
    return new WindowQuery<any>(this as Collection<any>, query, options as WindowOptions<any>);
  }

  // ------------------------------------------------------------------ writes

  /**
   * Inserts the document unless one with the same primary key is stored. Resolves to whether it
   * was inserted; an existing document is left as it is.
   */
  async insert(doc: Doc): Promise<boolean> {
    return (await this.bulkInsert([doc])).length > 0;
  }

  /**
   * Inserts the documents whose primary key is not stored yet, and leaves the others as they are.
   * Resolves to the keys of the documents inserted, in the order given, so the ones missing from
   * it were already there. Of two documents with the same key in one call, the first is inserted.
   *
   *   const inserted = new Set(await jobs.bulkInsert(newJobs));
   *   const duplicates = newJobs.filter((job) => !inserted.has(job.id));
   */
  async bulkInsert(docs: Doc[]): Promise<Key[]> {
    if (!docs.length) return [];
    const normalized: Doc[] = [];
    const seen = new Set<string>();
    for (const input of docs) {
      const doc = this.def.normalizeDoc(input);
      const key = String(this.def.keyParam(doc[this.def.primaryPath]));
      if (seen.has(key)) continue;
      seen.add(key);
      normalized.push(doc);
    }
    const indexed = normalized.map((doc) => ({ doc, raw: JSON.stringify(doc) }));
    return this.host.write<Key[]>(
      this.op(
        { kind: 'insert', docs: normalized },
        {
          keys: this.def.tracked ? [...seen] : undefined,
          statements: [
            {
              // An existing row is never replaced: only the rows inserted come back.
              sql: this.def.upsertSql({ onlyIf: '0', returning: true }),
              batchParams: this.def.inKeyOrder(indexed.map(({ doc, raw }) => this.def.upsertParams(doc, raw))),
            },
            ...this.def.searchWrites(indexed, { conditional: true }),
          ],
          finish: ([rows]) => {
            // The rows come back in the order written, which is the key order: give them in the order given.
            const inserted = new Map(rows.map((row) => [String(row.k), row.k as Key]));
            return {
              changes: this.changesFromRows(rows),
              value: [...seen].flatMap((key) => (inserted.has(key) ? [inserted.get(key)!] : [])),
            };
          },
        }
      )
    );
  }

  /**
   * Inserts the document, or replaces the one with the same primary key. Resolves to whether it
   * was written, which is always the case without `ifNewer` or `ifChanged`.
   */
  async upsert(doc: Doc, options?: UpsertOptions<Doc>): Promise<boolean> {
    return (await this.bulkUpsert([doc], options)) > 0;
  }

  /** Resolves to how many documents were written: all of them without `ifNewer` or `ifChanged`. */
  async bulkUpsert(docs: Doc[], options?: UpsertOptions<Doc>): Promise<number> {
    if (!docs.length) return 0;
    const ifNewer = options?.ifNewer as string | undefined;
    const ifChanged = !!options?.ifChanged;
    const keepFields = options?.keepFields?.length ? (options.keepFields as readonly string[]) : undefined;
    // Built first: a field that cannot be compared or kept throws before anything is queued.
    if (keepFields) this.def.assertKeepable(keepFields);
    const conditions = [
      ...(ifNewer ? [this.def.notOlderCondition(ifNewer)] : []),
      ...(ifChanged ? [this.def.changedCondition(keepFields)] : []),
    ];
    const conditional = conditions.length > 0;
    // A kept field changes the document stored from the one given: the changes are told from what is stored
    const returning = conditional || !!keepFields;
    const sql = returning
      ? this.def.upsertSql({
          ...(conditional ? { onlyIf: conditions.join(' AND ') } : {}),
          returning: true,
          keepFields,
        })
      : this.def.upsertSql();
    const batchParams: SqlValue[][] = [];
    const written: Written[] = [];
    const normalized: Doc[] = [];
    const indexed: { doc: any; raw: string }[] = [];
    for (const input of docs) {
      const doc = this.def.normalizeDoc(input);
      const raw = JSON.stringify(doc);
      batchParams.push(this.def.upsertParams(doc, raw));
      written.push({ key: String(doc[this.def.primaryPath]), doc, raw });
      normalized.push(doc);
      indexed.push({ doc, raw });
    }
    return this.host.write<number>(
      this.op(
        {
          kind: 'upsert',
          docs: normalized,
          ...(ifNewer ? { ifNewer } : {}),
          ...(ifChanged ? { ifChanged } : {}),
          ...(keepFields ? { keepFields } : {}),
        },
        {
          keys: this.def.tracked ? written.map((w) => w.key) : undefined,
          statements: [
            { sql, batchParams: this.def.inKeyOrder(batchParams) },
            ...this.def.searchWrites(indexed, { conditional }),
          ],
          // With a condition, only the rows that came back were written.
          finish: returning
            ? ([rows]) => ({ changes: this.changesFromRows(rows), value: rows.length })
            : () => ({ changes: this.changesFromWritten(written), value: written.length }),
        }
      )
    );
  }

  /**
   * Reads the document, passes it to `fn` and stores what `fn` returns, without losing a write
   * made in between: for a change `patch` and `update` cannot express, such as adding to an array.
   *
   *   await tasks.modify(id, (task) => task && { ...task, label_ids: [...task.label_ids, 3] });
   *
   * `fn` gets the stored document, or `null` when there is none, and returns the document to
   * store, or `undefined` / `null` to leave things as they are (so `task && {...}` reads well).
   * It must be synchronous, and may run more than once: the document is written only if it is
   * still the one `fn` saw, and when another write got there first (another tab, a write issued in
   * the same tick), it runs again on the new one. The document passed in is a fresh copy, so `fn`
   * may change it and return it.
   *
   * Resolves to the stored document afterwards. Not available inside `db.batch`, whose writes are
   * built before anything is read.
   */
  async modify(key: Key, fn: (doc: Doc | null) => Doc | null | undefined): Promise<Doc | null> {
    return (await this.modifyKeys('modify', [key], fn))[0];
  }

  /**
   * `modify` for many documents: one read for all of them and one transaction, where a `modify` each
   * reads them one by one. `fn` is called once per document, with its key as well: a missing one comes
   * in as `null`, which does not say which it is.
   *
   *   const incoming = new Map(tasks.map((task) => [task.id, task]));
   *   await db.collection('tasks').bulkModify([...incoming.keys()], (stored, id) => ({
   *     ...stored,
   *     ...incoming.get(id)!,
   *   }));
   *
   * Every document is written only if it is still the one `fn` saw. When another write got to some of
   * them first, the others are stored and `fn` runs again on those alone, in a transaction of their
   * own. So the documents commit together only as long as nothing else writes to them: for all or
   * nothing whatever happens, use `db.batch`. An error `fn` throws on the first run stores nothing.
   *
   * Resolves to the stored documents afterwards, one per key in the order given, `null` for one that
   * is not stored. A key given twice is modified once. Not available inside `db.batch`.
   */
  async bulkModify<K extends Key>(
    keys: readonly K[],
    fn: (doc: Doc | null, key: K) => Doc | null | undefined
  ): Promise<(Doc | null)[]> {
    return this.modifyKeys('bulkModify', keys, fn);
  }

  private async modifyKeys<K extends Key>(
    method: string,
    keys: readonly K[],
    fn: (doc: Doc | null, key: K) => Doc | null | undefined
  ): Promise<(Doc | null)[]> {
    const ids = keys.map((key) => String(this.def.keyParam(key)));
    const done = new Map<string, Doc | null>();
    let pending = new Map(ids.map((id, i) => [id, keys[i]]));
    for (let attempt = 0; pending.size && attempt < MODIFY_ATTEMPTS; attempt++) {
      const settled = await this.host.write<Map<string, Doc | null>>(this.modifyOp(method, pending, fn));
      settled.forEach((doc, id) => done.set(id, doc));
      pending = new Map([...pending].filter(([id]) => !settled.has(id)));
    }
    if (pending.size) {
      throw new SqliveError(
        `collection ${this.def.name}: ${[...pending.values()].join(', ')} kept changing while being modified, gave up after ${MODIFY_ATTEMPTS} tries`
      );
    }
    return ids.map((id) => done.get(id)!);
  }

  /**
   * One try at modifying the documents of `keys`, by their key as text. Resolves to the documents
   * that are settled, written or left alone; one that is missing from it changed before it could be
   * written.
   */
  private modifyOp<K extends Key>(
    method: string,
    keys: ReadonlyMap<string, K>,
    fn: (doc: Doc | null, key: K) => Doc | null | undefined
  ): WriteOp {
    const docs: Doc[] = [];
    const settled = new Map<string, Doc | null>();
    let writes = 0;
    return {
      ...this.op({ kind: 'upsert', docs }, { finish: () => ({ value: undefined }) }),
      // A prepared write: the database keeps it out of a transaction that already wrote one of these keys.
      tracked: true,
      keys: [...keys.keys()],
      prepare: {
        reads: chunk(
          [...keys.values()].map((key) => this.def.keyParam(key)),
          IDS_PER_STATEMENT
        ).map((part) => ({
          sql: `SELECT ${this.pk} AS k, ${this.doc} FROM ${this.table} WHERE ${this.pk} IN (${placeholders(part.length)})`,
          params: part,
        })),
        build: (results) => {
          // Built again when a failed group is retried one write at a time.
          docs.length = 0;
          settled.clear();
          const stored = new Map(results.flat().map((row) => [String(row.k), row]));
          const indexed: { doc: Doc; raw: string }[] = [];
          const inserts: SqlValue[][] = [];
          const updates: SqlValue[][] = [];
          keys.forEach((key, id) => {
            const row = stored.get(id);
            const next = fn(row ? this.def.parse(row) : null, key);
            if (next && typeof (next as any).then === 'function') {
              throw new SqliveError(`the ${method} callback must be synchronous`);
            }
            if (next === undefined || next === null) {
              // Parsed again: `fn` may have changed its copy before deciding to keep things as they are.
              settled.set(id, row ? this.def.parse(row) : null);
              return;
            }
            const doc = this.def.normalizeDoc(next);
            if (String(this.def.keyParam(doc[this.def.primaryPath])) !== id) {
              throw new SqliveError(`collection ${this.def.name}: ${method} cannot change the primary key`);
            }
            const raw = JSON.stringify(doc);
            docs.push(doc);
            indexed.push({ doc, raw });
            const params = this.def.upsertParams(doc, raw);
            if (row) updates.push([...params, params[0], row.d]);
            else inserts.push(params);
          });
          // Written only where the row is still what was read: absent, or holding the same document.
          // The others do not come back, and are tried again on what is there now.
          const statements: SqlStatement[] = [];
          const add = (condition: { onlyIf: string } | { ifStored: true }, batchParams: SqlValue[][]) => {
            if (!batchParams.length) return;
            const sql = this.def.upsertSql({ ...condition, returning: true });
            statements.push({ sql, batchParams: this.def.inKeyOrder(batchParams) });
          };
          add({ onlyIf: '0' }, inserts);
          add({ ifStored: true }, updates);
          writes = statements.length;
          return [...statements, ...this.def.searchWrites(indexed, { conditional: true })];
        },
      },
      finish: (results) => {
        const rows = results.slice(0, writes).flat();
        // From what was stored, not `fn`'s objects, which the caller may still hold and change.
        rows.forEach((row) => settled.set(String(row.k), this.def.parse(row)));
        return { changes: this.changesFromRows(rows), value: settled };
      },
    };
  }

  /** Shallow merge of `patch` into the stored document. Resolves to whether the document exists. */
  async patch(key: Key, patch: Partial<Doc>): Promise<boolean> {
    // A computed field that reads back with the document is not stored in it: a value given is ignored.
    const fields = Object.keys(patch || {}).filter(
      (field) => (patch as any)[field] !== undefined && field !== this.def.primaryPath && !this.def.isResultField(field)
    );
    if (!fields.length) return (await this.get(key)) !== null;
    const keyParam = this.def.keyParam(key);
    const request = { kind: 'patch' as const, key, patch: patch as Record<string, unknown> };
    const patched = new Set(fields);
    // A computed field that follows the patch but not from it alone, and search text only
    // JavaScript writes, need the whole document.
    if (this.def.computedNeedsDoc(patched, patched) || fields.some((field) => this.def.searchNeedsDoc(field))) {
      let written: Written[] = [];
      return this.host.write<boolean>(
        this.op(request, {
          keys: [String(keyParam)],
          prepare: {
            reads: [{ sql: `SELECT ${this.data} AS d FROM ${this.table} WHERE ${this.pk} = ?`, params: [keyParam] }],
            build: ([rows]) => {
              written = [];
              if (!rows.length) return [];
              const merged = { ...JSON.parse(rows[0].d) };
              fields.forEach((field) => (merged[field] = (patch as any)[field]));
              const doc = this.def.normalizeDoc(merged);
              const raw = JSON.stringify(doc);
              written = [{ key: String(keyParam), doc, raw }];
              return [
                { sql: this.def.upsertSql(), params: this.def.upsertParams(doc, raw) },
                ...this.def.searchWrites([{ doc, raw }]),
              ];
            },
          },
          finish: () => ({ changes: this.changesFromWritten(written), value: written.length > 0 }),
        })
      );
    }
    const pairs: SqlValue[] = [];
    const columnSets: string[] = [];
    const columnParams: SqlValue[] = [];
    // A patch replaces whole fields, so every column read from them, a computed one included (its
    // deps are all here, or it would have taken the path above), follows from the new values.
    const part: Record<string, unknown> = {};
    fields.forEach((field) => {
      const value = (patch as any)[field];
      pairs.push(`$."${field.replace(/"/g, '\\"')}"`, JSON.stringify(value));
      part[field] = value;
    });
    const columns = new Set<ColumnDef>();
    fields.forEach((field) => this.def.columnsOf(field).forEach((column) => column.virtual || columns.add(column)));
    columns.forEach((column) => {
      columnSets.push(`${quoteIdent(column.name)} = ?`);
      columnParams.push(toSqlValue(column.read(part)));
    });
    const jsonSet = `json_set(${this.data}${', ?, json(?)'.repeat(pairs.length / 2)})`;
    const sets = [`${this.data} = ${jsonSet}`, ...columnSets];
    return this.host.write<boolean>(
      this.op(request, {
        keys: [String(keyParam)],
        statements: [
          {
            sql: `UPDATE ${this.table} SET ${sets.join(', ')} WHERE ${this.pk} = ? RETURNING ${this.pk} AS k, ${this.doc}`,
            params: [...pairs, ...columnParams, keyParam],
          },
        ],
        finish: ([rows]) => ({ changes: this.changesFromRows(rows), value: rows.length > 0 }),
      })
    );
  }

  /**
   * Mongo-style update of every match: `$set`, `$unset`, `$inc`, and `$pull` (takes a value, or
   * `{ $in: [...] }` of values, out of an array). Resolves to the updated documents.
   */
  async update(query: Query<Doc>, update: UpdateQuery<Doc>): Promise<Doc[]> {
    const ops: any = update || {};
    Object.keys(ops).forEach((op) => {
      if (!UPDATE_OPERATORS.includes(op as UpdateOperator)) {
        throw new SqliveQueryError(`update operator ${op} is not supported`);
      }
      if (Object.keys(ops[op] || {}).includes(this.def.primaryPath)) {
        throw new SqliveQueryError('cannot update the primary key');
      }
      Object.keys(ops[op] || {}).forEach((path) => {
        const root = path.split('.')[0];
        if (this.def.isResultField(root)) {
          throw new SqliveQueryError(
            `cannot update ${root}: it is ${
              this.def.isRelation(root) ? 'a relation' : this.def.isDerived(root) ? 'derived' : 'computed'
            }`
          );
        }
      });
    });
    if (!Object.keys(ops).some((op) => Object.keys(ops[op] || {}).length)) return [];
    Object.keys(ops.$pull || {}).forEach((path) => {
      pullValues(path, ops.$pull[path]);
      const field = this.def.schema.fields[path];
      if (!path.includes('.') && field && field.kind !== 'array' && field.kind !== 'json') {
        throw new SqliveQueryError(`$pull ${path}: not an array`);
      }
      const clash = (['$set', '$inc', '$unset'] as const).find((op) =>
        Object.keys(ops[op] || {}).some(
          (other) => other === path || other.startsWith(`${path}.`) || path.startsWith(`${other}.`)
        )
      );
      if (clash) throw new SqliveQueryError(`$pull ${path}: ${clash} changes the same field`);
    });
    if (this.updateNeedsDoc(ops)) {
      let written: Written[] = [];
      return this.host.write<Doc[]>({
        ...this.op(
          { kind: 'update', query, update: ops },
          {
            prepare: {
              reads: [selectStatement(this.def, this.compile(query))],
              build: ([rows]) => {
                written = [];
                const indexed: { doc: any; raw: string }[] = [];
                const batchParams = rows.map((row) => {
                  const doc = this.def.normalizeDoc(applyUpdate(JSON.parse(row.d), ops));
                  const raw = JSON.stringify(doc);
                  written.push({ key: String(row.k), doc, raw });
                  indexed.push({ doc, raw });
                  return this.def.upsertParams(doc, raw);
                });
                return batchParams.length
                  ? [
                      { sql: this.def.upsertSql(), batchParams: this.def.inKeyOrder(batchParams) },
                      ...this.def.searchWrites(indexed),
                    ]
                  : [];
              },
            },
            finish: () => ({
              changes: this.changesFromWritten(written),
              value: written.map((w) => this.def.parse(this.def.writtenRow(w.doc, w.raw))),
            }),
          }
        ),
        // A read before the write: the database must not group it with a write to the same rows.
        tracked: true,
      });
    }
    const { sql: where, params: whereParams } = this.matchClause(query);
    return this.host.write<Doc[]>(
      this.op(
        { kind: 'update', query, update: ops },
        {
          statements: [this.updateStatement(ops, { sql: where, params: whereParams })],
          finish: ([rows]) => ({ changes: this.changesFromRows(rows), value: this.parseRows(rows) }),
        }
      )
    );
  }

  /** The top-level fields an update reaches, and those whose whole new value it holds. */
  private updateFields(ops: any): { touched: Set<string>; given: Set<string> } {
    const touched = new Set<string>();
    Object.keys(ops).forEach((op) => Object.keys(ops[op] || {}).forEach((path) => touched.add(path.split('.')[0])));
    // The top-level fields whose whole new value the update holds: computed columns can follow them.
    const touchedElsewhere = (field: string) =>
      ['$inc', '$unset', '$pull'].some((op) => Object.keys(ops[op] || {}).some((path) => path.split('.')[0] === field));
    const given = new Set(Object.keys(ops.$set || {}).filter((path) => !path.includes('.') && !touchedElsewhere(path)));
    return { touched, given };
  }

  /**
   * The update reaches a computed field it cannot give the value of, or search text made in
   * JavaScript: it must read each document and write it back, SQL cannot do it alone.
   */
  private updateNeedsDoc(ops: any): boolean {
    const { touched, given } = this.updateFields(ops);
    return this.def.computedNeedsDoc(touched, given) || [...touched].some((root) => this.def.searchNeedsJs(root));
  }

  /**
   * One `UPDATE` of the rows `where` matches, returning each new document. Only for an update
   * `updateNeedsDoc` says SQL can do. `pullFrom` gives a `$pull` its values as SQL instead: the
   * inside of an `IN (...)`, such as a sub-select.
   */
  private updateStatement(
    ops: any,
    where: { sql: string; params: SqlValue[] },
    pullFrom?: ReadonlyMap<string, { sql: string; params: SqlValue[] }>
  ): SqlStatement {
    const { touched, given } = this.updateFields(ops);
    const data = this.data;
    const setPairs: string[] = [];
    const setParams: SqlValue[] = [];
    const removePaths: string[] = [];
    const columnSets: string[] = [];
    const columnParams: SqlValue[] = [];
    // Columns that cannot be set from the operand alone: recomputed from the updated document.
    const recompute = new Set<ColumnDef>();
    (['$set', '$inc', '$unset'] as const).forEach((op) => {
      const fields = ops[op] || {};
      Object.keys(fields).forEach((field) => {
        const path = jsonPathLiteral(field.split('.'));
        let direct = false;
        this.def.columnsOf(field.split('.')[0]).forEach((column) => {
          // Computed columns are set below, from the values the update gives.
          if (column.virtual || column.computed) return;
          if (column.name === field && !column.path && !column.multi) direct = true;
          else recompute.add(column);
        });
        const value = fields[field];
        if (op === '$set') {
          setPairs.push(`${path}, json(?)`);
          setParams.push(JSON.stringify(value === undefined ? null : value));
          if (direct) {
            columnSets.push(`${quoteIdent(field)} = ?`);
            columnParams.push(toSqlValue(value));
          }
        } else if (op === '$inc') {
          setPairs.push(`${path}, COALESCE(json_extract(${data}, ${path}), 0) + ?`);
          setParams.push(Number(value));
          if (direct) {
            columnSets.push(`${quoteIdent(field)} = COALESCE(${quoteIdent(field)}, 0) + ?`);
            columnParams.push(Number(value));
          }
        } else {
          removePaths.push(path);
          if (direct) columnSets.push(`${quoteIdent(field)} = NULL`);
        }
      });
    });
    // `$pull`: the array without the values, element order kept. json_replace leaves a document
    // without the field alone, and anything but an array keeps its value.
    const pullPairs: string[] = [];
    const pullParams: SqlValue[] = [];
    const directPulls: { field: string; path: string }[] = [];
    Object.keys(ops.$pull || {}).forEach((field) => {
      const path = jsonPathLiteral(field.split('.'));
      const from = pullFrom?.get(field);
      const values = from ? from.params : pullValues(field, ops.$pull[field]);
      pullPairs.push(
        `${path}, json(CASE WHEN json_type(${data}, ${path}) = 'array' THEN ` +
          // A number or a string as its value; anything else (an object, true, null) as its JSON.
          `(SELECT json_group_array(CASE WHEN j.type IN ('integer', 'real', 'text') THEN j.value ELSE json(${data} -> j.fullkey) END) ` +
          `FROM (SELECT type, value, fullkey FROM json_each(${data}, ${path}) ORDER BY key) AS j ` +
          `WHERE NOT (j.type IN ('integer', 'real', 'text') AND j.value IN (${from ? from.sql : placeholders(values.length)}))) ` +
          `ELSE ${data} -> ${path} END)`
      );
      pullParams.push(...values);
      this.def.columnsOf(field.split('.')[0]).forEach((column) => {
        if (column.virtual || column.computed) return;
        if (column.name === field && !column.path && !column.multi) directPulls.push({ field, path });
        else recompute.add(column);
      });
    });
    const setDoc: Record<string, unknown> = {};
    given.forEach((field) => (setDoc[field] = ops.$set[field] === undefined ? null : ops.$set[field]));
    this.def.computedFromWrite(touched).forEach((column) => {
      columnSets.push(`${quoteIdent(column.name)} = ?`);
      columnParams.push(toSqlValue(column.read(setDoc)));
    });
    let dataExpr = data;
    if (setPairs.length) dataExpr = `json_set(${dataExpr}, ${setPairs.join(', ')})`;
    if (pullPairs.length) dataExpr = `json_replace(${dataExpr}, ${pullPairs.join(', ')})`;
    if (removePaths.length) dataExpr = `json_remove(${dataExpr}, ${removePaths.join(', ')})`;
    // The parameters of `dataExpr`, in order: every expression that repeats it repeats them.
    const dataParams = [...setParams, ...pullParams];
    directPulls.forEach(({ field, path }) => {
      columnSets.push(`${quoteIdent(field)} = json_extract(${dataExpr}, ${path})`);
      columnParams.push(...dataParams);
    });
    // Every expression of a SET sees the row as it was, so each of these repeats the new document.
    recompute.forEach((column) => {
      const multi = column.multi;
      if (multi) {
        const element = multi.elementPath.length
          ? `json_extract(value, ${jsonPathLiteral(multi.elementPath)})`
          : 'value';
        columnSets.push(
          `${quoteIdent(column.name)} = (SELECT json_group_array(DISTINCT ${element}) FROM json_each(${dataExpr}, ${jsonPathLiteral(multi.arrayPath)}) WHERE ${element} IS NOT NULL)`
        );
      } else {
        columnSets.push(`${quoteIdent(column.name)} = json_extract(${dataExpr}, ${jsonPathLiteral(column.path!)})`);
      }
      columnParams.push(...dataParams);
    });
    return {
      sql:
        `UPDATE ${this.table} SET ${[`${data} = ${dataExpr}`, ...columnSets].join(', ')} ` +
        `WHERE ${where.sql} RETURNING ${this.pk} AS k, ${this.doc}`,
      params: [...dataParams, ...columnParams, ...where.params],
    };
  }

  async remove(key: Key): Promise<void> {
    await this.removeByIds([key]);
  }

  async removeByIds(keys: Key[]): Promise<void> {
    if (!keys.length) return;
    const params = keys.map((key) => this.def.keyParam(key));
    const statements = chunk(params, IDS_PER_STATEMENT).map((part) => ({
      sql: `DELETE FROM ${this.table} WHERE ${this.pk} IN (${placeholders(part.length)}) RETURNING ${this.pk} AS k`,
      params: part,
    }));
    const parts = chunk(params, IDS_PER_STATEMENT);
    await this.host.write(
      this.op(
        { kind: 'remove', keys },
        {
          keys: this.def.tracked ? params.map(String) : undefined,
          statements,
          finish: (results) => ({ changes: this.removalsFromRows(results), value: undefined }),
          before: this.referrers.length
            ? parts.flatMap((part) => this.onDeleteOps({ sql: placeholders(part.length), params: part, values: part }))
            : undefined,
        }
      )
    );
  }

  /** Removes every match. `limit`/`skip` narrow it like a find would; an empty query removes everything. */
  async removeWhere(query?: Query<Doc>): Promise<void> {
    const { sql: where, params } = this.matchClause(query);
    await this.host.write(
      this.op(
        { kind: 'removeWhere', query },
        {
          statements: [{ sql: `DELETE FROM ${this.table} WHERE ${where} RETURNING ${this.pk} AS k`, params }],
          finish: (results) => ({ changes: this.removalsFromRows(results), value: undefined }),
          before: this.referrers.length
            ? this.onDeleteOps({ sql: `SELECT ${this.pk} FROM ${this.table} WHERE ${where}`, params })
            : undefined,
        }
      )
    );
  }

  // ------------------------------------------------------------------ helpers

  /**
   * WHERE clause for a write that targets a query's matches. SQLite has no LIMIT on UPDATE/DELETE
   * in its default build, so a limited query goes through a sub-select on the primary key.
   */
  private matchClause(query: Query<Doc> | undefined): { sql: string; params: SqlValue[] } {
    const compiled = this.compile(query);
    if (compiled.limit === undefined && !compiled.skip) return { sql: compiled.where, params: compiled.params };
    const inner = selectStatement(this.def, compiled);
    return { sql: `${this.pk} IN (SELECT k FROM (${inner.sql}))`, params: inner.params || [] };
  }

  private changesFromWritten(written: Written[]): ChangeMap | undefined {
    if (!this.watched || !written.length) return undefined;
    const changes: ChangeMap = new Map();
    // Parsed from what was stored, never the caller's object: observers must not see later edits.
    written.forEach(({ key, doc, raw }) => changes.set(key, this.change(this.def.writtenRow(doc, raw))));
    return changes;
  }

  private changesFromRows(rows: SqlRow[]): ChangeMap | undefined {
    if (!this.watched || !rows.length) return undefined;
    const changes: ChangeMap = new Map();
    rows.forEach((row) => changes.set(String(row.k), this.change(row)));
    return changes;
  }

  private removalsFromRows(results: SqlRow[][]): ChangeMap | undefined {
    if (!this.watched) return undefined;
    const changes: ChangeMap = new Map();
    results.forEach((rows) => rows.forEach((row) => changes.set(String(row.k), null)));
    return changes.size ? changes : undefined;
  }
}
