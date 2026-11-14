import type { Observer, Query, SubscribeErrorHandler, SubscribeOptions, Subscription, UpdateQuery } from './base';
import { LiveQuery } from './liveQuery';
import type { LiveQueryHost, LiveQueryOptions } from './liveQuery';
import { compileQuery, compileSelector, selectStatement } from './query';
import type { CompiledQuery } from './query';
import { DATA_COLUMN, jsonPathLiteral, quoteIdent, toSqlValue } from './schema';
import type { TableDef } from './schema';
import { SqlDBQueryError } from './types';
import type { ChangeMap, SqlRow, SqlStatement, SqlValue } from './types';

/** Keeps `IN (...)` lists well under SQLite's variable limit. */
const IDS_PER_STATEMENT = 500;

export type WriteOp = {
  collection: string;
  statements: SqlStatement[];
  /** Turns the rows its statements returned into the changes it made and the value it resolves to. */
  finish: (results: SqlRow[][]) => { changes?: ChangeMap; value: any };
};

export type CollectionHost = LiveQueryHost & {
  write<T>(op: WriteOp): Promise<T>;
};

export type SqlSubscribeOptions = SubscribeOptions & Pick<LiveQueryOptions, 'verify'>;

const chunk = <T>(items: T[], size: number): T[][] => {
  const chunks: T[][] = [];
  for (let i = 0; i < items.length; i += size) chunks.push(items.slice(i, i + size));
  return chunks;
};

const placeholders = (count: number) => new Array(count).fill('?').join(', ');

/**
 * One collection over a SQLite table.
 *
 * Writes never read first. An upsert is one `INSERT ... ON CONFLICT DO UPDATE`; a patch is one
 * `UPDATE ... SET _data = json_set(...)` that returns the new document through `RETURNING`. Live
 * queries learn what changed from those results, not from a read-back.
 */
export class SqlCollection<DocType> {
  private readonly liveQueries = new Set<LiveQuery>();
  private readonly table: string;
  private readonly pk: string;

  constructor(
    private readonly host: CollectionHost,
    readonly def: TableDef
  ) {
    this.table = quoteIdent(def.name);
    this.pk = quoteIdent(def.primaryPath);
  }

  /** Called by the database after a transaction that touched this collection commits. */
  notify(changes: ChangeMap) {
    this.liveQueries.forEach((query) => query.onChanges(changes));
  }

  private get watched(): boolean {
    return this.liveQueries.size > 0;
  }

  private parseRows(rows: SqlRow[]): DocType[] {
    return rows.map((row) => JSON.parse(row.d));
  }

  private compile(query: Query): CompiledQuery {
    return compileQuery(this.def, query || {});
  }

  // ------------------------------------------------------------------ reads

  async findDoc(pk: string): Promise<DocType | null> {
    const rows = await this.host.read({
      sql: `SELECT ${quoteIdent(DATA_COLUMN)} AS d FROM ${this.table} WHERE ${this.pk} = ?`,
      params: [String(pk)],
    });
    return rows.length ? JSON.parse(rows[0].d) : null;
  }

  async findDocs(query: Query): Promise<DocType[]> {
    return this.parseRows(await this.host.read(selectStatement(this.def, this.compile(query))));
  }

  /** Order follows the ids' storage order, not `ids`. */
  async findDocsByIds(ids: string[]): Promise<DocType[]> {
    const docs: DocType[] = [];
    for (const part of chunk(ids.map(String), IDS_PER_STATEMENT)) {
      const rows = await this.host.read({
        sql: `SELECT ${quoteIdent(DATA_COLUMN)} AS d FROM ${this.table} WHERE ${this.pk} IN (${placeholders(part.length)})`,
        params: part,
      });
      for (const doc of this.parseRows(rows)) docs.push(doc);
    }
    return docs;
  }

  async countDocs(query: Query): Promise<number> {
    const { where, params } = compileSelector(this.def, query?.selector);
    const rows = await this.host.read({ sql: `SELECT COUNT(*) AS c FROM ${this.table} WHERE ${where}`, params });
    return Number(rows[0]?.c || 0);
  }

