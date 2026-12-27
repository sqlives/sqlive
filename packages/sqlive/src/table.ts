import type { CollectionSchema, FieldDef } from './schema';
import { hashedText, indexedValue, resolveCleanup, SEARCH_TEXT_VERSION, textsHash } from './search';
import type { ResolvedCleanup, SearchCleanup } from './search';
import type { SearchNormalize, SearchSync } from './search';
import { SqliveError, SqliveQueryError } from './types';
import type { SqlRow, SqlStatement, SqlValue } from './types';

/**
 * Bumped whenever what this file creates changes in a way an existing table cannot absorb: the
 * columns, the index tables, or the text of a trigger (triggers are created once and never
 * compared). Part of every table's signature, so tables from an older layout are not misread.
 */
const LAYOUT_VERSION = 5;

/** Column holding the whole document as JSON text. Reads only ever parse this one. */
export const DATA_COLUMN = '_data';

/** The keys of a `RelationDef`. */
const RELATION_OPTIONS = new Set(['from', 'by', 'many', 'match', 'view', 'onDelete']);

/** '' is a column without a declared type: it stores whatever it is given. */
export type ColumnType = 'TEXT' | 'INTEGER' | 'REAL' | '';

export type ColumnDef = {
  /** Column name: the field, the dotted path it is derived from, or `path[]` for an array index. */
  name: string;
  type: ColumnType;
  /** Top-level field the value comes from. Undefined for computed columns, which read the whole document. */
  root?: string;
  /** The value to store, from a document. */
  read: (doc: any) => unknown;
  /** A user function derives it, so SQL alone cannot keep it current. */
  computed?: boolean;
  /** Of a computed column: the top-level fields it is derived from, when the schema declares them. */
  deps?: string[];
  /** JSON path of a derived column, for SQL that has to recompute it. */
  path?: string[];
  /**
   * A generated column (`VIRTUAL`): SQLite reads it from `_data` with `json_extract` when it needs
   * it, so it takes no room in the row and no write sets it. Only its indexes store the value, and
   * every read outside them parses `_data`. When to pick which: see `IndexDef`.
   */
  virtual?: boolean;
  multi?: MultiIndex;
  /**
   * Full-text search data JavaScript computes (normalised text with `searchSync: 'column'`, the
   * hash of the texts with `hash`), so SQL cannot update it.
   */
  search?: boolean;
};

/** A field full-text search looks in. */
export type SearchFieldDef = {
  path: string;
  segments: string[];
  weight: number;
  words: boolean;
  substring: boolean;
  digits: boolean;
  normalize: SearchNormalize;
  /** What the index leaves out of the text, see `SearchFieldOptions.cleanup`. */
  cleanup?: ResolvedCleanup;
  /**
   * Column of the word table, when `words`. With `searchSync: 'column'` the main table has a
   * column of that name too, holding the text the word table reads.
   */
  wordColumn?: string;
  /** Column of the substring table, when `substring`; likewise. */
  substringColumn?: string;
};

/** The FTS5 tables of a collection and how they follow its documents. */
export type SearchDef = {
  fields: SearchFieldDef[];
  sync: SearchSync;
  /** unicode61 table over the word columns, when any field matches by words. */
  wordTable?: string;
  /** trigram table over the substring columns, when any field matches by substring. */
  substringTable?: string;
  /** With `hash`: rows whose texts a write changed, waiting for JavaScript to index them. */
  pendingTable?: string;
  /** Top-level fields the search fields are read from. */
  roots: Set<string>;
};

/**
 * An index over the elements of an array: a table of `(value, orderBy fields..., primary key)`,
 * clustered in that order, that triggers keep in step with the collection's table.
 */
export type MultiIndex = {
  /** The path as queries write it: `label_ids`, `labels.id`. */
  path: string;
  arrayPath: string[];
  elementPath: string[];
  /** Side table name. */
  table: string;
  /** Column of the main table holding the indexed values as a JSON array. */
  column: string;
  orderBy: string[];
  /** The indexed values of a document. */
  values: (doc: any) => unknown[];
  /** The array itself, when a function computes it. */
  compute?: (doc: any) => unknown;
};

/** A table's layout as recorded when it was created. */
export type StoredLayout = {
  layout: number;
  version: number;
  pk: string;
  integerKey: boolean;
  columns: { name: string; type: ColumnType; virtual?: true }[];
  indexes: string[][];
  multis: { path: string; orderBy: string[] }[];
  /** Absent on a table without search, so adding search to the library left their signatures alone. */
  search?: {
    path: string;
    words: boolean;
    substring: boolean;
    digits: boolean;
    /**
     * Absent for 1. Not part of the layout's identity ({@link TableDef.signature}): a weight only
     * ranks results, so changing one rewrites nothing.
     */
    weight?: number;
    text?: number;
    /** Absent for `fold`, the only kind there was before. */
    normalize?: SearchNormalize;
    /** Absent without cleanup, as before it existed. */
    cleanup?: SearchCleanup;
  }[];
  /** Absent for `column`, the only sync there was before. */
  searchSync?: SearchSync;
};

/** A layout without what does not change the table (search weights), as {@link TableDef.signature} compares it. */
export const layoutIdentity = (layout: StoredLayout | Record<string, any>): string =>
  JSON.stringify(
    layout.search
      ? { ...layout, search: layout.search.map(({ weight: _weight, ...field }: { weight?: number }) => field) }
      : layout
  );

/** Column names of a side table. Short, and unlikely to be a field name. */
export const SIDE_VALUE = '_sqv';
export const SIDE_KEY = '_sqk';
export const sideOrderColumn = (i: number): string => `_sqo${i}`;
/** Columns of normalised text. `_sq` names cannot be fields, so these never collide with one. */
const wordColumnOf = (path: string) => `_sqw.${path}`;
const substringColumnOf = (path: string) => `_sqt.${path}`;
/** With `searchSync: 'hash'`: the hash of a document's search texts. */
export const SEARCH_HASH_COLUMN = '_sqh';
const PENDING_KEY = '_sqr';
const SEARCH_SYNCS: SearchSync[] = ['hash', 'js', 'sql', 'column'];
const NORMALIZES: SearchNormalize[] = ['fold', 'accents', 'none'];

/**
 * How a dotted field path reaches its value. `column` when the table stores it in a real column;
 * otherwise a JSON path, split at the first array the schema declares (`arrayPath` is the array,
 * `elementPath` what to read from each element, empty for the element itself).
 */
export type PathInfo =
  | { kind: 'column'; field: string }
  | { kind: 'json'; path: string[] }
  | { kind: 'array'; arrayPath: string[]; elementPath: string[]; multi?: MultiIndex };

export const getPath = (value: any, path: string[]): any => {
  let current = value;
  for (const key of path) {
    if (current === null || current === undefined || typeof current !== 'object' || Array.isArray(current)) {
      return undefined;
    }
    current = current[key];
  }
  return current;
};

/** Elements the way json_each yields them: an array's items, an object's values, a scalar itself. */
export const eachElement = (value: any): any[] => {
  if (value === undefined || value === null) return [];
  if (Array.isArray(value)) return value;
  if (typeof value === 'object') return Object.keys(value).map((k) => value[k]);
  return [value];
};

export const quoteIdent = (name: string): string => `"${name.replace(/"/g, '""')}"`;

