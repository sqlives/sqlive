import type { Plugin, SchemaMismatch } from '../plugin';
import { DATA_COLUMN, jsonPathLiteral, quoteIdent } from '../table';
import type { StoredLayout, TableDef } from '../table';
import { SqliveError } from '../types';
import type { SqlDriver, SqlStatement } from '../types';

export type CollectionMigration = {
  /**
   * What to do when the stored table does not match the schema:
   *
   * - `migrate` (the default): keep the data. Added and removed indexes and columns are applied
   *   with SQL alone; anything else rewrites the collection, running `steps` on the way.
   * - `rebuild`: drop the data and start empty. For a cache that can be fetched again.
   * - `error`: refuse to open.
   */
  onMismatch?: 'migrate' | 'rebuild' | 'error';
  /**
   * `steps[n]` turns a document of version `n - 1` into version `n`. A version without a step
   * keeps its documents as they are. Return `null` to drop a document.
   */
  steps?: Record<number, (doc: any) => any>;
};

export type MigrationOptions = {
  /** Per collection. Collections not listed are migrated with no steps. */
  collections?: Record<string, CollectionMigration>;
  /** Documents read per round trip while rewriting a collection. */
  batchSize?: number;
  /** Called as a rewrite progresses, for a progress bar. */
  onProgress?: (progress: { collection: string; done: number; total: number }) => void;
};

const sideTableOf = (collection: string, path: string) => `${collection}__${path.replace(/\./g, '_')}`;
const indexNameOf = (collection: string, fields: string[]) => `idx_${collection}_${fields.join('_')}`;
const sameJson = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/** Drops an array index: its triggers, its table. The column of values is dropped with the other columns. */
const dropMulti = (collection: string, path: string): SqlStatement[] => {
  const side = sideTableOf(collection, path);
  return [
    ...['ai', 'ad', 'au', 'am'].map((suffix) => ({ sql: `DROP TRIGGER IF EXISTS ${quoteIdent(`${side}_${suffix}`)}` })),
    { sql: `DROP TABLE IF EXISTS ${quoteIdent(side)}` },
  ];
};

/**
 * The statements that turn the stored table into the one the schema describes without reading a
 * document, or `undefined` when SQL alone cannot do it.
 */
const inPlace = (table: TableDef, stored: StoredLayout, sameDocuments: boolean): SqlStatement[] | undefined => {
  const next = table.layout();
  if (stored.layout !== next.layout || !sameDocuments) return undefined;
  if (stored.pk !== next.pk || stored.integerKey !== next.integerKey) return undefined;
  const name = quoteIdent(table.name);
  const data = quoteIdent(DATA_COLUMN);
  const before = new Map(stored.columns.map((column) => [column.name, column]));
  const after = new Map(next.columns.map((column) => [column.name, column]));
  // A column whose type changed, or whose value a function computes, needs its documents.
  for (const column of table.columns) {
    const old = before.get(column.name);
    if (old ? old.type !== column.type : column.computed) return undefined;
  }
  const statements: SqlStatement[] = [];
  // Out first: every index and trigger that may name a column about to go.
  const keptMultis = new Set<string>();
  stored.multis.forEach((multi) => {
    if (next.multis.some((m) => sameJson(m, multi))) keptMultis.add(multi.path);
    else statements.push(...dropMulti(table.name, multi.path));
  });
  stored.indexes.forEach((index) => {
    if (!next.indexes.some((i) => sameJson(i, index))) {
      statements.push({ sql: `DROP INDEX IF EXISTS ${quoteIdent(indexNameOf(table.name, index))}` });
    }
  });
  stored.columns.forEach((column) => {
    if (!after.has(column.name)) statements.push({ sql: `ALTER TABLE ${name} DROP COLUMN ${quoteIdent(column.name)}` });
  });
  // In: new columns, filled from the documents by SQLite itself.
  table.columns.forEach((column) => {
    if (before.has(column.name)) return;
    const quoted = quoteIdent(column.name);
    statements.push({ sql: `ALTER TABLE ${name} ADD COLUMN ${quoted} ${column.type}`.trim() });
    const multi = column.multi;
    if (multi) {
      const element = multi.elementPath.length ? `json_extract(value, ${jsonPathLiteral(multi.elementPath)})` : 'value';
      statements.push({
        sql:
          `UPDATE ${name} SET ${quoted} = NULLIF((SELECT json_group_array(DISTINCT ${element}) ` +
          `FROM json_each(${data}, ${jsonPathLiteral(multi.arrayPath)}) WHERE ${element} IS NOT NULL), '[]')`,
      });
    } else {
      const path = column.path || [column.name];
      statements.push({ sql: `UPDATE ${name} SET ${quoted} = json_extract(${data}, ${jsonPathLiteral(path)})` });
    }
  });
  // Indexes, array index tables and triggers that are missing.
  statements.push(...table.createStatements());
  table.multis.forEach((multi) => {
    if (!keptMultis.has(multi.path)) statements.push(table.fillMultiStatement(multi));
  });
  return statements;
};