  subscribe(
    query: Query,
    observer: Observer<DocType>,
    onError?: SubscribeErrorHandler,
    options?: SqlSubscribeOptions
  ): Subscription {
    const compiled = this.compile(query);
    const liveQuery = new LiveQuery(
      this.host,
      compiled,
      selectStatement(this.def, compiled),
      this.def.primaryPath,
      observer as (docs: any[]) => void,
      onError,
      { throttleMs: options?.throttleMs, verify: options?.verify }
    );
    this.liveQueries.add(liveQuery);
    liveQuery.start();
    return {
      unsubscribe: () => {
        liveQuery.stop();
        this.liveQueries.delete(liveQuery);
      },
    };
  }

  // ------------------------------------------------------------------ writes

  async addDoc(doc: Partial<DocType>): Promise<void> {
    await this.addDocs([doc as DocType]);
  }

  /** Upsert: a document that exists is replaced whole. */
  async addDocs(docs: DocType[]): Promise<void> {
    if (!docs.length) return;
    const batchParams: SqlValue[][] = [];
    const written: { key: string; raw: string }[] = [];
    for (const input of docs) {
      const doc = this.def.normalizeDoc(input);
      const raw = JSON.stringify(doc);
      batchParams.push(this.def.upsertParams(doc, raw));
      written.push({ key: String(doc[this.def.primaryPath]), raw });
    }
    await this.host.write({
      collection: this.def.name,
      statements: [{ sql: this.def.upsertSql(), batchParams }],
      finish: () => {
        if (!this.watched) return { value: undefined };
        const changes: ChangeMap = new Map();
        // Parsed from what was stored, never the caller's object: observers must not see later edits.
        written.forEach(({ key, raw }) => changes.set(key, { raw, doc: JSON.parse(raw) }));
        return { changes, value: undefined };
      },
    });
  }

  /** Shallow merge of `patch` into the stored document. */
  async updateDoc(pk: string, patch: Partial<DocType>): Promise<boolean> {
    const pairs: SqlValue[] = [];
    const columnSets: string[] = [];
    const columnParams: SqlValue[] = [];
    Object.keys(patch || {}).forEach((key) => {
      const value = (patch as any)[key];
      if (value === undefined || key === this.def.primaryPath) return;
      pairs.push(`$."${key.replace(/"/g, '\\"')}"`, JSON.stringify(value));
      if (this.def.isColumn(key)) {
        columnSets.push(`${quoteIdent(key)} = ?`);
        columnParams.push(toSqlValue(value));
      }
    });
    if (!pairs.length) return (await this.findDoc(pk)) !== null;
    const data = quoteIdent(DATA_COLUMN);
    const jsonSet = `json_set(${data}${', ?, json(?)'.repeat(pairs.length / 2)})`;
    const sets = [`${data} = ${jsonSet}`, ...columnSets];
    return this.host.write<boolean>({
      collection: this.def.name,
      statements: [
        {
          sql: `UPDATE ${this.table} SET ${sets.join(', ')} WHERE ${this.pk} = ? RETURNING ${this.pk} AS k, ${data} AS d`,
          params: [...pairs, ...columnParams, String(pk)],
        },
      ],
      finish: ([rows]) => ({ changes: this.changesFromRows(rows), value: rows.length > 0 }),
    });
  }

