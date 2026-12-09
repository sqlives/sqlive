/**
 * Collection schemas, written in TypeScript:
 *
 *   const tasks = defineCollection({
 *     fields: { id: t.int(), project_id: t.int(), title: t.string(), label_ids: t.array(t.int()) },
 *     primaryKey: 'id',
 *     indexes: [['project_id', 'updated_at']],
 *   });
 *
 * The document type is inferred from `fields`. What a field costs in storage is decided by how it
 * is used, not by its type: see {@link TableDef}.
 */

import type { SearchField, SearchSync } from '../search';
import type { Selector } from '../types';

export type ScalarKind = 'string' | 'int' | 'float' | 'boolean';
export type FieldKind = ScalarKind | 'json' | 'array' | 'object';

/** The plain description a {@link Field} builds. This is what the storage layer reads. */
export type FieldDef = {
  kind: FieldKind;
  nullable?: boolean;
  optional?: boolean;
  /** Keep a real column for this scalar even though no index needs one. */
  column?: boolean;
  /** Element type of an array. */
  item?: FieldDef;
  /** Members of an object. */
  fields?: Record<string, FieldDef>;
  /** Derives the value from the document. A computed field is stored as a column only. */
  compute?: (doc: any) => unknown;
  /**
   * Top-level fields `compute` reads, when declared. It is then given only those, and a write that
   * leaves them alone does not recompute it.
   */
  deps?: string[];
  /** A computed field reads back as part of the document: see `t.computed`. */
  inResult?: boolean;
  /** Derives the value from the document as it is read, storing nothing: see `t.derived`. */
  derive?: (doc: any) => unknown;
};

/**
 * What kind of field a {@link Field} is: `false` for a field of the document, `true` for a computed
 * one, `'result'` for one that reads back as part of the document but is never written: a computed
 * field with `inResult`, or a derived one.
 */
export type FieldRole = boolean | 'result';

export type ComputedOptions<Deps extends string = string, InResult extends boolean = boolean> = {
  /**
   * The top-level fields `compute` reads. Declared, `compute` is given only those, and a `patch` or
   * `update` that leaves them alone is done in SQL alone, without reading the document first. One
   * that sets all of them computes the value from what it sets. Left out, `compute` is given the
   * whole document and every patch reads it first.
   */
  deps?: readonly Deps[];
  /**
   * The value reads back as a field of the document, from every read (`get`, `find`, live queries,
   * search, the documents a write resolves to). It is still stored only in its column, and reads
   * select that column along with the document: what comes back is the value queries filter and
   * sort on, not computed again. A value a write passes for it is ignored. Not for a computed
   * array, whose column holds only the distinct elements its index needs.
   */
  inResult?: InResult;
};

export class Field<T, Computed extends FieldRole = false> {
  declare readonly _type: T;
  declare readonly _computed: Computed;

  constructor(readonly def: FieldDef) {}

  nullable(): Field<T | null, Computed> {
    return new Field({ ...this.def, nullable: true });
  }

  /** The key may be missing from the document. */
  optional(): Field<T | undefined, Computed> {
    return new Field({ ...this.def, optional: true });
  }

  /**
   * Stores this scalar in its own column as well as in the document. Fields used by an index get a
   * column on their own; ask for one when a field is filtered on often but not worth an index.
   */
  column(): Field<T, Computed> {
    return new Field({ ...this.def, column: true });
  }
}

type AnyField = Field<any, FieldRole>;
type Fields = Record<string, AnyField>;

type TypeOf<F> = F extends Field<infer T, FieldRole> ? T : never;
type StoredKeys<F extends Fields> = { [K in keyof F]: F[K] extends Field<any, false> ? K : never }[keyof F];
type ResultKeys<F extends Fields> = { [K in keyof F]: F[K] extends Field<any, 'result'> ? K : never }[keyof F];
type OptionalKeys<F extends Fields> = {
  [K in StoredKeys<F>]: undefined extends TypeOf<F[K]> ? K : never;
}[StoredKeys<F>];
type Simplify<T> = { [K in keyof T]: T[K] } & {};

/**
 * The document type a `fields` object describes. Computed fields are not part of the document,
 * except those with `inResult`: read-only, and optional so a document can be written without them.
 */
export type InferDoc<F extends Fields> = Simplify<
  { [K in Exclude<StoredKeys<F>, OptionalKeys<F>>]: TypeOf<F[K]> } & {
    [K in OptionalKeys<F>]?: Exclude<TypeOf<F[K]>, undefined>;
  } & { readonly [K in ResultKeys<F>]?: TypeOf<F[K]> }
>;

