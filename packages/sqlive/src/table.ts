import type { CollectionSchema, FieldDef } from './schema';
import { SEARCH_TEXT_VERSION, substringValue, wordsValue } from './search';
import { SqliveError, SqliveQueryError } from './types';
import type { SqlStatement, SqlValue } from './types';

/**
 * Bumped whenever what this file creates changes in a way an existing table cannot absorb: the
 * columns, the index tables, or the text of a trigger (triggers are created once and never
 * compared). Part of every table's signature, so tables from an older layout are not misread.
 */
const LAYOUT_VERSION = 5;

/** Column holding the whole document as JSON text. Reads only ever parse this one. */
export const DATA_COLUMN = '_data';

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
  /** JSON path of a derived column, for SQL that has to recompute it. */
  path?: string[];
  /**
   * A generated column (`VIRTUAL`): SQLite reads it from `_data` with `json_extract` when it needs
   * it, so it takes no room in the row and no write sets it. Only its indexes store the value, and
   * every read outside them parses `_data`. When to pick which: see `IndexDef`.
   */
  virtual?: boolean;
  multi?: MultiIndex;
  /** Normalised text for full-text search: JavaScript computes it, so SQL cannot update it. */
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
  /** Column of the word index, when `words`. */
  wordColumn?: string;
  /** Column of the substring index, when `substring`. */
  substringColumn?: string;
};

/** The FTS5 tables of a collection, each reading its text from columns of the main table. */
export type SearchDef = {
  fields: SearchFieldDef[];
  /** unicode61 table over the word columns, when any field matches by words. */
  wordTable?: string;
  /** trigram table over the substring columns, when any field matches by substring. */
  substringTable?: string;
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
  search?: { path: string; words: boolean; substring: boolean; digits: boolean; text?: number }[];
};