  /** Mongo-style update of every match. Supports `$set`, `$unset` and `$inc`. */
  async updateDocs(query: Query, updateQuery: UpdateQuery<DocType>): Promise<DocType[]> {
    const update: any = updateQuery || {};
    const data = quoteIdent(DATA_COLUMN);
    const setPairs: string[] = [];
    const setParams: SqlValue[] = [];
    const removePaths: string[] = [];
    const columnSets: string[] = [];
    const columnParams: SqlValue[] = [];
    Object.keys(update).forEach((op) => {
      const fields = update[op] || {};
      if (op !== '$set' && op !== '$unset' && op !== '$inc') {
        throw new SqlDBQueryError(`update operator ${op} is not supported`);
      }
      Object.keys(fields).forEach((field) => {
        if (field === this.def.primaryPath) throw new SqlDBQueryError('cannot update the primary key');
        const path = jsonPathLiteral(field.split('.'));
        const isColumn = !field.includes('.') && this.def.isColumn(field);
        const value = fields[field];
        if (op === '$set') {
          setPairs.push(`${path}, json(?)`);
          setParams.push(JSON.stringify(value === undefined ? null : value));
          if (isColumn) {
            columnSets.push(`${quoteIdent(field)} = ?`);
            columnParams.push(toSqlValue(value));
          }
        } else if (op === '$inc') {
          setPairs.push(`${path}, COALESCE(json_extract(${data}, ${path}), 0) + ?`);
          setParams.push(Number(value));
          if (isColumn) {
            columnSets.push(`${quoteIdent(field)} = COALESCE(${quoteIdent(field)}, 0) + ?`);
            columnParams.push(Number(value));
          }
        } else {
          removePaths.push(path);
          if (isColumn) columnSets.push(`${quoteIdent(field)} = NULL`);
        }
      });
    });
    let dataExpr = data;
    if (setPairs.length) dataExpr = `json_set(${dataExpr}, ${setPairs.join(', ')})`;
    if (removePaths.length) dataExpr = `json_remove(${dataExpr}, ${removePaths.join(', ')})`;
    if (dataExpr === data) return [];
    const { sql: where, params: whereParams } = this.matchClause(query);
    return this.host.write<DocType[]>({
      collection: this.def.name,
      statements: [
        {
          sql:
            `UPDATE ${this.table} SET ${[`${data} = ${dataExpr}`, ...columnSets].join(', ')} ` +
            `WHERE ${where} RETURNING ${this.pk} AS k, ${data} AS d`,
          params: [...setParams, ...columnParams, ...whereParams],
        },
      ],
      finish: ([rows]) => ({ changes: this.changesFromRows(rows), value: this.parseRows(rows) }),
    });
  }

  async removeDoc(pk: string): Promise<void> {
    await this.removeDocsByIds([pk]);
  }

  async removeDocsByIds(ids: string[]): Promise<void> {
    if (!ids.length) return;
    const statements = chunk(ids.map(String), IDS_PER_STATEMENT).map((part) => ({
      sql: `DELETE FROM ${this.table} WHERE ${this.pk} IN (${placeholders(part.length)}) RETURNING ${this.pk} AS k`,
      params: part,
    }));
    await this.host.write({
      collection: this.def.name,
      statements,
      finish: (results) => ({ changes: this.removalsFromRows(results), value: undefined }),
    });
  }

  /** Removes every match. `limit`/`skip` narrow it like a find would; without them, all of them go. */
  async removeDocs(query: Query): Promise<void> {
    const { sql: where, params } = this.matchClause(query);
    await this.host.write({
      collection: this.def.name,
      statements: [{ sql: `DELETE FROM ${this.table} WHERE ${where} RETURNING ${this.pk} AS k`, params }],
      finish: (results) => ({ changes: this.removalsFromRows(results), value: undefined }),
    });
  }

  // ------------------------------------------------------------------ helpers

  /**
   * WHERE clause for a write that targets a query's matches. SQLite has no LIMIT on UPDATE/DELETE
   * in its default build, so a limited query goes through a sub-select on the primary key.
   */
  private matchClause(query: Query): { sql: string; params: SqlValue[] } {
    const compiled = this.compile(query);
    if (compiled.limit === undefined && !compiled.skip) return { sql: compiled.where, params: compiled.params };
    const inner = selectStatement(this.def, compiled);
    return { sql: `${this.pk} IN (SELECT k FROM (${inner.sql}))`, params: inner.params || [] };
  }

  private changesFromRows(rows: SqlRow[]): ChangeMap | undefined {
    if (!this.watched || !rows.length) return undefined;
    const changes: ChangeMap = new Map();
    rows.forEach((row) => changes.set(String(row.k), { raw: row.d, doc: JSON.parse(row.d) }));
    return changes;
  }

  private removalsFromRows(results: SqlRow[][]): ChangeMap | undefined {
    if (!this.watched) return undefined;
    const changes: ChangeMap = new Map();
    results.forEach((rows) => rows.forEach((row) => changes.set(String(row.k), null)));
    return changes.size ? changes : undefined;
  }
}
