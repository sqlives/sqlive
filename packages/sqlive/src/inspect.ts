import { Collection } from './collection';
import type { CollectionHost } from './collection';
import { META_TABLE_NAME, parseLayout } from './database';
import type { CollectionSchema, FieldDef, IndexDef } from './schema';
import { explainSearchText, indexedSearchText, inspectSearch, searchTerms, searchVocabulary } from './searchInspect';
import type { InspectedSearch, SearchPart, SearchTerm, SearchTermsOptions, SearchVocabulary } from './searchInspect';
import { measureSize } from './size';
import type { DatabaseSize } from './size';
import { quoteIdent, TableDef } from './table';
import type { StoredLayout } from './table';
import { createEmptyStats, SqliveError } from './types';
import type { SqlDriver, SqlRow, SqlValue } from './types';

/** A collection as the file records it. */
export type InspectedCollection = {
  name: string;
  /** What the table was built from, as stored next to it. */
  layout: StoredLayout;
  /** Each ordinary index by its SQLite name, with its fields (the primary key last). */
  indexes: { name: string; fields: string[] }[];
  /** Why the collection could not be rebuilt from its layout. Only `sql()` reads it then. */
  error?: string;
};

/** One row of `sqlite_master`. */
export type SqliteObject = { type: string; name: string; table: string; sql: string | null };

export type SqlResult = {
  columns: string[];
  rows: SqlRow[];
  /** More rows matched than `maxRows`; only the first `maxRows` are here. */
  truncated: boolean;
  ms: number;
};

const sqlKind = (type: string): FieldDef['kind'] =>
  type === 'INTEGER' ? 'int' : type === 'REAL' ? 'float' : type === 'TEXT' ? 'string' : 'json';

/**
 * A schema that rebuilds a stored table's layout: enough to compile queries and searches against
 * it, without the app's own schema. Field types come from the column types (booleans read as
 * integers), objects and paths into them are `json`, and computed fields are plain fields whose
 * columns hold what the app computed.
 */
export const schemaFromLayout = (layout: StoredLayout): CollectionSchema => {
  const fields: Record<string, FieldDef> = { [layout.pk]: { kind: layout.integerKey ? 'int' : 'string' } };
  const indexed = new Set([...layout.indexes.flat(), ...layout.multis.flatMap((multi) => multi.orderBy)]);
  const rootOf = (path: string) => {
    const root = path.split('.')[0];
    if (root !== path) fields[root] ??= { kind: 'json' };
    return root;
  };
  for (const { name, type } of layout.columns) {
    // Columns of array indexes and of search text are rebuilt from those declarations below.
    if (name.startsWith('_sq') || name.endsWith('[]')) continue;
    if (name.includes('.')) {
      rootOf(name);
      continue;
    }
    const kind = sqlKind(type);
    fields[name] = kind !== 'json' && !indexed.has(name) ? { kind, column: true } : { kind };
  }
  for (const { path } of layout.multis) fields[path.split('.')[0]] = { kind: 'array', item: { kind: 'json' } };
  const search: NonNullable<CollectionSchema['search']> = {};
  for (const field of layout.search || []) {
    if (rootOf(field.path) === field.path) fields[field.path] ??= { kind: 'string' };
    const match = field.words && field.substring ? 'both' : field.words ? 'words' : 'substring';
    search[field.path] = {
      match,
      digits: field.digits,
      ...(field.weight ? { weight: field.weight } : {}),
      ...(field.normalize ? { normalize: field.normalize } : {}),
      ...(field.cleanup ? { cleanup: field.cleanup } : {}),
    };
  }
  // An index was declared `virtual` exactly when one of its fields has a generated column: a field
  // any other index stores is stored, so its column says nothing about this index.
  const generated = new Set(layout.columns.filter((column) => column.virtual).map((column) => column.name));
  const virtual = (fields: string[]) => (fields.some((field) => generated.has(field)) ? { virtual: true } : {});
  const indexes: IndexDef[] = [
    ...layout.indexes.map((index) => ({ fields: index.slice(), ...virtual(index) })),
    ...layout.multis.map(({ path, orderBy }) => ({ path, multi: true, orderBy: orderBy.slice(), ...virtual(orderBy) })),
  ];
  return {
    version: layout.version,
    primaryKey: layout.pk,
    fields,
    indexes,
    ...(layout.search ? { search, searchSync: layout.searchSync || 'column' } : {}),
  };
};