/** Column names of a side table. Short, and unlikely to be a field name. */
export const SIDE_VALUE = '_sqv';
export const SIDE_KEY = '_sqk';
export const sideOrderColumn = (i: number): string => `_sqo${i}`;
/** Columns of normalised text. `_sq` names cannot be fields, so these never collide with one. */
const wordColumnOf = (path: string) => `_sqw.${path}`;
const substringColumnOf = (path: string) => `_sqt.${path}`;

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
    if ((key.kind !== 'string' && key.kind !== 'int') || key.compute || key.nullable || key.optional) {
      fail(`primary key ${this.primaryPath} must be a required string or integer field`);
    }
    Object.keys(schema.fields).forEach((field) => {
      if (field.startsWith('_sq') || field === DATA_COLUMN || field.includes('.') || field.includes('[')) {
        fail(`${field} cannot be used as a field name`);
      }
    });
    this.integerKey = key.kind === 'int';

    const addColumn = (column: ColumnDef) => {
      this.columns.push(column);
      this.columnByName.set(column.name, column);
      if (column.root === undefined) return;
      const list = this.columnsByRoot.get(column.root) || [];
      list.push(column);
      this.columnsByRoot.set(column.root, list);
    };
    /** The scalar a path leads to, and its column type ('' when the schema does not say). */
    const scalarAt = (path: string, what: string): { segments: string[]; type: ColumnType; def?: FieldDef } => {
      const segments = path.split('.');
      let def: FieldDef | undefined = schema.fields[segments[0]];
      if (!def) fail(`${what} ${path} is not a field`);
      for (let i = 1; i < segments.length && def; i++) {
        if (def.kind === 'array') fail(`${what} ${path} goes through an array: declare it as a multi index`);
        if (def.kind === 'json') return { segments, type: '' };
        if (def.kind !== 'object') fail(`${what} ${path} goes through ${segments[i - 1]}, which is not an object`);
        def = def.fields?.[segments[i]];
        if (!def) fail(`${what} ${path} is not a field`);
      }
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
      const compute = def.compute;
      if (compute) addColumn({ name: field, type, read: compute, computed: true });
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
      const info = this.resolvePath(path);
      if (info.kind !== 'array') return fail(`multi index ${path} does not lead into an array`);
      if (this.multis.some((multi) => multi.path === path)) fail(`multi index ${path} is declared twice`);
      const { arrayPath, elementPath } = info;
      const root = schema.fields[arrayPath[0]];
      const compute = arrayPath.length === 1 ? root.compute : undefined;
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
    this.hasComputed = this.columns.some((column) => column.computed);

    const searchFields = Object.keys(schema.search || {});
    if (searchFields.length) {
      const fields = searchFields.map((path): SearchFieldDef => {
        const given = schema.search![path];
        const options = typeof given === 'number' ? { weight: given } : given || {};
        const digits = !!options.digits;
        const match = options.match || (digits ? 'substring' : 'words');
        if (match !== 'words' && match !== 'substring' && match !== 'both')
          fail(`search ${path}: unknown match ${match}`);
        const weight = options.weight ?? 1;
        if (!(weight > 0)) fail(`search ${path}: weight must be a positive number`);
        const { segments, def } = scalarAt(path, 'search field');
        if (def && def.kind !== 'string' && def.kind !== 'int' && def.kind !== 'float') {
          fail(`search field ${path} must hold text or a number`);
        }
        const field: SearchFieldDef = {
          path,
          segments,
          weight,
          words: match !== 'substring',
          substring: match !== 'words',
          digits,
        };
        const read = (doc: any) => getPath(doc, segments);
        if (field.words) {
          field.wordColumn = wordColumnOf(path);
          addColumn({
            name: field.wordColumn,
            type: 'TEXT',
            root: segments[0],
            search: true,
            read: (doc) => wordsValue(read(doc), digits),
          });
        }
        if (field.substring) {
          field.substringColumn = substringColumnOf(path);
          addColumn({
            name: field.substringColumn,
            type: 'TEXT',
            root: segments[0],
            search: true,
            read: (doc) => substringValue(read(doc), digits),
          });
        }
        return field;
      });
      this.search = {
        fields,
        wordTable: fields.some((f) => f.words) ? `${collection}___sqw` : undefined,
        substringTable: fields.some((f) => f.substring) ? `${collection}___sqt` : undefined,
      };
    }
    this.tracked = this.hasComputed || !!this.search;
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
    // Weights are not stored: they only change how results are ranked.
    if (this.search) {
      layout.search = this.search.fields.map(({ path, words, substring, digits }) => ({
        path,
        words,
        substring,
        digits,
        text: SEARCH_TEXT_VERSION,
      }));
    }
    return layout;
  }

  /** Identity of the layout. A stored table whose signature differs no longer matches the schema. */
  signature(): string {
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

  createStatements(): SqlStatement[] {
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
    if (this.search) statements.push(...this.searchStatements(this.search));
    return statements;
  }

  /**
   * The FTS5 tables of full-text search and the triggers that keep them in step. Each is an
   * external-content table: it indexes the normalised text columns of the main table and stores
   * no copy of them. Every row gets an entry, even one with no text, as FTS5 expects of a content
   * table; an update re-indexes a row only when one of its texts changed.
   */
  private searchStatements(search: SearchDef): SqlStatement[] {
    const table = quoteIdent(this.name);
    const content = `'${this.name.replace(/'/g, "''")}'`;
    const statements: SqlStatement[] = [];
    const add = (fts: string, columns: string[], tokenize: string) => {
      const name = quoteIdent(fts);
      const cols = columns.map(quoteIdent);
      const values = (row: 'OLD' | 'NEW') => cols.map((c) => `${row}.${c}`).join(', ');
      const insert = `INSERT INTO ${name} (rowid, ${cols.join(', ')}) VALUES (NEW.rowid, ${values('NEW')})`;
      const remove = `INSERT INTO ${name} (${name}, rowid, ${cols.join(', ')}) VALUES ('delete', OLD.rowid, ${values('OLD')})`;
      const changed = cols.map((c) => `OLD.${c} IS NOT NEW.${c}`).join(' OR ');
      const trigger = (suffix: string) => quoteIdent(`${fts}_${suffix}`);
      statements.push(
        {
          sql: `CREATE VIRTUAL TABLE IF NOT EXISTS ${name} USING fts5(${cols.join(', ')}, content=${content}, tokenize="${tokenize}")`,
        },
        { sql: `CREATE TRIGGER IF NOT EXISTS ${trigger('ai')} AFTER INSERT ON ${table} BEGIN ${insert}; END` },
        { sql: `CREATE TRIGGER IF NOT EXISTS ${trigger('ad')} AFTER DELETE ON ${table} BEGIN ${remove}; END` },
        {
          sql:
            `CREATE TRIGGER IF NOT EXISTS ${trigger('au')} AFTER UPDATE OF ${cols.join(', ')} ON ${table} ` +
            `WHEN ${changed} BEGIN ${remove}; ${insert}; END`,
        }
      );
    };
    const words = search.fields.flatMap((f) => (f.wordColumn ? [f.wordColumn] : []));
    const substrings = search.fields.flatMap((f) => (f.substringColumn ? [f.substringColumn] : []));
    // Marks are part of a word (by default unicode61 splits words at them): the vowels and tones
    // of Thai, Lao and Khmer, which normalising keeps.
    if (search.wordTable) add(search.wordTable, words, "unicode61 remove_diacritics 2 categories 'L* N* Co M*'");
    if (search.substringTable) add(search.substringTable, substrings, 'trigram');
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
    return tables;
  }

  dropStatements(): SqlStatement[] {
    return [{ sql: `DROP TABLE IF EXISTS ${quoteIdent(this.name)}` }];
  }

  /** The document as stored: primary key filled in (composite keys are derived from their fields). */
  normalizeDoc(doc: any): any {
    const pk = this.getPrimary(doc);
    if (pk === undefined || pk === null || pk === '') {
      throw new SqliveError(`collection ${this.name}: document has no primary key ${this.primaryPath}`);
    }
    if (doc[this.primaryPath] === pk) return doc;
    return { ...doc, [this.primaryPath]: pk };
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
   * which ones the condition skipped.
   */
  upsertSql(options: { onlyIf?: string; returning?: boolean } = {}): string {
    const fields = [this.primaryPath, ...this.writtenColumns().map((c) => c.name), DATA_COLUMN];
    const updates = fields
      .filter((f) => f !== this.primaryPath)
      .map((f) => `${quoteIdent(f)} = excluded.${quoteIdent(f)}`);
    return (
      `INSERT INTO ${quoteIdent(this.name)} (${fields.map(quoteIdent).join(', ')}) ` +
      `VALUES (${fields.map(() => '?').join(', ')}) ` +
      `ON CONFLICT(${quoteIdent(this.primaryPath)}) DO UPDATE SET ${updates.join(', ')}` +
      (options.onlyIf ? ` WHERE ${options.onlyIf}` : '') +
      (options.returning ? ` RETURNING ${quoteIdent(this.primaryPath)} AS k, ${quoteIdent(DATA_COLUMN)} AS d` : '')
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

  upsertParams(doc: any, raw: string): SqlValue[] {
    const params: SqlValue[] = [this.keyParam(doc[this.primaryPath])];
    for (const column of this.writtenColumns()) params.push(toSqlValue(column.read(doc)));
    params.push(raw);
    return params;
  }

  /** How a dotted path is read, decided from the schema alone so SQL and the JS matcher agree. */
  resolvePath(path: string): PathInfo {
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