// Overloads rather than a defaulted type parameter: called without one inside `fields: {...}`, a
// defaulted parameter would be inferred from the surrounding type and come out as `any`.
function string(): Field<string>;
function string<T extends string>(): Field<T>;
function string(): Field<string> {
  return new Field({ kind: 'string' });
}

function json(): Field<unknown>;
function json<T>(): Field<T>;
function json(): Field<unknown> {
  return new Field({ kind: 'json' });
}

export const t = {
  /** `t.string<'open' | 'done'>()` narrows the type to a union. */
  string,
  int: () => new Field<number>({ kind: 'int' }),
  float: () => new Field<number>({ kind: 'float' }),
  boolean: () => new Field<boolean>({ kind: 'boolean' }),
  /** Anything JSON can hold. Stored in the document; paths into it can still be queried. */
  json,
  array: <T>(item: Field<T, false>) => new Field<T[]>({ kind: 'array', item: item.def }),
  object: <F extends Fields>(fields: F) =>
    new Field<InferDoc<F>>({
      kind: 'object',
      fields: Object.fromEntries(Object.entries(fields).map(([key, field]) => [key, field.def])),
    }),
  /**
   * A value derived from the document on every write, for indexing or filtering on something the
   * document does not hold as a plain field: a sort key built from two fields, a flag, a name with
   * its accents removed. The application writes the document once; this is filled in for it. A
   * computed array (`t.computed(t.array(t.int()), (doc) => doc.tags.map((tag) => tag.id))`) is
   * there to be given a `multi` index.
   *
   * The function must be pure and synchronous. Its result lives in a column, not in the document,
   * so it does not come back from a read unless `inResult` asks for it. Changing the function
   * changes what is stored: bump the collection's `version` when you do.
   *
   *   last_seen_ms: t.computed(t.int(), ({ last_seen }: { last_seen?: string }) => (last_seen ? Date.parse(last_seen) : 0), {
   *     deps: ['last_seen'],
   *     inResult: true,
   *   }),
   *
   * See {@link ComputedOptions} for `deps` and `inResult`. A value only read, never queried, is
   * better as `t.derived`, which stores nothing.
   */
  computed: <T, Doc = any, InResult extends boolean = false>(
    type: Field<T, false>,
    compute: (doc: Doc) => T,
    // A function that takes no typed document checks nothing about the deps.
    options?: ComputedOptions<unknown extends Doc ? string : keyof Doc & string, InResult>
  ) =>
    new Field<T, InResult extends true ? 'result' : true>({
      ...type.def,
      compute: compute as (doc: any) => unknown,
      ...(options?.deps ? { deps: [...options.deps] } : {}),
      ...(options?.inResult ? { inResult: true } : {}),
    }),
  /**
   * A value derived from the document each time it is read, and stored nowhere: for a value the
   * application reads but no query filters or sorts on, such as a time the server sends as text,
   * as a number.
   *
   *   last_seen_ms: t.derived(t.int(), ({ last_seen }: { last_seen?: string }) => (last_seen ? Date.parse(last_seen) : 0)),
   *
   * It comes back from every read, like a field of the document; a value a write gives for it is
   * ignored, and an `update` of it is refused. Writes cost nothing for it, and adding or removing
   * one changes nothing stored. A query, an index or search cannot use it, as SQL has nothing to
   * read: when one must, make it `t.computed` with `inResult`. A live query derives it again only
   * for the documents that changed. The function must be pure, synchronous and cheap.
   */
  derived: <T, Doc = any>(type: Field<T, false>, derive: (doc: Doc) => T) =>
    new Field<T, 'result'>({ ...type.def, derive: derive as (doc: any) => unknown }),
};

