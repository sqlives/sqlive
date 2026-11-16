import type { CollectionSchema, FieldDef } from './schema';
import { SqliveError } from './types';
import type { SqlStatement, SqlValue } from './types';

/**
 * Bumped whenever the table layout this file produces changes in a way an existing table cannot
 * absorb. Part of every table's signature, so old tables are rebuilt rather than misread.
 */
const LAYOUT_VERSION = 3;

/** Column holding the whole document as JSON text. Reads only ever parse this one. */
export const DATA_COLUMN = '_data';

export type ColumnType = 'TEXT' | 'INTEGER' | 'REAL';

export type ColumnDef = { field: string; type: ColumnType; compute?: (doc: any) => unknown };

/**
 * How a dotted field path reaches its value. `column` when the table stores the field as a real
 * column; otherwise a JSON path, split at the first array the schema declares (`arrayPath` is the
 * array, `elementPath` what to read from each element, empty for the element itself).
 */
export type PathInfo =
  | { kind: 'column'; field: string }
  | { kind: 'json'; path: string[] }
  | { kind: 'array'; arrayPath: string[]; elementPath: string[] };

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
 * field SQL has to see.
 *
 * The document is the source of truth and the only thing a read parses. A column exists for a
 * field only when something needs one: it is part of an index, it was declared with `.column()`,
 * or it is computed. Every such column repeats bytes already in the JSON, so a field that is only
 * displayed costs nothing extra, and a schema with no indexes is a two-column table. Fields without
 * a column can still be filtered on, through `json_extract` / `json_each`; that just cannot use an
 * index.
 *
 * An integer primary key is the table's rowid, so it needs no index of its own.
 */
export class TableDef {
  readonly name: string;
  readonly primaryPath: string;
  /** The primary key is an integer and doubles as the rowid. */
  readonly integerKey: boolean;
  readonly columns: ColumnDef[] = [];
  private readonly columnByField = new Map<string, ColumnDef>();
  readonly indexes: string[][];
  /** Some column is derived by a function, so SQL alone cannot keep it current. */
  readonly hasComputed: boolean;

  constructor(
    collection: string,
    readonly schema: CollectionSchema
  ) {
    this.name = collection;
    this.primaryPath = schema.primaryKey;
    const fail = (message: string): never => {
      throw new SqliveError(`collection ${collection}: ${message}`);
    };
    const key = schema.fields[this.primaryPath];
    if (!key) fail(`primary key ${this.primaryPath} is not a field`);
    if ((key.kind !== 'string' && key.kind !== 'int') || key.compute || key.nullable || key.optional) {
      fail(`primary key ${this.primaryPath} must be a required string or integer field`);
    }
    if (schema.fields[DATA_COLUMN]) fail(`${DATA_COLUMN} is a reserved field name`);
    this.integerKey = key.kind === 'int';

    // Every index ends in the primary key. Queries order by the primary key as the final
    // tie-break, and without it in the index SQLite cannot read rows in index order: it fetches
    // every match into a temp b-tree and sorts, so a LIMIT 100 page costs a full scan.
    this.indexes = (schema.indexes || []).map((index) => {
      const fields = index.slice();
      if (!fields.length) fail('an index needs at least one field');
      if (fields[fields.length - 1] !== this.primaryPath) fields.push(this.primaryPath);
      return fields;
    });
    const indexed = new Set(this.indexes.flat());
    indexed.forEach((field) => {
      if (!schema.fields[field]) fail(`index field ${field} is not a field`);
    });
    Object.keys(schema.fields).forEach((field) => {
      const def = schema.fields[field];
      if (field === this.primaryPath || !(indexed.has(field) || def.column || def.compute)) return;
      const type = columnTypeOf(def);
      if (!type) return fail(`${field} cannot be a column or part of an index: it is not a scalar`);
      const column: ColumnDef = { field, type, compute: def.compute };
      this.columns.push(column);
      this.columnByField.set(field, column);
    });
    this.hasComputed = this.columns.some((column) => column.compute);
  }

