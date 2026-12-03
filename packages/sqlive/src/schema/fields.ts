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
};

export class Field<T, Computed extends boolean = false> {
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

type AnyField = Field<any, boolean>;
type Fields = Record<string, AnyField>;

type TypeOf<F> = F extends Field<infer T, boolean> ? T : never;
type StoredKeys<F extends Fields> = { [K in keyof F]: F[K] extends Field<any, true> ? never : K }[keyof F];
type OptionalKeys<F extends Fields> = {
  [K in StoredKeys<F>]: undefined extends TypeOf<F[K]> ? K : never;
}[StoredKeys<F>];
type Simplify<T> = { [K in keyof T]: T[K] } & {};

/** The document type a `fields` object describes. Computed fields are not part of the document. */
export type InferDoc<F extends Fields> = Simplify<
  { [K in Exclude<StoredKeys<F>, OptionalKeys<F>>]: TypeOf<F[K]> } & {
    [K in OptionalKeys<F>]?: Exclude<TypeOf<F[K]>, undefined>;
  }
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
   * so it never comes back from a read. Changing the function changes what is stored: bump the
   * collection's `version` when you do.
   */
  computed: <T, Doc = any>(type: Field<T, false>, compute: (doc: Doc) => T) =>
    new Field<T, true>({ ...type.def, compute: compute as (doc: any) => unknown }),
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

/** A collection schema in its plain form. `Doc` is carried in the type only. */
export type CollectionSchema<Doc = any> = {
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
  /** Type-level only; never set. */
  readonly _doc?: Doc;
};

export type DocOf<S> = S extends CollectionSchema<infer Doc> ? Doc : never;

export function defineCollection<F extends Fields>(input: {
  version?: number;
  fields: F;
  primaryKey: Exclude<StoredKeys<F>, OptionalKeys<F>> & string;
  indexes?: IndexDef[];
  /**
   * Fields full-text search looks in, by path, with their weight or options:
   *
   *   search: { name: { weight: 10, match: 'both' }, phone: { digits: true }, 'last_message.text': 1 }
   *
   * Each one costs its entries in an FTS5 index; how the index follows the documents is
   * `searchSync`.
   */
  search?: Partial<Record<keyof InferDoc<F> & string, SearchField>> & Record<string, SearchField>;
  /**
   * How the search tables follow the documents: `hash` (the default), `js`, `sql` or `column`.
   * See {@link SearchSync}.
   */
  searchSync?: SearchSync;
}): CollectionSchema<InferDoc<F>> {
  const schema: CollectionSchema<InferDoc<F>> = {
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
  return schema;
}