/** SQL that runs at most one statement: `;` ends the text, outside quotes and comments. */
const oneStatement = (sql: string): string => {
  let end = -1;
  for (let i = 0; i < sql.length; i++) {
    const c = sql[i];
    if (c === "'" || c === '"' || c === '`' || c === '[') {
      const close = c === '[' ? ']' : c;
      i = sql.indexOf(close, i + 1);
      if (i < 0) break;
    } else if (c === '-' && sql[i + 1] === '-') {
      i = sql.indexOf('\n', i);
      if (i < 0) break;
    } else if (c === '/' && sql[i + 1] === '*') {
      i = sql.indexOf('*/', i + 2);
      if (i < 0) break;
      i++;
    } else if (c === ';') {
      end = i;
      break;
    }
  }
  if (end < 0) return sql.trim();
  const rest = sql
    .slice(end + 1)
    .replace(/--[^\n]*/g, '')
    .replace(/\/\*[\s\S]*?\*\//g, '');
  if (rest.trim().replace(/;/g, '')) throw new SqliveError('one statement at a time');
  return sql.slice(0, end).trim();
};

/** Opcodes of statements that change the file or the connection without opening a write transaction. */
const CHANGING_OPCODES = new Set(['Vacuum', 'JournalMode', 'VUpdate', 'VCreate', 'VDestroy']);

/**
 * Read-only access to a database file that SQLive wrote, without the app's schema: the
 * collections recorded in the file, queries and searches on them, raw SQL, and sizes. Devtools
 * open one on a connection of their own (a tab of a multi-tab web app, for example).
 *
 * Nothing goes through it that could write. Collections reject writes, and `sql()` refuses any
 * statement whose bytecode would open a write transaction: a write that bypassed the app's
 * database would leave its live queries stale and its indexes out of step.
 */
export class Inspector {
  private list: InspectedCollection[] = [];
  private readonly collections = new Map<string, Collection<any>>();
  private readonly host: CollectionHost;
  private readonly listeners = new Set<(tables: string[]) => void>();
  private readonly unsubscribe?: () => void;

  private constructor(readonly driver: SqlDriver) {
    this.host = {
      read: async (statement) => (await driver.execute([statement]))[0],
      write: () => Promise.reject(new SqliveError('the inspector only reads')),
      stats: createEmptyStats(),
    };
    // Another connection committed: live queries of the inspector follow, then whoever listens.
    this.unsubscribe = driver.shared?.subscribe((changes) => {
      void Promise.all(changes.map(({ table, keys }) => this.collections.get(table)?.refresh(keys))).then(
        () => this.listeners.forEach((listener) => listener(changes.map((change) => change.table))),
        () => undefined
      );
    });
  }

  static async open(driver: SqlDriver): Promise<Inspector> {
    const inspector = new Inspector(driver);
    await inspector.reload();
    return inspector;
  }

  /** The collections the file records, by name. */
  get collectionList(): readonly InspectedCollection[] {
    return this.list;
  }

  /** Reads the recorded collections again: after the app opened with another schema, say. */
  async reload(): Promise<void> {
    const [[found]] = await this.driver.execute([
      { sql: "SELECT COUNT(*) AS c FROM sqlite_master WHERE type = 'table' AND name = ?", params: [META_TABLE_NAME] },
    ]);
    const rows = Number(found?.c)
      ? (await this.driver.execute([{ sql: `SELECT name, signature FROM ${quoteIdent(META_TABLE_NAME)}` }]))[0]
      : [];
    this.collections.clear();
    this.list = rows
      .map((row): InspectedCollection => {
        const name = String(row.name);
        const layout = parseLayout(String(row.signature));
        try {
          const def = new TableDef(name, schemaFromLayout(layout));
          this.collections.set(name, new Collection(this.host, def));
          return { name, layout, indexes: def.indexes.map((fields) => ({ name: def.indexName(fields), fields })) };
        } catch (err: any) {
          return { name, layout, indexes: [], error: String(err?.message || err) };
        }
      })
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  /**
   * A collection to read: `find`, `count`, `explain`, `search`, `get`, `live`. Its writes reject.
   * Documents come back as stored; computed fields are not part of them.
   */
  collection(name: string): Collection<any> {
    const found = this.collections.get(name);
    if (!found) {
      const listed = this.list.find((c) => c.name === name);
      throw new SqliveError(listed?.error ? `collection ${name}: ${listed.error}` : `unknown collection ${name}`);
    }
    return found;
  }

  /** Called with the tables another connection changed, after the inspector's live queries caught up. */
  onChange(listener: (tables: string[]) => void): () => void {
    this.listeners.add(listener);
    return () => void this.listeners.delete(listener);
  }

  /** `db.size()`, with every recorded collection. */
  size(options: { collections?: boolean } = {}): Promise<DatabaseSize> {
    return measureSize(this.driver, options.collections ? this.list.map((c) => c.name) : undefined);
  }

  /** A collection's search: its fields, and for each FTS5 table its documents, segments and size. */
  search(name: string): Promise<InspectedSearch> {
    return inspectSearch(this.driver, this.collection(name).def);
  }

  /** How big a search table's dictionary is, and what its terms are made of. Reads all of it. */
  searchVocabulary(name: string, kind: 'words' | 'substring'): Promise<SearchVocabulary> {
    return searchVocabulary(this.driver, this.collection(name).def, kind);
  }

  /** A page of a search table's dictionary: each term with its documents and occurrences. */
  searchTerms(name: string, kind: 'words' | 'substring', options?: SearchTermsOptions): Promise<SearchTerm[]> {
    return searchTerms(this.driver, this.collection(name).def, kind, options);
  }

  /** The FTS5 queries a search for `text` runs, with the documents each matches on its own. */
  explainSearch(name: string, text: string): Promise<SearchPart[]> {
    return explainSearchText(this.driver, this.collection(name).def, text);
  }

  /** What a search field's tables would hold for `text`: cleaned and normalised as it is indexed. */
  indexedText(name: string, path: string, text: string): { words: string | null; substring: string | null } {
    return indexedSearchText(this.collection(name).def, path, text);
  }

  /** Tables, indexes, triggers and views, as SQLite lists them. */
  async objects(): Promise<SqliteObject[]> {
    const [rows] = await this.driver.execute([
      { sql: 'SELECT type, name, tbl_name AS tbl, sql FROM sqlite_master ORDER BY tbl_name, type DESC, name' },
    ]);
    return rows.map((row) => ({
      type: String(row.type),
      name: String(row.name),
      table: String(row.tbl),
      sql: row.sql === null ? null : String(row.sql),
    }));
  }

  /**
   * Runs one statement that only reads: a `SELECT`, `EXPLAIN`, or a `PRAGMA` that does not set
   * anything. A query returns at most `maxRows` rows (default 1000).
   */
  async sql(text: string, params: SqlValue[] = [], options: { maxRows?: number } = {}): Promise<SqlResult> {
    const sql = oneStatement(text);
    if (!sql) throw new SqliveError('no statement');
    if (/^(ATTACH|DETACH|BEGIN|COMMIT|END|ROLLBACK|SAVEPOINT|RELEASE)\b/i.test(sql)) {
      throw new SqliveError('the inspector only reads: this statement would change the connection');
    }
    if (/^PRAGMA\s+[\w."]+\s*=/i.test(sql)) throw new SqliveError('the inspector only reads: this PRAGMA sets a value');
    if (!/^EXPLAIN\b/i.test(sql)) {
      const [code] = await this.driver.execute([{ sql: `EXPLAIN ${sql}`, params }]);
      const writes = code.some(
        (op) => (op.opcode === 'Transaction' && Number(op.p2) > 0) || CHANGING_OPCODES.has(String(op.opcode))
      );
      if (writes) throw new SqliveError('the inspector only reads: this statement would write');
    }
    const max = options.maxRows ?? 1000;
    // A query is cut in SQL, so a SELECT over a large table does not bring every row across.
    const query = /^(SELECT|WITH|VALUES)\b/i.test(sql);
    const started = performance.now();
    const [rows] = await this.driver.execute([
      // The line break ends a trailing `--` comment before the parenthesis.
      query ? { sql: `SELECT * FROM (${sql}\n) LIMIT ?`, params: [...params, max + 1] } : { sql, params },
    ]);
    const ms = performance.now() - started;
    const truncated = rows.length > max;
    const kept = truncated ? rows.slice(0, max) : rows;
    const columns: string[] = [];
    for (const row of kept) for (const key of Object.keys(row)) if (!columns.includes(key)) columns.push(key);
    return { columns, rows: kept, truncated, ms };
  }

  /** Stops following other connections. The driver stays open: it belongs to whoever opened it. */
  close(): void {
    this.unsubscribe?.();
    this.listeners.clear();
  }
}

/** Opens an {@link Inspector} on a driver. */
export const inspect = (driver: SqlDriver): Promise<Inspector> => Inspector.open(driver);
