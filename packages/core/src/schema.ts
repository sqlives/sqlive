import type { SqlJsonSchema, SqlStatement, SqlValue } from './types';

/**
 * Bumped whenever the table layout this file produces changes in a way an existing table cannot
 * absorb. Part of every table's signature, so old tables are rebuilt rather than misread.
 */
const LAYOUT_VERSION = 2;

/** Column holding the whole document as JSON text. Reads only ever parse this one. */
export const DATA_COLUMN = '_data';

export type ColumnType = 'TEXT' | 'INTEGER' | 'REAL';

export type ColumnDef = { field: string; type: ColumnType };

/**
 * How a dotted field path reaches its value. `column` when the path is a top-level scalar the
 * table stores as a real column; otherwise a JSON path, split at the first array the schema
 * declares (`arrayPath` is the array, `elementPath` what to read from each element, empty for the
 * element itself).
 */
export type PathInfo =
  | { kind: 'column'; field: string }
  | { kind: 'json'; path: string[] }
  | { kind: 'array'; arrayPath: string[]; elementPath: string[] };

export const quoteIdent = (name: string): string => `"${name.replace(/"/g, '""')}"`;

/** `$."a"."b"` — every key quoted, so field names never need validating. */
export const jsonPathLiteral = (path: string[]): string =>
  `'$${path.map((p) => `."${p.replace(/"/g, '\\"').replace(/'/g, "''")}"`).join('')}'`;

const columnTypeOf = (property: any): ColumnType | undefined => {
  switch (property?.type) {
    case 'integer':
    case 'boolean':
      return 'INTEGER';
    case 'number':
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
 * One collection's table: the primary key, one real column per top-level scalar property of the
 * schema, and the full document as JSON.
 *
 * The scalar columns duplicate what is already inside the JSON. That is the point: filters, sorts
 * and indexes on them read plain columns (an index over them can be covering, so a count never
 * touches the row), while a read still parses one string. Anything not declared as a top-level
 * scalar is still queryable, through `json_extract` / `json_each`, just not indexable.
 */
export class TableDef {
  readonly name: string;
  readonly primaryPath: string;
  readonly columns: ColumnDef[] = [];
  private readonly columnByField = new Map<string, ColumnDef>();
  readonly indexes: string[][];

  constructor(
    collection: string,
    readonly schema: SqlJsonSchema
  ) {
    this.name = collection;
    this.primaryPath = typeof schema.primaryKey === 'string' ? schema.primaryKey : schema.primaryKey.key;
    Object.keys(schema.properties || {}).forEach((field) => {
      if (field === this.primaryPath || field === DATA_COLUMN) return;
      const type = columnTypeOf(schema.properties[field]);
      if (!type) return;
      const column = { field, type };
      this.columns.push(column);
      this.columnByField.set(field, column);
    });
    // Every index ends in the primary key. Queries order by the primary key as the
    // final tie-break, and without it in the index SQLite cannot read rows in index order: it
    // fetches every match into a temp b-tree and sorts, so a LIMIT 100 page costs a full scan.
    this.indexes = (schema.indexes || []).map((index) => {
      const fields = Array.isArray(index) ? index.slice() : [index];
      if (fields[fields.length - 1] !== this.primaryPath) fields.push(this.primaryPath);
      return fields;
    });
    this.indexes.forEach((index) =>
      index.forEach((field) => {
        if (field !== this.primaryPath && !this.columnByField.has(field)) {
          throw new Error(`SqlDB: index field ${collection}.${field} must be a top-level scalar property`);
        }
      })
    );
  }

  isColumn(field: string): boolean {
    return field === this.primaryPath || this.columnByField.has(field);
  }

  /** Identity of the layout. A stored table whose signature differs is dropped and rebuilt. */
  signature(): string {
    return JSON.stringify({
      layout: LAYOUT_VERSION,
      version: this.schema.version,
      pk: this.primaryPath,
      columns: this.columns,
      indexes: this.indexes,
    });
  }

  createStatements(): SqlStatement[] {
    const table = quoteIdent(this.name);
    const columns = [
      `${quoteIdent(this.primaryPath)} TEXT NOT NULL UNIQUE`,
      ...this.columns.map((c) => `${quoteIdent(c.field)} ${c.type}`),
      `${quoteIdent(DATA_COLUMN)} TEXT NOT NULL`,
    ];
    // A rowid table rather than WITHOUT ROWID: documents (messages especially) are large, and
    // SQLite's own guidance is that WITHOUT ROWID only pays off for small rows.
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
      throw new Error(`SqlDB: document in ${this.name} has no primary key ${this.primaryPath}`);
    }
    if (doc[this.primaryPath] === pk) return doc;
    return { ...doc, [this.primaryPath]: pk };
  }

  getPrimary(doc: any): string {
    const pk = this.schema.primaryKey;
    if (typeof pk === 'string') return doc[pk];
    if (doc[pk.key] !== undefined && doc[pk.key] !== null) return doc[pk.key];
    return pk.fields.map((f) => doc[f]).join(pk.separator ?? '|');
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
    const params: SqlValue[] = [String(doc[this.primaryPath])];
    for (const column of this.columns) params.push(toSqlValue(doc[column.field]));
    params.push(raw);
    return params;
  }

  /** How a dotted path is read, decided from the schema alone so SQL and the JS matcher agree. */
  resolvePath(path: string): PathInfo {
    if (this.isColumn(path)) return { kind: 'column', field: path };
    const segments = path.split('.');
    let node: any = { properties: this.schema.properties };
    for (let i = 0; i < segments.length; i++) {
      node = node?.properties?.[segments[i]];
      if (node?.type === 'array') {
        return { kind: 'array', arrayPath: segments.slice(0, i + 1), elementPath: segments.slice(i + 1) };
      }
      if (!node) break;
    }
    return { kind: 'json', path: segments };
  }
}