  isColumn(field: string): boolean {
    return field === this.primaryPath || this.columnByField.has(field);
  }

  /** Reads a column's value from a document: the field itself, or what its function derives. */
  columnValue(doc: any, field: string): unknown {
    const compute = this.columnByField.get(field)?.compute;
    return compute ? compute(doc) : doc[field];
  }

  /** The primary key as SQLite stores it. */
  keyParam(key: string | number): string | number {
    if (!this.integerKey) return String(key);
    const value = Number(key);
    if (!Number.isInteger(value))
      throw new SqliveError(`collection ${this.name}: ${String(key)} is not an integer key`);
    return value;
  }

  /** Identity of the layout. A stored table whose signature differs is dropped and rebuilt. */
  signature(): string {
    return JSON.stringify({
      layout: LAYOUT_VERSION,
      version: this.schema.version,
      pk: this.primaryPath,
      integerKey: this.integerKey,
      columns: this.columns.map(({ field, type }) => ({ field, type })),
      indexes: this.indexes,
    });
  }

  createStatements(): SqlStatement[] {
    const table = quoteIdent(this.name);
    const columns = [
      `${quoteIdent(this.primaryPath)} ${this.integerKey ? 'INTEGER PRIMARY KEY' : 'TEXT NOT NULL UNIQUE'}`,
      ...this.columns.map((c) => `${quoteIdent(c.field)} ${c.type}`),
      `${quoteIdent(DATA_COLUMN)} TEXT NOT NULL`,
    ];
    // A rowid table rather than WITHOUT ROWID: documents are large, and SQLite's own guidance is
    // that WITHOUT ROWID only pays off for small rows.
    const statements: SqlStatement[] = [{ sql: `CREATE TABLE IF NOT EXISTS ${table} (${columns.join(', ')})` }];
    this.indexes.forEach((index) => {
      const indexName = quoteIdent(`idx_${this.name}_${index.join('_')}`);
      statements.push({
        sql: `CREATE INDEX IF NOT EXISTS ${indexName} ON ${table} (${index.map(quoteIdent).join(', ')})`,
      });
    });
    return statements;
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

  /** `INSERT ... ON CONFLICT DO UPDATE`: a write replaces the whole document. */
  upsertSql(): string {
    const fields = [this.primaryPath, ...this.columns.map((c) => c.field), DATA_COLUMN];
    const updates = fields
      .filter((f) => f !== this.primaryPath)
      .map((f) => `${quoteIdent(f)} = excluded.${quoteIdent(f)}`);
    return (
      `INSERT INTO ${quoteIdent(this.name)} (${fields.map(quoteIdent).join(', ')}) ` +
      `VALUES (${fields.map(() => '?').join(', ')}) ` +
      `ON CONFLICT(${quoteIdent(this.primaryPath)}) DO UPDATE SET ${updates.join(', ')}`
    );
  }

  upsertParams(doc: any, raw: string): SqlValue[] {
    const params: SqlValue[] = [this.keyParam(doc[this.primaryPath])];
    for (const column of this.columns)
      params.push(toSqlValue(column.compute ? column.compute(doc) : doc[column.field]));
    params.push(raw);
    return params;
  }

  /** How a dotted path is read, decided from the schema alone so SQL and the JS matcher agree. */
  resolvePath(path: string): PathInfo {
    if (this.isColumn(path)) return { kind: 'column', field: path };
    const segments = path.split('.');
    let fields: Record<string, FieldDef> | undefined = this.schema.fields;
    for (let i = 0; i < segments.length && fields; i++) {
      const field: FieldDef | undefined = fields[segments[i]];
      if (field?.kind === 'array') {
        return { kind: 'array', arrayPath: segments.slice(0, i + 1), elementPath: segments.slice(i + 1) };
      }
      fields = field?.kind === 'object' ? field.fields : undefined;
    }
    return { kind: 'json', path: segments };
  }
}