/**
 * An index.
 *
 * - `['project_id', 'updated_at']`: an ordinary index over those fields, in order. The primary key
 *   is appended when it is not already last. A field can be a path into an object
 *   (`'assignee.id'`); the value at that path then gets a column of its own, kept current on
 *   every write.
 * - `{ path: 'assignee.id' }`: the same as `['assignee.id']`.
 * - `{ path: 'label_ids', multi: true }`: an index over the elements of an array, which SQLite has
 *   no native form of. For an array of objects the path names the member: `'labels.id'`. With
 *   `orderBy`, the index also carries those fields, so "has label 3, newest first, 50 rows" reads
 *   50 index entries however common the label is. That costs one index entry per element, rewritten
 *   whenever an `orderBy` field of the document changes; leave it out for arrays that are filtered
 *   on without a sorted, limited list. `orderBy` fields must always hold a value.
 * - `{ fields: ['project_id', 'updated_at'], virtual: true }`: the same as the array form, with
 *   `virtual` (also allowed on the `path` forms, where it applies to `orderBy`).
 *
 * Each field of an index gets a column next to `_data`, stored (the default) or virtual. The
 * index is the same B-tree either way: same size, and as fast for a query it answers on its own.
 * Only the row differs.
 *
 * Stored column (default): writes copy the value out of the document into the column.
 * - Good: SQLite reads the value straight from the row. A condition the index does not cover,
 *   checked row by row, costs nothing extra; a patch sets only the columns it changes; the
 *   triggers of an array index's `orderBy` compare two plain values. Speed does not depend on how
 *   large the document is.
 * - Bad: the value is stored twice, in `_data` and in the column (a few bytes per field: about 2%
 *   of the file on the bench, 5% on 500-byte documents). Adding the index to a collection with
 *   data writes every row once to fill the column.
 *
 * Virtual column (`virtual: true`): a generated column, `json_extract(_data, path)`.
 * - Good: nothing in the row and nothing to write, so the file is that much smaller. Adding the
 *   index writes only the index, not the rows.
 * - Bad: every read of the value outside the index parses the whole document. A condition the
 *   index does not cover parses each row it checks (about 2× slower filters on the bench); every
 *   update recomputes every virtual index and the `orderBy` triggers from the JSON (`patch` 3.9×
 *   slower on the bench, +35% on 6 KB documents). The bigger the document, the worse.
 *
 * So virtual suits an index a query answers on its own, on a collection that is written rarely and
 * where size matters (an archive, a cache). A field gets a stored column as soon as one index uses
 * it without `virtual`, or it is marked `.column()`: some query wanted it fast.
 */
export type IndexDef =
  | string[]
  | { fields: string[]; virtual?: boolean }
  | { path: string; multi?: boolean; orderBy?: string[]; virtual?: boolean };

/**
 * Documents of another collection attached to each document as it is read, looked up by their
 * primary key: see `populate`. Nothing is stored: the field holding the keys is the link.
 */
export type RelationDef<Field extends string = string> = {
  /** The collection the documents are looked up in, by its primary key. */
  from: string;
  /** The field holding the key, or with `many` the array of keys. */
  by: Field;
  /** `by` holds an array of keys: the relation reads as an array, in the order of the keys. */
  many?: boolean;
  /**
   * Only documents of `from` that match are attached, as if the others were missing: a key whose
   * document is missing or does not match is left out of a `many` relation, and reads as `null`
   * in a single one. A read can narrow it further: `populate: [{ path, match }]`.
   */
  match?: Selector;
  /**
   * What is attached in place of each document of `from`: a shape of its own, for when the
   * readers expect one the collection does not store (a user as `{ id, name }` keyed by another
   * id, say). `match` still tests the document, not its view.
   *
   * A view is made once per document: rows that refer to the same document get the same object,
   * and keep it until a commit replaces the document, so a live query's untouched rows keep their
   * identity. It must therefore be pure, and must not change the document it is given. Nothing of
   * it is stored or indexed; queries filter on `by`.
   *
   *   seller: { from: 'staffs', by: 'seller_id', view: (s: Staff) => ({ id: s.seller_id, name: s.name }) }
   */
  view?: (doc: any) => unknown;
  /**
   * What removing a document of `from` does to the documents of this collection that refer to it,
   * in the same transaction as the removal:
   *
   * - `'nothing'` (the default): they keep the key, and the relation reads as missing.
   * - `'cascade'`: they are removed too, and in turn whatever cascades from them.
   * - `'setNull'`: `by` becomes `null`, or with `many` the key is taken out of the array.
   * - `{ action: 'set', value }`: `by` becomes `value`, for a field that says "none" with a value of
   *   its own (`0`, `''`) rather than `null`: a filter on that value can then use an index, where
   *   one on `null` cannot. Not with `many`.
   *
   * Every removal then finds the documents that refer to the removed ones through an index, so
   * `by` needs one: an index that starts with it, or with `many` a multi index on it. `setNull`
   * and `set` also need `by` not to be computed, and `setNull` needs it nullable (unless `many`).
   *
   * It is one statement per collection, however many documents refer to the removed ones, but
   * each of them is written: removing a label on a million tasks rewrites a million tasks, and
   * nothing else reads or writes the database until that is done.
   *
   * `{ action, deferred: true }` does the same after the removal instead, a chunk at a time (see
   * {@link OnDeleteOptions}).
   */
  onDelete?: OnDelete | OnDeleteOptions;
};

export type OnDelete = 'nothing' | 'cascade' | 'setNull';