/** `$."a"."b"` — every key quoted, so field names never need validating. */
export const jsonPathLiteral = (path: string[]): string =>
  `'$${path.map((p) => `."${p.replace(/"/g, '\\"').replace(/'/g, "''")}"`).join('')}'`;

const columnTypeOf = (field: FieldDef): ColumnType | undefined => {
  switch (field.kind) {
    case 'int':
    case 'boolean':
      return 'INTEGER';
    case 'float':
      return 'REAL';
    case 'string':
      return 'TEXT';
    default:
      return undefined;
  }
};

/** Booleans become 0/1 (SQLite has no boolean, and json_extract answers 0/1 for JSON booleans). */
export const toSqlValue = (value: any): SqlValue => {
  if (value === undefined || value === null) return null;
  if (typeof value === 'boolean') return value ? 1 : 0;
  if (typeof value === 'number' || typeof value === 'string') return value;
  if (value instanceof Uint8Array) return value;
  return JSON.stringify(value);
};

/**
 * One collection's table: the primary key, the full document as JSON, and a real column for each
 * value SQL has to see.
 *
 * The document is the source of truth and the only thing a read parses. A column exists only when
 * something needs one: a field or path that is part of an index, a field declared with
 * `.column()`, a computed field. Every such column repeats bytes already in the JSON, so a field
 * that is only displayed costs nothing extra, and a schema with no indexes is a two-column table.
 * Values without a column can still be filtered on, through `json_extract` / `json_each`; that
 * just cannot use an index.
 *
 * An integer primary key is the table's rowid, so it needs no index of its own.
 *
 * An array index (`multi`) is a second table, `<collection>__<path>`, with one row per element.
 * Triggers on the main table maintain it, reading the elements from a small JSON column
 * (`path[]`) rather than from the document, so no write has to read before it writes and an
 * update that leaves the array and the `orderBy` fields alone does not touch it.
 */
export class TableDef {
  readonly name: string;
  readonly primaryPath: string;
  /** The primary key is an integer and doubles as the rowid. */
  readonly integerKey: boolean;
  readonly columns: ColumnDef[] = [];
  private readonly columnByName = new Map<string, ColumnDef>();
  private readonly columnsByRoot = new Map<string, ColumnDef[]>();
  /** Ordinary indexes, each ending in the primary key. */
  readonly indexes: string[][];
  readonly multis: MultiIndex[] = [];
  /** Some column is derived by a function, so SQL alone cannot keep it current. */
  readonly hasComputed: boolean;
  /** Columns derived by a function, arrays included. */
  readonly computedColumns: ColumnDef[];
  /**
   * Computed fields that read back as part of the document: each is selected from its column next
   * to `_data`, under `alias`. `compute` is for a document written from JavaScript, whose row is
   * not read back.
   */
  private readonly resultFields: {
    name: string;
    alias: string;
    boolean: boolean;
    nullable: boolean;
    compute: (doc: any) => unknown;
  }[] = [];
  /** Fields derived from the document as it is read, stored nowhere. */
  private readonly derivedFields: { name: string; derive: (doc: any) => unknown }[] = [];
  /** Relations a read can attach: never stored, so a write leaves them out. */
  readonly relationNames: string[];
  /** Per relation, what its `by` field holds in a document as reads return it. */
  readonly relationKeyReaders = new Map<string, (doc: any) => unknown>();
  /** Full-text search, when the schema declares any. */
  readonly search?: SearchDef;
  /**
   * Some write of this collection may read the document before writing it (computed fields,
   * an update of search text), so every write reports the keys it touches: the database keeps
   * such a read out of a transaction that already wrote those rows.
   */
  readonly tracked: boolean;

  constructor(
    collection: string,
    readonly schema: CollectionSchema
  ) {
    this.name = collection;
    this.primaryPath = schema.primaryKey;
    const fail = (message: string): never => {
      throw new SqliveError(`collection ${collection}: ${message}`);
    };
    if (collection.includes('__')) fail('a collection name cannot contain "__"');
    const key = schema.fields[this.primaryPath];
    if (!key) fail(`primary key ${this.primaryPath} is not a field`);
    if ((key.kind !== 'string' && key.kind !== 'int') || key.compute || key.derive || key.nullable || key.optional) {
      fail(`primary key ${this.primaryPath} must be a required string or integer field`);
    }
    Object.keys(schema.fields).forEach((field) => {
      if (field.startsWith('_sq') || field === DATA_COLUMN || field.includes('.') || field.includes('[')) {
        fail(`${field} cannot be used as a field name`);
      }
    });
    this.integerKey = key.kind === 'int';
    this.relationNames = Object.keys(schema.relations || {});
    this.relationNames.forEach((name) => {
      if (schema.fields[name]) fail(`relation ${name} has the name of a field`);
      // An option the type let through (a relation is a generic, so extra keys are not caught)
      // would be ignored, and `where` before it was named `match` would attach every document.
      for (const option of Object.keys(schema.relations![name])) {
        if (!RELATION_OPTIONS.has(option)) {
          fail(`relation ${name}: unknown option ${option}${option === 'where' ? ' (it is named match)' : ''}`);
        }
      }
      const { view } = schema.relations![name];
      if (view !== undefined && typeof view !== 'function') fail(`relation ${name}: view must be a function`);
      const field = schema.relations![name].by;
      const by = schema.fields[field];
      if (!by) fail(`relation ${name}: ${field} is not a field`);
      // A computed field without inResult lives in its column only, so reads compute it again.
      const compute = by.compute && !by.inResult ? by.compute : undefined;
      this.relationKeyReaders.set(name, compute ? (doc) => compute(doc) : (doc) => doc?.[field]);
    });

    // A computed field's function, given only its `deps` when it declares them.
    const computes = new Map<string, (doc: any) => unknown>();
    Object.keys(schema.fields).forEach((field) => {
      const def = schema.fields[field];
      if (def.derive) {
        if (def.compute) fail(`${field}: a field is either computed or derived`);
        this.derivedFields.push({ name: field, derive: def.derive });
      }
      if (!def.compute) {
        if (def.deps || def.inResult) fail(`${field}: deps and inResult are options of a computed field`);
        return;
      }
      const compute = def.compute;
      const deps = def.deps;
      if (!deps) {
        computes.set(field, compute);
      } else {
        if (!deps.length) fail(`computed field ${field}: deps cannot be empty`);
        deps.forEach((dep) => {
          const target = schema.fields[dep];
          if (!target) fail(`computed field ${field}: dependency ${dep} is not a field`);
          if (target.compute) fail(`computed field ${field}: dependency ${dep} is computed itself`);
          if (target.derive) fail(`computed field ${field}: dependency ${dep} is derived, not stored`);
        });
        computes.set(field, (doc: any) => {
          const given: Record<string, unknown> = {};
          deps.forEach((dep) => (given[dep] = doc?.[dep]));
          return compute(given);
        });
      }
      if (def.inResult) {
        // Its column holds the distinct elements only, for the index: not the value to read back.
        if (def.kind === 'array') fail(`computed field ${field}: inResult needs a single value, not an array`);
        this.resultFields.push({
          name: field,
          alias: `_sqv${this.resultFields.length}`,
          boolean: def.kind === 'boolean',
          nullable: !!def.nullable,
          compute: computes.get(field)!,
        });
      }
    });

    const addColumn = (column: ColumnDef) => {
      this.columns.push(column);
      this.columnByName.set(column.name, column);
      // A computed column with declared deps follows those fields, as a path column follows its root.
      const roots = column.root !== undefined ? [column.root] : column.deps || [];
      roots.forEach((root) => {
        const list = this.columnsByRoot.get(root) || [];
        list.push(column);
        this.columnsByRoot.set(root, list);
      });
    };
    /**
     * The scalar a path leads to, and its column type ('' when the schema does not say). With
     * `array`, the path may also end at an array (whose type is then '').
     */
    const scalarAt = (
      path: string,
      what: string,
      array = false
    ): { segments: string[]; type: ColumnType; def?: FieldDef } => {
      const segments = path.split('.');
      let def: FieldDef | undefined = schema.fields[segments[0]];
      if (!def) fail(`${what} ${path} is not a field`);
      if (def?.derive) fail(`${what} ${path} is derived: it is not stored, so SQL cannot read it`);
      for (let i = 1; i < segments.length && def; i++) {
        if (def.kind === 'array') fail(`${what} ${path} goes through an array: declare it as a multi index`);
        if (def.kind === 'json') return { segments, type: '' };
        if (def.kind !== 'object') fail(`${what} ${path} goes through ${segments[i - 1]}, which is not an object`);
        def = def.fields?.[segments[i]];
        if (!def) fail(`${what} ${path} is not a field`);
      }
      if (array && def?.kind === 'array') return { segments, type: '', def };
      const type = def && columnTypeOf(def);
      if (type === undefined) fail(`${what} ${path} cannot be a column or part of an index: it is not a scalar`);
      return { segments, type: type!, def };
    };

    // Every index ends in the primary key. Queries order by the primary key as the final
    // tie-break, and without it in the index SQLite cannot read rows in index order: it fetches
    // every match into a temp b-tree and sorts, so a LIMIT 100 page costs a full scan.
    this.indexes = [];
    const multiDefs: { path: string; orderBy: string[] }[] = [];
    // Fields an index wants in a stored column, and fields only `virtual` indexes use.
    const stored = new Set<string>();
    const virtual = new Set<string>();
    const want = (fields: string[], asVirtual: boolean | undefined) =>
      fields.forEach((field) => (asVirtual ? virtual : stored).add(field));
    (schema.indexes || []).forEach((index) => {
      if (!Array.isArray(index) && 'path' in index && index.multi) {
        const orderBy = (index.orderBy || []).slice();
        multiDefs.push({ path: index.path.replace(/\[\]/g, ''), orderBy });
        want(orderBy, index.virtual);
        return;
      }
      const fields = Array.isArray(index) ? index.slice() : 'fields' in index ? index.fields.slice() : [index.path];
      if (!fields.length) fail('an index needs at least one field');
      want(fields, !Array.isArray(index) && index.virtual);
      if (fields[fields.length - 1] !== this.primaryPath) fields.push(this.primaryPath);
      this.indexes.push(fields);
    });
    const needed = new Set([...stored, ...virtual]);
    const isVirtual = (field: string) => virtual.has(field) && !stored.has(field);
    Object.keys(schema.fields).forEach((field) => {
      const def = schema.fields[field];
      if (def.kind === 'array' && def.compute) return;
      if (field === this.primaryPath || !(needed.has(field) || def.column || def.compute)) return;
      const { type } = scalarAt(field, 'field');
      const compute = computes.get(field);
      if (compute) addColumn({ name: field, type, read: compute, computed: true, deps: def.deps });
      else {
        const asVirtual = isVirtual(field) && !def.column;
        addColumn({ name: field, type, root: field, path: [field], virtual: asVirtual, read: (doc) => doc[field] });
      }
    });
    needed.forEach((path) => {
      if (path === this.primaryPath || this.columnByName.has(path)) return;
      const { segments, type } = scalarAt(path, 'index field');
      addColumn({
        name: path,
        type,
        root: segments[0],
        path: segments,
        virtual: isVirtual(path),
        read: (doc) => getPath(doc, segments),
      });
    });
    multiDefs.forEach(({ path, orderBy }) => {
      if (schema.fields[path.split('.')[0]]?.derive) {
        fail(`multi index ${path} is derived: it is not stored, so SQL cannot read it`);
      }
      const info = this.resolvePath(path);
      if (info.kind !== 'array') return fail(`multi index ${path} does not lead into an array`);
      if (this.multis.some((multi) => multi.path === path)) fail(`multi index ${path} is declared twice`);
      const { arrayPath, elementPath } = info;
      const root = schema.fields[arrayPath[0]];
      const compute = arrayPath.length === 1 ? computes.get(arrayPath[0]) : undefined;
      const values = (doc: any): unknown[] => {
        const elements = eachElement(compute ? compute(doc) : getPath(doc, arrayPath));
        return elementPath.length ? elements.map((element) => getPath(element, elementPath)) : elements;
      };
      const multi: MultiIndex = {
        path,
        arrayPath,
        elementPath,
        table: `${collection}__${path.replace(/\./g, '_')}`,
        column: `${path}[]`,
        orderBy,
        values,
        compute,
      };
      this.multis.push(multi);
      addColumn({
        name: multi.column,
        type: 'TEXT',
        root: compute ? undefined : arrayPath[0],
        computed: !!compute,
        deps: compute ? root.deps : undefined,
        multi,
        // Distinct and without nulls: exactly the entries the index gets, so the triggers can copy
        // them without checking. Stored values are compared as SQLite would, booleans as 0/1.
        read: (doc) => {
          const list = [
            ...new Set(
              values(doc)
                .filter((v) => v !== undefined && v !== null)
                .map(toSqlValue)
            ),
          ];
          return list.length ? JSON.stringify(list) : null;
        },
      });
    });
    Object.keys(schema.fields).forEach((field) => {
      const def = schema.fields[field];
      if (def.kind === 'array' && def.compute && !this.multis.some((multi) => multi.path === field)) {
        fail(`computed array ${field} needs a multi index: nothing else can read it`);
      }
    });
    this.computedColumns = this.columns.filter((column) => column.computed);
    this.hasComputed = this.computedColumns.length > 0;

    const searchFields = Object.keys(schema.search || {});
    if (searchFields.length) {
      const sync = schema.searchSync || 'hash';
      if (!SEARCH_SYNCS.includes(sync)) fail(`unknown searchSync ${String(sync)}`);
      const fields = searchFields.map((path): SearchFieldDef => {
        const given = schema.search![path];
        const options = typeof given === 'number' ? { weight: given } : given || {};
        const digits = !!options.digits;
        const match = options.match || (digits ? 'substring' : 'words');
        if (match !== 'words' && match !== 'substring' && match !== 'both')
          fail(`search ${path}: unknown match ${match}`);
        const normalize = options.normalize || 'fold';
        if (!NORMALIZES.includes(normalize)) fail(`search ${path}: unknown normalize ${String(normalize)}`);
        if (digits && normalize !== 'fold') fail(`search ${path}: digits is a kind of fold, not of ${normalize}`);
        if (sync === 'sql' && normalize === 'fold') {
          fail(
            `search ${path}: searchSync 'sql' cannot fold text (JavaScript does): use normalize 'accents' or 'none'`
          );
        }
        const cleanup = resolveCleanup(options.cleanup);
        if (cleanup && digits) fail(`search ${path}: cleanup is for text, not with digits`);
        if (cleanup && sync === 'sql') fail(`search ${path}: searchSync 'sql' cannot clean text (JavaScript does)`);
        if (cleanup && !(cleanup.maxWordLength >= 0 && cleanup.maxLength >= 0))
          fail(`search ${path}: cleanup lengths must be 0 or more`);
        const weight = options.weight ?? 1;
        if (!(weight > 0)) fail(`search ${path}: weight must be a positive number`);
        const { segments, def } = scalarAt(path, 'search field', true);
        // An array of them too: each item is indexed and matched on its own.
        const held = def?.kind === 'array' ? def.item : def;
        if (held && held.kind !== 'string' && held.kind !== 'int' && held.kind !== 'float') {
          fail(`search field ${path} must hold text or a number, or an array of them`);
        }
        if (def?.kind === 'array' && sync === 'sql') {
          fail(`search ${path}: searchSync 'sql' cannot index an array (SQLite would read it as JSON)`);
        }
        const field: SearchFieldDef = {
          path,
          segments,
          weight,
          words: match !== 'substring',
          substring: match !== 'words',
          digits,
          normalize,
        };
        if (cleanup) field.cleanup = cleanup;
        if (field.words) field.wordColumn = wordColumnOf(path);
        if (field.substring) field.substringColumn = substringColumnOf(path);
        const read = (doc: any) => getPath(doc, segments);
        if (sync === 'column') {
          if (field.wordColumn) {
            addColumn({
              name: field.wordColumn,
              type: 'TEXT',
              root: segments[0],
              search: true,
              read: (doc) => indexedValue(read(doc), field, 'words'),
            });
          }
          if (field.substringColumn) {
            addColumn({
              name: field.substringColumn,
              type: 'TEXT',
              root: segments[0],
              search: true,
              read: (doc) => indexedValue(read(doc), field, 'substring'),
            });
          }
        }
        return field;
      });
      // The tokenizer of a table decides what `none` and `accents` mean, so its fields agree on it.
      (['words', 'substring'] as const).forEach((kind) => {
        const kinds = new Set(fields.filter((f) => f[kind] && f.normalize !== 'fold').map((f) => f.normalize));
        if (kinds.size > 1) fail(`search fields matched by ${kind} cannot mix normalize 'none' and 'accents'`);
      });
      if (sync === 'hash') {
        addColumn({
          name: SEARCH_HASH_COLUMN,
          type: 'INTEGER',
          search: true,
          read: (doc) => textsHash(fields.map((f) => hashedText(getPath(doc, f.segments)))),
        });
      }
      this.search = {
        fields,
        sync,
        wordTable: fields.some((f) => f.words) ? `${collection}___sqw` : undefined,
        substringTable: fields.some((f) => f.substring) ? `${collection}___sqt` : undefined,
        pendingTable: sync === 'hash' ? `${collection}___sqp` : undefined,
        roots: new Set(fields.map((f) => f.segments[0])),
      };
    }
    // `sql` search needs nothing read: its triggers do the work.
    this.tracked = this.hasComputed || (!!this.search && this.search.sync !== 'sql');
  }

  /**
   * A write that changes this top-level field must hand the search tables its new text from
   * JavaScript: with `js` and `hash`, which keep no text SQL could read.
   */
  searchNeedsDoc(root: string): boolean {
    const search = this.search;
    return !!search && (search.sync === 'js' || search.sync === 'hash') && search.roots.has(root);
  }

  /** A write that changes this top-level field changes text only JavaScript can produce. */
  searchNeedsJs(root: string): boolean {
    return !!this.search && this.search.sync !== 'sql' && this.search.roots.has(root);
  }

  /** Columns whose value is read from this top-level field. */
  columnsOf(root: string): ColumnDef[] {
    return this.columnsByRoot.get(root) || [];
  }

  private scalarColumn(path: string): ColumnDef | undefined {
    const column = this.columnByName.get(path);
    return column && !column.multi ? column : undefined;
  }

  /** Reads a column's value from a document. */
  columnValue(doc: any, field: string): unknown {
    const column = this.columnByName.get(field);
    return column ? column.read(doc) : doc[field];
  }

  /** The primary key as SQLite stores it. */
  keyParam(key: string | number): string | number {
    if (!this.integerKey) return String(key);
    const value = Number(key);
    if (!Number.isInteger(value))
      throw new SqliveError(`collection ${this.name}: ${String(key)} is not an integer key`);
    return value;
  }

  /** What the table is built from. Stored next to it, so a later open can tell what changed. */
  layout(): StoredLayout {
    const layout: StoredLayout = {
      layout: LAYOUT_VERSION,
      version: this.schema.version,
      pk: this.primaryPath,
      integerKey: this.integerKey,
      columns: this.columns.map(({ name, type, virtual }) => (virtual ? { name, type, virtual } : { name, type })),
      indexes: this.indexes,
      multis: this.multis.map(({ path, orderBy }) => ({ path, orderBy })),
    };
    if (this.search) {
      layout.search = this.search.fields.map(({ path, words, substring, digits, weight, normalize, cleanup }) => ({
        path,
        words,
        substring,
        digits,
        ...(weight === 1 ? {} : { weight }),
        text: SEARCH_TEXT_VERSION,
        ...(normalize === 'fold' ? {} : { normalize }),
        // What the index holds changes with it: a change rewrites the collection
        ...(cleanup ? { cleanup } : {}),
      }));
      if (this.search.sync !== 'column') layout.searchSync = this.search.sync;
    }
    return layout;
  }

  /** Identity of the layout. A stored table whose signature differs no longer matches the schema. */
  signature(): string {
    return layoutIdentity(this.layout());
  }

  /** What the file records of the table: its layout, with what ranks results. */
  storedLayout(): string {
    return JSON.stringify(this.layout());
  }

  indexName(fields: string[]): string {
    return `idx_${this.name}_${fields.join('_')}`;
  }

  private typeOf(field: string): ColumnType {
    if (field === this.primaryPath) return this.integerKey ? 'INTEGER' : 'TEXT';
    return this.columnByName.get(field)?.type || '';
  }

  /** A column as `CREATE TABLE` or `ALTER TABLE ADD COLUMN` declares it. */
  columnDefinition(column: ColumnDef): string {
    const declared = `${quoteIdent(column.name)} ${column.type}`.trim();
    if (!column.virtual) return declared;
    const value = `json_extract(${quoteIdent(DATA_COLUMN)}, ${jsonPathLiteral(column.path!)})`;
    return `${declared} GENERATED ALWAYS AS (${value}) VIRTUAL`;
  }

  /** Columns a write sets: every column but the generated ones. */
  writtenColumns(): ColumnDef[] {
    return this.columns.filter((column) => !column.virtual);
  }

  /**
   * The column whose update a trigger listens for to see a field change. `UPDATE OF` sees only the
   * columns a statement sets, and a generated column is never set: it changes with `_data`.
   */
  private changeColumn(field: string): string {
    return this.columnByName.get(field)?.virtual ? DATA_COLUMN : field;
  }

  createStatements(options: { search?: boolean } = {}): SqlStatement[] {
    const table = quoteIdent(this.name);
    const columns = [
      `${quoteIdent(this.primaryPath)} ${this.integerKey ? 'INTEGER PRIMARY KEY' : 'TEXT NOT NULL UNIQUE'}`,
      ...this.columns.map((c) => this.columnDefinition(c)),
      `${quoteIdent(DATA_COLUMN)} TEXT NOT NULL`,
    ];
    // A rowid table rather than WITHOUT ROWID: documents are large, and SQLite's own guidance is
    // that WITHOUT ROWID only pays off for small rows.
    const statements: SqlStatement[] = [{ sql: `CREATE TABLE IF NOT EXISTS ${table} (${columns.join(', ')})` }];
    this.indexes.forEach((index) => {
      const indexName = quoteIdent(this.indexName(index));
      statements.push({
        sql: `CREATE INDEX IF NOT EXISTS ${indexName} ON ${table} (${index.map(quoteIdent).join(', ')})`,
      });
    });
    this.multis.forEach((multi) => statements.push(...this.multiStatements(multi)));
    if (this.search && options.search !== false) statements.push(...this.searchStatements(this.search));
    return statements;
  }

  /**
   * Full-text search's tables and triggers apart, for a migration that fills the tables before
   * the triggers exist (so filling fires none of them).
   */
  searchSchema(): { tables: SqlStatement[]; triggers: SqlStatement[] } {
    const all = this.search ? this.searchStatements(this.search) : [];
    const isTrigger = (s: SqlStatement) => s.sql.startsWith('CREATE TRIGGER');
    return { tables: all.filter((s) => !isTrigger(s)), triggers: all.filter(isTrigger) };
  }

  /** Drops whatever full-text search objects a collection may hold, whichever mode made them. */
  dropSearchStatements(): SqlStatement[] {
    const names = ['___sqw', '___sqt', '___sqp'].map((suffix) => `${this.name}${suffix}`);
    return [
      ...names.flatMap((name) =>
        ['ai', 'ad', 'au'].map((suffix) => ({ sql: `DROP TRIGGER IF EXISTS ${quoteIdent(`${name}_${suffix}`)}` }))
      ),
      ...names.map((name) => ({ sql: `DROP TABLE IF EXISTS ${quoteIdent(name)}` })),
    ];
  }

  /** Whether {@link searchFillBatch} needs the documents: every mode but `sql`, whose SQL reads them. */
  searchFillNeedsDocs(): boolean {
    return !!this.search && this.search.sync !== 'sql';
  }

  /**
   * Indexes stored documents from scratch, for a migration, while the search tables exist but
   * their triggers do not yet: sets the search columns of the rows (`column`, `hash`), and writes
   * the entries of `js` and `hash` tables.
   */
  searchFillBatch(rows: { rowid: number; doc: any }[]): SqlStatement[] {
    const search = this.search;
    if (!search || search.sync === 'sql' || !rows.length) return [];
    const statements: SqlStatement[] = [];
    const columns = this.columns.filter((column) => column.search);
    if (columns.length) {
      statements.push({
        sql: `UPDATE ${quoteIdent(this.name)} SET ${columns.map((c) => `${quoteIdent(c.name)} = ?`).join(', ')} WHERE rowid = ?`,
        batchParams: rows.map(({ rowid, doc }) => [...columns.map((c) => c.read(doc) as SqlValue), rowid]),
      });
    }
    if (search.sync === 'column') return statements;
    this.searchTables(search).forEach(({ name, fields, kind }) => {
      const cols = fields.map((f) => quoteIdent(kind === 'words' ? f.wordColumn! : f.substringColumn!));
      const batchParams = rows.flatMap(({ rowid, doc }) => {
        const values = fields.map((f) => indexedValue(getPath(doc, f.segments), f, kind));
        return values.some((v) => v !== null) ? [[rowid, ...values]] : [];
      });
      if (!batchParams.length) return;
      statements.push({
        sql: `INSERT INTO ${quoteIdent(name)} (rowid, ${cols.join(', ')}) VALUES (?, ${cols.map(() => '?').join(', ')})`,
        batchParams,
      });
    });
    return statements;
  }

  /**
   * What indexes the stored documents once {@link searchFillBatch} has run on all of them: the
   * `column` tables rebuild from their columns, and the `sql` tables read the text from `_data`.
   */
  searchFillFinish(): SqlStatement[] {
    const search = this.search;
    if (!search) return [];
    const table = quoteIdent(this.name);
    return this.searchTables(search).flatMap(({ name, fields }): SqlStatement[] => {
      const fts = quoteIdent(name);
      if (search.sync === 'column') return [{ sql: `INSERT INTO ${fts} (${fts}) VALUES ('rebuild')` }];
      if (search.sync !== 'sql') return [];
      const cols = fields.map((f) => quoteIdent(name === search.wordTable ? f.wordColumn! : f.substringColumn!));
      const texts = fields.map((f) => this.sqlSearchText('', f)).join(', ');
      return [{ sql: `INSERT INTO ${fts} (rowid, ${cols.join(', ')}) SELECT rowid, ${texts} FROM ${table}` }];
    });
  }

  private searchTables(search: SearchDef) {
    return [
      { name: search.wordTable, fields: search.fields.filter((f) => f.words), kind: 'words' as const },
      { name: search.substringTable, fields: search.fields.filter((f) => f.substring), kind: 'substring' as const },
    ].filter((t): t is { name: string; fields: SearchFieldDef[]; kind: 'words' | 'substring' } => !!t.name);
  }

  /** With `searchSync: 'sql'`: a field's text as `indexedValue` gives it for `none` and `accents`, read by SQLite. */
  private sqlSearchText(row: '' | 'OLD.' | 'NEW.', f: SearchFieldDef): string {
    const value = `json_extract(${row}${quoteIdent(DATA_COLUMN)}, ${jsonPathLiteral(f.segments)})`;
    return f.normalize === 'accents' ? `replace(replace(${value}, 'đ', 'd'), 'Đ', 'D')` : value;
  }

  /**
   * The FTS5 tables of full-text search, and the triggers that keep them in step.
   *
   * - `column`: external-content tables. They index the normalised text columns of the main table
   *   and store no copy of them. Every row gets an entry, even one with no text, as FTS5 expects
   *   of a content table; an update re-indexes a row only when one of its texts changed.
   * - `sql`, `js`, `hash`: contentless tables (`content=''`), which hold the index alone, with
   *   `contentless_delete` so a row's entry can be removed by its rowid. Deleting a document
   *   removes its entries in every mode. `sql` triggers also index the text they read from
   *   `_data`; with `js` and `hash` JavaScript writes it (see {@link searchWrites}), and with
   *   `hash` the triggers note in a pending table which rows it has to write.
   */
  private searchStatements(search: SearchDef): SqlStatement[] {
    const table = quoteIdent(this.name);
    const data = quoteIdent(DATA_COLUMN);
    const statements: SqlStatement[] = [];
    const trigger = (name: string, suffix: string) => quoteIdent(`${name}_${suffix}`);
    const add = (fts: string, fields: SearchFieldDef[], kind: 'words' | 'substring') => {
      const name = quoteIdent(fts);
      const columnOf = (f: SearchFieldDef) => (kind === 'words' ? f.wordColumn! : f.substringColumn!);
      const cols = fields.map((f) => quoteIdent(columnOf(f)));
      const accents = fields.some((f) => f.normalize === 'accents');
      // Marks are part of a word (by default unicode61 splits words at them): the vowels and tones
      // of Thai, Lao and Khmer, which every kind of normalising keeps. `none` keeps accents too.
      const tokenize =
        kind === 'words'
          ? `unicode61 remove_diacritics ${fields.some((f) => f.normalize === 'none') ? 0 : 2} categories 'L* N* Co M*'`
          : accents
            ? 'trigram remove_diacritics 1'
            : 'trigram';
      if (search.sync === 'column') {
        const content = `'${this.name.replace(/'/g, "''")}'`;
        const values = (row: 'OLD' | 'NEW') => cols.map((c) => `${row}.${c}`).join(', ');
        const insert = `INSERT INTO ${name} (rowid, ${cols.join(', ')}) VALUES (NEW.rowid, ${values('NEW')})`;
        const remove = `INSERT INTO ${name} (${name}, rowid, ${cols.join(', ')}) VALUES ('delete', OLD.rowid, ${values('OLD')})`;
        const changed = cols.map((c) => `OLD.${c} IS NOT NEW.${c}`).join(' OR ');
        statements.push(
          {
            sql: `CREATE VIRTUAL TABLE IF NOT EXISTS ${name} USING fts5(${cols.join(', ')}, content=${content}, tokenize="${tokenize}")`,
          },
          { sql: `CREATE TRIGGER IF NOT EXISTS ${trigger(fts, 'ai')} AFTER INSERT ON ${table} BEGIN ${insert}; END` },
          { sql: `CREATE TRIGGER IF NOT EXISTS ${trigger(fts, 'ad')} AFTER DELETE ON ${table} BEGIN ${remove}; END` },
          {
            sql:
              `CREATE TRIGGER IF NOT EXISTS ${trigger(fts, 'au')} AFTER UPDATE OF ${cols.join(', ')} ON ${table} ` +
              `WHEN ${changed} BEGIN ${remove}; ${insert}; END`,
          }
        );
        return;
      }
      const remove = `DELETE FROM ${name} WHERE rowid = OLD.rowid`;
      statements.push(
        {
          sql:
            `CREATE VIRTUAL TABLE IF NOT EXISTS ${name} USING fts5(${cols.join(', ')}, ` +
            `content='', contentless_delete=1, tokenize="${tokenize}")`,
        },
        { sql: `CREATE TRIGGER IF NOT EXISTS ${trigger(fts, 'ad')} AFTER DELETE ON ${table} BEGIN ${remove}; END` }
      );
      if (search.sync === 'hash') {
        statements.push({
          sql:
            `CREATE TRIGGER IF NOT EXISTS ${trigger(fts, 'au')} AFTER UPDATE OF ${quoteIdent(SEARCH_HASH_COLUMN)} ON ${table} ` +
            `WHEN OLD.${quoteIdent(SEARCH_HASH_COLUMN)} IS NOT NEW.${quoteIdent(SEARCH_HASH_COLUMN)} BEGIN ${remove}; END`,
        });
      }
      if (search.sync !== 'sql') return;
      const values = (row: 'OLD' | 'NEW') => fields.map((f) => this.sqlSearchText(`${row}.`, f)).join(', ');
      const insert = `INSERT INTO ${name} (rowid, ${cols.join(', ')}) VALUES (NEW.rowid, ${values('NEW')})`;
      const changed = fields
        .map((f) => {
          const path = jsonPathLiteral(f.segments);
          return `json_extract(OLD.${data}, ${path}) IS NOT json_extract(NEW.${data}, ${path})`;
        })
        .join(' OR ');
      statements.push(
        { sql: `CREATE TRIGGER IF NOT EXISTS ${trigger(fts, 'ai')} AFTER INSERT ON ${table} BEGIN ${insert}; END` },
        {
          sql:
            `CREATE TRIGGER IF NOT EXISTS ${trigger(fts, 'au')} AFTER UPDATE OF ${data} ON ${table} ` +
            `WHEN ${changed} BEGIN ${remove}; ${insert}; END`,
        }
      );
    };
    if (search.wordTable)
      add(
        search.wordTable,
        search.fields.filter((f) => f.words),
        'words'
      );
    if (search.substringTable)
      add(
        search.substringTable,
        search.fields.filter((f) => f.substring),
        'substring'
      );
    if (search.pendingTable) {
      // Rows to index: a new one, or one whose texts changed. Empty between writes.
      const pending = quoteIdent(search.pendingTable);
      const hash = quoteIdent(SEARCH_HASH_COLUMN);
      // Not `INSERT OR IGNORE`: the statement that fires a trigger imposes its own conflict handling.
      const note =
        `INSERT INTO ${pending} (${PENDING_KEY}) SELECT NEW.rowid ` +
        `WHERE NOT EXISTS (SELECT 1 FROM ${pending} WHERE ${PENDING_KEY} = NEW.rowid)`;
      statements.push(
        { sql: `CREATE TABLE IF NOT EXISTS ${pending} (${PENDING_KEY} INTEGER PRIMARY KEY)` },
        {
          sql: `CREATE TRIGGER IF NOT EXISTS ${trigger(search.pendingTable, 'ai')} AFTER INSERT ON ${table} BEGIN ${note}; END`,
        },
        {
          sql:
            `CREATE TRIGGER IF NOT EXISTS ${trigger(search.pendingTable, 'au')} AFTER UPDATE OF ${hash} ON ${table} ` +
            `WHEN OLD.${hash} IS NOT NEW.${hash} BEGIN ${note}; END`,
        }
      );
    }
    return statements;
  }

  /**
   * With `searchSync: 'js'` or `'hash'`: the statements that index documents an upsert has just
   * written, to run right after it in the same transaction. Nothing for the other modes, whose
   * triggers do it.
   *
   * - `js` replaces each document's entries. With `conditional` (an upsert that may skip rows, as
   *   `ifNewer` and `ifChanged` do), only where the row now holds this very document.
   * - `hash` indexes the rows the triggers noted as pending, those whose texts the write changed,
   *   and empties the pending table. Rows a condition skipped were never noted.
   *
   * A key written twice is indexed with its last document, the one the table keeps.
   */
  searchWrites(written: { doc: any; raw: string }[], options: { conditional?: boolean } = {}): SqlStatement[] {
    const search = this.search;
    if (!search || (search.sync !== 'js' && search.sync !== 'hash') || !written.length) return [];
    const last = new Map<string, { doc: any; raw: string }>();
    written.forEach((entry) => last.set(String(entry.doc[this.primaryPath]), entry));
    const entries = [...last.values()];
    const table = quoteIdent(this.name);
    const pk = quoteIdent(this.primaryPath);
    const keyOf = (doc: any) => this.keyParam(doc[this.primaryPath]);
    // An integer key is the rowid of the FTS entries: written in rising order. FTS5 collects new
    // entries in memory only while rowids rise, and flushes a segment to disk at every step down,
    // so keys in any other order (a hash, say) write a segment per row and merge them as they go:
    // measured on 500k rows, 437 entries took 1.1 s shuffled and 3 ms sorted.
    if (this.integerKey) entries.sort((a, b) => Number(keyOf(a.doc)) - Number(keyOf(b.doc)));
    const statements: SqlStatement[] = [];
    const tables = [
      { name: search.wordTable, fields: search.fields.filter((f) => f.words), kind: 'words' as const },
      { name: search.substringTable, fields: search.fields.filter((f) => f.substring), kind: 'substring' as const },
    ];
    for (const { name, fields, kind } of tables) {
      if (!name) continue;
      const fts = quoteIdent(name);
      const cols = fields.map((f) => quoteIdent(kind === 'words' ? f.wordColumn! : f.substringColumn!));
      const texts = (doc: any) => fields.map((f) => indexedValue(getPath(doc, f.segments), f, kind));
      // A document with no text has no entries to write.
      const indexed = entries.flatMap((entry) => {
        const values = texts(entry.doc);
        return values.some((v) => v !== null) ? [{ entry, values }] : [];
      });
      const placeholders = cols.map(() => '?').join(', ');
      if (search.sync === 'hash') {
        if (!indexed.length) continue;
        const pending = quoteIdent(search.pendingTable!);
        const row = this.integerKey ? '?' : `(SELECT rowid FROM ${table} WHERE ${pk} = ?)`;
        statements.push({
          sql: `INSERT INTO ${fts} (rowid, ${cols.join(', ')}) SELECT ${PENDING_KEY}, ${placeholders} FROM ${pending} WHERE ${PENDING_KEY} = ${row}`,
          batchParams: indexed.map(({ entry, values }) => [...values, keyOf(entry.doc)]),
        });
        continue;
      }
      const conditional = !!options.conditional;
      const match = `${pk} = ?${conditional ? ` AND ${quoteIdent(DATA_COLUMN)} = ?` : ''}`;
      const keyParams = (entry: { doc: any; raw: string }): SqlValue[] =>
        conditional ? [keyOf(entry.doc), entry.raw] : [keyOf(entry.doc)];
      const row = this.integerKey && !conditional ? '?' : `(SELECT rowid FROM ${table} WHERE ${match})`;
      statements.push({ sql: `DELETE FROM ${fts} WHERE rowid = ${row}`, batchParams: entries.map(keyParams) });
      if (!indexed.length) continue;
      statements.push(
        this.integerKey && !conditional
          ? {
              sql: `INSERT INTO ${fts} (rowid, ${cols.join(', ')}) VALUES (?, ${placeholders})`,
              batchParams: indexed.map(({ entry, values }) => [keyOf(entry.doc), ...values]),
            }
          : {
              sql: `INSERT INTO ${fts} (rowid, ${cols.join(', ')}) SELECT rowid, ${placeholders} FROM ${table} WHERE ${match}`,
              batchParams: indexed.map(({ entry, values }) => [...values, ...keyParams(entry)]),
            }
      );
    }
    if (search.sync === 'hash') statements.push({ sql: `DELETE FROM ${quoteIdent(search.pendingTable!)}` });
    return statements;
  }

  /**
   * The side table of an array index and the triggers that maintain it. The table is its own
   * index (WITHOUT ROWID, clustered on every column), so an entry is stored once.
   */
  private multiStatements(multi: MultiIndex): SqlStatement[] {
    const table = quoteIdent(this.name);
    const side = quoteIdent(multi.table);
    const source = quoteIdent(multi.column);
    let element: FieldDef | undefined = this.schema.fields[multi.arrayPath[0]];
    multi.arrayPath.slice(1).forEach((key) => (element = element?.fields?.[key]));
    element = element?.item;
    multi.elementPath.forEach((key) => (element = element?.fields?.[key]));
    const names = [SIDE_VALUE, ...multi.orderBy.map((_, i) => sideOrderColumn(i)), SIDE_KEY];
    const types = [
      (element && columnTypeOf(element)) || '',
      ...multi.orderBy.map((field) => this.typeOf(field)),
      this.typeOf(this.primaryPath),
    ];
    const rowOf = (row: 'OLD' | 'NEW') => [...multi.orderBy, this.primaryPath].map((f) => `${row}.${quoteIdent(f)}`);
    // The column holds distinct, non-null values, so each one is an entry. An entry with a NULL in
    // an orderBy field cannot be stored and is left out.
    const present = rowOf('NEW')
      .slice(0, -1)
      .map((expr) => ` AND ${expr} IS NOT NULL`)
      .join('');
    const insert =
      `INSERT INTO ${side} (${names.join(', ')}) ` +
      `SELECT value, ${rowOf('NEW').join(', ')} FROM json_each(NEW.${source}) WHERE 1${present}`;
    const entries =
      `${SIDE_VALUE} IN (SELECT value FROM json_each(OLD.${source})) AND ` +
      names
        .slice(1)
        .map((name, i) => `${name} = ${rowOf('OLD')[i]}`)
        .join(' AND ');
    const remove = `DELETE FROM ${side} WHERE ${entries}`;
    const differs = (fields: string[]) =>
      fields.map((f) => `OLD.${quoteIdent(f)} IS NOT NEW.${quoteIdent(f)}`).join(' OR ');
    const arrayChanged = differs([multi.column]);
    const trigger = (suffix: string) => quoteIdent(`${multi.table}_${suffix}`);
    const statements: SqlStatement[] = [
      {
        sql:
          `CREATE TABLE IF NOT EXISTS ${side} (${names.map((n, i) => `${n} ${types[i]} NOT NULL`).join(', ')}, ` +
          `PRIMARY KEY (${names.join(', ')})) WITHOUT ROWID`,
      },
      {
        sql: `CREATE TRIGGER IF NOT EXISTS ${trigger('ai')} AFTER INSERT ON ${table} WHEN NEW.${source} IS NOT NULL BEGIN ${insert}; END`,
      },
      {
        sql: `CREATE TRIGGER IF NOT EXISTS ${trigger('ad')} AFTER DELETE ON ${table} WHEN OLD.${source} IS NOT NULL BEGIN ${remove}; END`,
      },
    ];
    if (!multi.orderBy.length) {
      statements.push({
        sql:
          `CREATE TRIGGER IF NOT EXISTS ${trigger('au')} AFTER UPDATE OF ${source} ON ${table} ` +
          `WHEN ${arrayChanged} BEGIN ${remove}; ${insert}; END`,
      });
      return statements;
    }
    // Same elements at a new position, the common case for a list sorted by activity: the entries
    // are moved in one statement. Anything else replaces them.
    const order = multi.orderBy.map(quoteIdent);
    const noNulls = order.map((f) => `OLD.${f} IS NOT NULL AND NEW.${f} IS NOT NULL`).join(' AND ');
    const moved = `NOT (${arrayChanged}) AND (${differs(multi.orderBy)}) AND ${noNulls}`;
    const listened = [...new Set([...multi.orderBy.map((f) => this.changeColumn(f))])].map(quoteIdent);
    const listenedWithSource = [...new Set([multi.column, ...multi.orderBy.map((f) => this.changeColumn(f))])].map(
      quoteIdent
    );
    const move = `UPDATE ${side} SET ${order.map((f, i) => `${sideOrderColumn(i)} = NEW.${f}`).join(', ')} WHERE ${entries}`;
    statements.push(
      {
        sql:
          `CREATE TRIGGER IF NOT EXISTS ${trigger('am')} AFTER UPDATE OF ${listened.join(', ')} ON ${table} ` +
          `WHEN NEW.${source} IS NOT NULL AND ${moved} BEGIN ${move}; END`,
      },
      {
        sql:
          `CREATE TRIGGER IF NOT EXISTS ${trigger('au')} AFTER UPDATE OF ${listenedWithSource.join(', ')} ON ${table} ` +
          `WHEN (OLD.${source} IS NOT NULL OR NEW.${source} IS NOT NULL) AND (${arrayChanged} OR ${differs(multi.orderBy)}) AND NOT (${moved}) BEGIN ${remove}; ${insert}; END`,
      }
    );
    return statements;
  }

  /** Fills an array index's table from rows that were there before it, or before its triggers. */
  fillMultiStatement(multi: MultiIndex): SqlStatement {
    const fields = [...multi.orderBy, this.primaryPath].map((f) => `t.${quoteIdent(f)}`);
    const names = [SIDE_VALUE, ...multi.orderBy.map((_, i) => sideOrderColumn(i)), SIDE_KEY];
    const present = fields.slice(0, -1).map((expr) => ` AND ${expr} IS NOT NULL`);
    return {
      sql:
        `INSERT OR IGNORE INTO ${quoteIdent(multi.table)} (${names.join(', ')}) ` +
        `SELECT j.value, ${fields.join(', ')} FROM ${quoteIdent(this.name)} AS t, json_each(t.${quoteIdent(multi.column)}) AS j ` +
        `WHERE j.value IS NOT NULL${present.join('')}`,
    };
  }

  /** Names of the tables this collection owns besides its own. */
  sideTables(): string[] {
    const tables = this.multis.map((multi) => multi.table);
    if (this.search?.wordTable) tables.push(this.search.wordTable);
    if (this.search?.substringTable) tables.push(this.search.substringTable);
    if (this.search?.pendingTable) tables.push(this.search.pendingTable);
    return tables;
  }

  dropStatements(): SqlStatement[] {
    return [{ sql: `DROP TABLE IF EXISTS ${quoteIdent(this.name)}` }];
  }

  /**
   * The document as stored: primary key filled in (composite keys are derived from their fields),
   * and without the computed fields that read back as part of it, which live in their columns.
   */
  normalizeDoc(doc: any): any {
    const pk = this.getPrimary(doc);
    if (pk === undefined || pk === null || pk === '') {
      throw new SqliveError(`collection ${this.name}: document has no primary key ${this.primaryPath}`);
    }
    const strip =
      this.resultFields.some(({ name }) => name in doc) ||
      this.derivedFields.some(({ name }) => name in doc) ||
      this.relationNames.some((name) => name in doc);
    if (doc[this.primaryPath] === pk && !strip) return doc;
    const stored = { ...doc, [this.primaryPath]: pk };
    if (strip) {
      this.resultFields.forEach(({ name }) => delete stored[name]);
      this.derivedFields.forEach(({ name }) => delete stored[name]);
      this.relationNames.forEach((name) => delete stored[name]);
    }
    return stored;
  }

  /**
   * Whether `field` reads back as part of the document but is never written: `inResult`, derived,
   * or a relation.
   */
  isResultField(field: string): boolean {
    return this.resultFields.some(({ name }) => name === field) || this.isDerived(field) || this.isRelation(field);
  }

  isRelation(field: string): boolean {
    return this.relationNames.includes(field);
  }

  isDerived(field: string): boolean {
    return this.derivedFields.some(({ name }) => name === field);
  }

  /**
   * What a SELECT or RETURNING lists after `d` so {@link parse} can read the `inResult` fields
   * back: `, t."field" AS _sqv0, …`, or nothing when there are none. `table` qualifies the columns.
   */
  resultColumns(table?: string): string {
    const prefix = table ? `${table}.` : '';
    return this.resultFields.map(({ name, alias }) => `, ${prefix}${quoteIdent(name)} AS ${alias}`).join('');
  }

  /**
   * A stored document as reads return it, from a row holding `d` and the {@link resultColumns}:
   * its `inResult` fields are the values of their columns, the very ones queries filter and sort on.
   */
  parse(row: SqlRow): any {
    const doc = JSON.parse(row.d);
    if (doc === null || typeof doc !== 'object') return doc;
    for (const { name, alias, boolean, nullable } of this.resultFields) {
      const value = row[alias];
      if (value === undefined || (value === null && !nullable)) continue;
      doc[name] = value === null ? null : boolean ? value !== 0 : value;
    }
    // Derived fields last, so they see the document as reads return it.
    for (const { name, derive } of this.derivedFields) {
      const value = derive(doc);
      if (value !== undefined) doc[name] = value;
    }
    return doc;
  }

  /**
   * The row a document written from JavaScript reads back as, without reading it: its `inResult`
   * columns as the write computed them.
   */
  writtenRow(doc: any, raw: string): SqlRow {
    const row: SqlRow = { d: raw };
    for (const { alias, compute } of this.resultFields) row[alias] = toSqlValue(compute(doc));
    return row;
  }

  /**
   * Whether a write must read the document before writing it, because a computed column follows
   * what it changes and cannot be computed from the write alone. `touched` are the top-level fields
   * it changes; `given` those whose whole new value it holds (a patch's fields, an update's `$set`
   * of a top-level field). A computed column without declared deps follows everything.
   */
  computedNeedsDoc(touched: ReadonlySet<string>, given: ReadonlySet<string>): boolean {
    return this.computedColumns.some((column) => {
      if (!column.deps) return true;
      if (!column.deps.some((dep) => touched.has(dep))) return false;
      return !column.deps.every((dep) => given.has(dep));
    });
  }

  /** Computed columns a write recomputes from its own values: those it gives every dependency of. */
  computedFromWrite(touched: ReadonlySet<string>): ColumnDef[] {
    return this.computedColumns.filter((column) => column.deps?.some((dep) => touched.has(dep)));
  }

  getPrimary(doc: any): string | number {
    const key = doc[this.primaryPath];
    const composite = this.schema.compositeKey;
    if (!composite || (key !== undefined && key !== null)) return key;
    return composite.fields.map((f) => doc[f]).join(composite.separator);
  }

  /**
   * `INSERT ... ON CONFLICT DO UPDATE`: a write replaces the whole document. With `onlyIf`, an
   * existing row is replaced only when that condition holds (`excluded` is the incoming row); with
   * `returning`, the rows actually written come back as `k` and `d`, which is how a caller learns
   * which ones the condition skipped. With `ifStored`, only a row that still holds a given document
   * is replaced, and nothing is inserted: two more parameters follow, its key and its `_data`.
   */
  upsertSql(
    options: { onlyIf?: string; ifStored?: boolean; returning?: boolean; keepFields?: readonly string[] } = {}
  ): string {
    const fields = [this.primaryPath, ...this.writtenColumns().map((c) => c.name), DATA_COLUMN];
    const keep = options.keepFields?.length ? options.keepFields : undefined;
    const kept = keep ? this.keptColumnRoots(keep) : undefined;
    const updates = fields
      .filter((f) => f !== this.primaryPath)
      .map((f) => {
        if (f === DATA_COLUMN && keep) return `${quoteIdent(f)} = ${this.keptDataSql(keep)}`;
        const root = kept?.get(f);
        if (root !== undefined) return `${quoteIdent(f)} = ${this.keptColumnSql(f, root)}`;
        return `${quoteIdent(f)} = excluded.${quoteIdent(f)}`;
      });
    const table = quoteIdent(this.name);
    const values = fields.map(() => '?').join(', ');
    // Checked before the insert, not in the `DO UPDATE`: that one is not reached when the row is gone,
    // and the insert would bring it back.
    const source = options.ifStored
      ? `SELECT ${values} WHERE EXISTS (SELECT 1 FROM ${table} WHERE ${quoteIdent(this.primaryPath)} = ? AND ${quoteIdent(DATA_COLUMN)} = ?)`
      : `VALUES (${values})`;
    return (
      `INSERT INTO ${table} (${fields.map(quoteIdent).join(', ')}) ${source} ` +
      `ON CONFLICT(${quoteIdent(this.primaryPath)}) DO UPDATE SET ${updates.join(', ')}` +
      (options.onlyIf ? ` WHERE ${options.onlyIf}` : '') +
      (options.returning
        ? ` RETURNING ${quoteIdent(this.primaryPath)} AS k, ${quoteIdent(DATA_COLUMN)} AS d${this.resultColumns()}`
        : '')
    );
  }

  /**
   * The `onlyIf` of an upsert that must not replace a newer document: true unless the stored
   * row's `path` is greater than the incoming one's. A missing value on either side does not
   * block the write, as there is nothing to compare.
   */
  notOlderCondition(path: string): string {
    const info = this.resolvePath(path);
    const table = quoteIdent(this.name);
    let stored: string;
    let incoming: string;
    if (info.kind === 'column') {
      stored = `${table}.${quoteIdent(info.field)}`;
      incoming = `excluded.${quoteIdent(info.field)}`;
    } else if (info.kind === 'json') {
      const literal = jsonPathLiteral(info.path);
      stored = `json_extract(${table}.${quoteIdent(DATA_COLUMN)}, ${literal})`;
      incoming = `json_extract(excluded.${quoteIdent(DATA_COLUMN)}, ${literal})`;
    } else {
      throw new SqliveQueryError(`ifNewer needs a field with one value, and ${path} is an array`);
    }
    return `NOT COALESCE(${stored} > ${incoming}, 0)`;
  }

  /**
   * The `onlyIf` of an upsert that leaves an equal document alone: true when the stored row's JSON
   * differs from the incoming one's. The other columns are read from the document, so they cannot
   * differ while it is the same.
   */
  changedCondition(keepFields?: readonly string[]): string {
    const data = quoteIdent(DATA_COLUMN);
    const incoming = keepFields?.length ? this.keptDataSql(keepFields) : `excluded.${data}`;
    return `${quoteIdent(this.name)}.${data} IS NOT ${incoming}`;
  }

  /**
   * Refuses the `keepFields` of an upsert that SQL alone cannot carry over: a field must be a top-level one stored in
   * the document. Its columns, a path column or an array index, are kept with it (see {@link keptColumnSql}): SQL
   * copies them from the stored row as it copies the field. The primary key, a field a computed column or the search
   * text reads, or one that reads back without being stored, would need its value from JavaScript, which an upsert
   * that does not read first does not have.
   */
  assertKeepable(fields: readonly string[]): void {
    const unread = this.computedColumns.some((column) => !column.deps);
    fields.forEach((field) => {
      const fail = (why: string) => {
        throw new SqliveError(`collection ${this.name}: cannot keep ${field} on upsert: ${why}`);
      };
      if (!field || field.includes('.')) fail('only a top-level field can be kept');
      if (field === this.primaryPath) fail('it is the primary key');
      if (this.isResultField(field)) fail('it is not stored');
      if (this.columnByName.get(field)?.computed) fail('it is computed');
      if (unread || this.computedColumns.some((column) => column.deps?.includes(field))) {
        fail('a computed column may read it');
      }
      if (this.search?.roots.has(field)) fail('the search text reads it');
    });
  }

  /**
   * The written columns an upsert keeping `fields` keeps too, each with the field it is read from. A generated column
   * is left out: SQLite reads it from the document, which keeps the field.
   */
  private keptColumnRoots(fields: readonly string[]): Map<string, string> {
    const kept = new Map<string, string>();
    fields.forEach((field) =>
      this.columnsOf(field)
        .filter((column) => !column.virtual && !column.computed)
        .forEach((column) => kept.set(column.name, field))
    );
    return kept;
  }

  /**
   * A column's value in an upsert that keeps the field `root` it is read from: the stored row's when the incoming
   * document lacks the field, as {@link keptDataSql} keeps the field, so the column and the document still agree.
   * Otherwise the incoming one, which JavaScript read from the incoming document.
   */
  private keptColumnSql(column: string, root: string): string {
    const lacks = `json_type(excluded.${quoteIdent(DATA_COLUMN)}, ${jsonPathLiteral([root])}) IS NULL`;
    const name = quoteIdent(column);
    return `CASE WHEN ${lacks} THEN ${quoteIdent(this.name)}.${name} ELSE excluded.${name} END`;
  }

  /**
   * The stored document of an upsert that keeps `fields`: the incoming one, plus each of those fields it lacks, as the
   * stored one has it. A field neither has stays absent (`json_patch` drops the nulls of `json_object`). The kept
   * fields come after the incoming ones.
   */
  keptDataSql(fields: readonly string[]): string {
    const stored = `${quoteIdent(this.name)}.${quoteIdent(DATA_COLUMN)}`;
    const incoming = `excluded.${quoteIdent(DATA_COLUMN)}`;
    const pairs = fields.map((field) => {
      const path = jsonPathLiteral([field]);
      const name = `'${field.replace(/'/g, "''")}'`;
      return `${name}, json(CASE WHEN json_type(${incoming}, ${path}) IS NULL THEN ${stored} -> ${path} END)`;
    });
    return `json_patch(${incoming}, json_patch('{}', json_object(${pairs.join(', ')})))`;
  }

  /**
   * The parameter sets of an upsert, rows of an integer key in rising key order (stable, so of two
   * rows with the same key the later still wins). The key is the rowid, and the search triggers of
   * `column` and `sql` write each row's FTS entries as it is written: FTS5 flushes a segment to disk
   * at every step down in rowid, so rows in any other order cost a segment each (see
   * {@link searchWrites}). It also writes the table's B-tree in order.
   */
  inKeyOrder(batchParams: SqlValue[][]): SqlValue[][] {
    if (!this.integerKey) return batchParams;
    return batchParams.sort((a, b) => Number(a[0]) - Number(b[0]));
  }

  upsertParams(doc: any, raw: string): SqlValue[] {
    const params: SqlValue[] = [this.keyParam(doc[this.primaryPath])];
    for (const column of this.writtenColumns()) params.push(toSqlValue(column.read(doc)));
    params.push(raw);
    return params;
  }

  /** How a dotted path is read, decided from the schema alone so SQL and the JS matcher agree. */
  resolvePath(path: string): PathInfo {
    if (this.isDerived(path.split('.')[0])) {
      throw new SqliveQueryError(`cannot query ${path}: it is derived, not stored`);
    }
    if (path === this.primaryPath || this.scalarColumn(path)) return { kind: 'column', field: path };
    const segments = path.split('.');
    let fields: Record<string, FieldDef> | undefined = this.schema.fields;
    for (let i = 0; i < segments.length && fields; i++) {
      const field: FieldDef | undefined = fields[segments[i]];
      if (field?.kind === 'array') {
        const multi = this.multis.find((m) => m.path === path);
        return { kind: 'array', arrayPath: segments.slice(0, i + 1), elementPath: segments.slice(i + 1), multi };
      }
      fields = field?.kind === 'object' ? field.fields : undefined;
    }
    return { kind: 'json', path: segments };
  }
}