/**
 * Keeps a collection's data when its schema changes.
 *
 *   createDatabase({
 *     driver,
 *     collections: { tasks },
 *     plugins: [migration({ collections: { tasks: { steps: { 2: (doc) => ({ ...doc, starred: false }) } } } })],
 *   });
 *
 * Without this plugin a collection whose stored table no longer matches its schema is rebuilt
 * empty. With it:
 *
 * - Adding or removing an index, an array index, or the column of a field or path is done in
 *   place, by SQL: no document leaves SQLite, so it is quick even on a large collection.
 * - Anything else (a new `version` with steps, a computed field, another primary key) rewrites the
 *   collection: every document is read, passed through the `steps` between the stored version and
 *   the schema's, and written to a fresh table. A new `version` with no step is only recorded,
 *   unless the collection has computed fields (bumping the version is how a changed function is
 *   announced), which are then recomputed.
 *
 * Either way the change is one transaction: after a failure the collection is exactly as it was.
 * A rewrite holds the whole collection in memory while it runs.
 */
export const migration = (options: MigrationOptions = {}): Plugin => {
  const batchSize = options.batchSize || 5000;

  const rewrite = async (mismatch: SchemaMismatch, steps: ((doc: any) => any)[], driver: SqlDriver) => {
    const { table } = mismatch;
    const name = quoteIdent(table.name);
    const data = quoteIdent(DATA_COLUMN);
    const [[count]] = await driver.execute([{ sql: `SELECT COUNT(*) AS c FROM ${name}` }]);
    const total = Number(count.c);
    const rows: any[][] = [];
    // rowid order, so each batch continues where the last one stopped whatever the old key was.
    let last = Number.MIN_SAFE_INTEGER;
    for (;;) {
      const [batch] = await driver.execute([
        {
          sql: `SELECT rowid AS r, ${data} AS d FROM ${name} WHERE rowid > ? ORDER BY rowid LIMIT ?`,
          params: [last, batchSize],
        },
      ]);
      for (const row of batch) {
        let doc = JSON.parse(row.d);
        for (const step of steps) {
          doc = step(doc);
          if (doc === null || doc === undefined) break;
        }
        if (doc === null || doc === undefined) continue;
        doc = table.normalizeDoc(doc);
        rows.push(table.upsertParams(doc, JSON.stringify(doc)));
      }
      if (batch.length) last = Number(batch[batch.length - 1].r);
      options.onProgress?.({ collection: table.name, done: Math.min(total, rows.length), total });
      if (batch.length < batchSize) break;
    }
    const statements: SqlStatement[] = [...mismatch.dropStatements, ...table.createStatements()];
    if (rows.length) statements.push({ sql: table.upsertSql(), batchParams: rows });
    statements.push(mismatch.metaStatement);
    await driver.execute(statements, { transaction: true });
  };

  return {
    name: 'migration',
    async onSchemaMismatch(mismatch, driver) {
      const { table, stored } = mismatch;
      const config = options.collections?.[table.name] || {};
      const mode = config.onMismatch || 'migrate';
      if (mode === 'rebuild') return false;
      if (mode === 'error') {
        throw new SqliveError(`collection ${table.name}: the stored table does not match the schema`);
      }
      if (stored.version > table.schema.version) {
        throw new SqliveError(
          `collection ${table.name}: stored version ${stored.version} is newer than the schema's ${table.schema.version}`
        );
      }
      const steps: ((doc: any) => any)[] = [];
      for (let version = stored.version + 1; version <= table.schema.version; version++) {
        const step = config.steps?.[version];
        if (step) steps.push(step);
      }
      // A new version with no step leaves documents as they are, unless a computed field's
      // function changed with it (the reason to bump a version with no step): those need recomputing.
      const sameDocuments =
        stored.version === table.schema.version ||
        (!steps.length && !table.hasComputed && !table.multis.some((multi) => multi.compute));
      const statements = inPlace(table, stored, sameDocuments);
      if (statements) {
        await driver.execute([...statements, mismatch.metaStatement], { transaction: true });
      } else {
        await rewrite(mismatch, steps, driver);
      }
      return true;
    },
  };
};