/**
 * `deferred: true`: the removal commits at once, with a note of what is left to do, and the
 * database then cascades or sets null in the background, `onDeleteChunkSize` documents per
 * transaction (1000 by default). Reads, live queries and other writes run between the chunks, so a
 * removal that reaches a million documents no longer holds the database for its whole length. A
 * note left by a closed or reloaded page is picked up when the database opens again.
 *
 * Until the work is done, some documents still hold the removed key: the relation reads as
 * missing, as with `'nothing'`, and a filter on that key still matches them. `db.onDeleteSettled()`
 * waits for it.
 */
export type OnDeleteOptions =
  | { action: 'cascade' | 'setNull'; deferred?: boolean }
  | { action: 'set'; value: string | number | boolean; deferred?: boolean };

/** A collection schema in its plain form. `Doc` and `Rel` are carried in the type only. */
export type CollectionSchema<Doc = any, Rel extends Record<string, RelationDef> = any> = {
  /** Bump when stored data must be rebuilt for a reason the layout does not show. */
  version: number;
  primaryKey: string;
  /** Builds the primary key from other fields when a document does not carry one. */
  compositeKey?: { fields: string[]; separator: string };
  fields: Record<string, FieldDef>;
  indexes: IndexDef[];
  /** Fields full-text search looks in, by path. See `Collection.search`. */
  search?: Record<string, SearchField>;
  /** How the search tables follow the documents. Default `hash`. See {@link SearchSync}. */
  searchSync?: SearchSync;
  /** Documents of other collections a read can attach, by name. See {@link RelationDef}. */
  relations?: Rel;
  /** `memory`: every document is also held in memory. See `defineCollection`. */
  cache?: 'memory';
  /** Type-level only; never set. */
  readonly _doc?: Doc;
};

export type DocOf<S> = S extends CollectionSchema<infer Doc, any> ? Doc : never;

/** A schema without relations. */
export type NoRelations = Record<never, RelationDef>;

/** The relations a schema declares, by name. */
export type RelationsOf<S> =
  S extends CollectionSchema<any, infer Rel>
    ? Rel extends Record<string, RelationDef>
      ? Rel
      : NoRelations
    : NoRelations;

export function defineCollection<
  F extends Fields,
  const R extends Record<string, RelationDef<keyof F & string>> = NoRelations,
>(input: {
  version?: number;
  fields: F;
  primaryKey: Exclude<StoredKeys<F>, OptionalKeys<F>> & string;
  indexes?: IndexDef[];
  /**
   * Fields full-text search looks in, by path, with their weight or options:
   *
   *   search: { name: { weight: 10, match: 'both' }, phone: { digits: true }, 'last_message.text': 1 }
   *
   * A field holds text or a number, or an array of them (`phones: { digits: true }`): each item is
   * indexed on its own, so a match never runs from one item into the next. Each one costs its
   * entries in an FTS5 index; how the index follows the documents is `searchSync`.
   */
  search?: Partial<Record<keyof InferDoc<F> & string, SearchField>> & Record<string, SearchField>;
  /**
   * How the search tables follow the documents: `hash` (the default), `js`, `sql` or `column`.
   * See {@link SearchSync}.
   */
  searchSync?: SearchSync;
  /**
   * Documents of other collections that reads can attach, looked up by primary key:
   *
   *   relations: {
   *     labels: { from: 'labels', by: 'label_ids', many: true, match: { archived: false } },
   *     owner: { from: 'users', by: 'owner_id' },
   *   }
   *   await tasks.find(query, { populate: ['labels', 'owner'] });
   *   await tasks.find(query, { populate: [{ path: 'labels', match: { color: 'red' } }] });
   *
   * A relation is never stored: writing a populated document stores it without them.
   */
  relations?: R;
  /**
   * `memory`: every document is also kept in memory, loaded when the database opens and kept
   * current by every commit. Relations into this collection then cost no read, and `cached(key)`
   * reads a document synchronously. For small collections only (labels, users, settings).
   */
  cache?: 'memory';
}): CollectionSchema<InferDoc<F>, R> {
  const schema: CollectionSchema<InferDoc<F>, R> = {
    version: input.version ?? 0,
    primaryKey: input.primaryKey,
    fields: Object.fromEntries(Object.entries(input.fields).map(([key, field]) => [key, field.def])),
    indexes: (input.indexes || []).map((index) =>
      Array.isArray(index)
        ? index.slice()
        : 'fields' in index
          ? { ...index, fields: index.fields.slice() }
          : { ...index }
    ),
  };
  if (input.search) schema.search = { ...input.search };
  if (input.searchSync) schema.searchSync = input.searchSync;
  if (input.relations) {
    schema.relations = Object.fromEntries(
      Object.entries(input.relations).map(([name, relation]) => [name, { ...relation }])
    ) as unknown as R;
  }
  if (input.cache) schema.cache = input.cache;
  return schema;
}
