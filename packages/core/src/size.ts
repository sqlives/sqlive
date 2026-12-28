import type { SqlDriver, SqlRow } from './types';

/** What `db.size()` returns. All sizes are in bytes. */
export type DatabaseSize = {
  /** The database: pages in use plus free pages. A WAL file on disk comes on top until the next checkpoint. */
  bytes: number;
  /** Free pages that deletes left behind. `compact()` gives them back to the file system. */
  freeBytes: number;
  /**
   * Bytes per collection, split into its parts. Present only when asked for
   * (`{ collections: true }`) and when SQLite was built with the `dbstat` table.
   */
  collections?: Record<string, CollectionSize>;
};

/** One collection in `db.size({ collections: true })`. All sizes are in bytes. */
export type CollectionSize = {
  /** All of the parts below. */
  bytes: number;
  /** The table that holds the documents. */
  documents: number;
  /**
   * Each index, by its SQLite name: indexes on columns (`idx_<collection>_<fields>`), the primary
   * key when it is a string (`primary key`), and the tables of array indexes (`<collection>__<path>`).
   */
  indexes: Record<string, number>;
  /**
   * The search tables: `words` for whole words, `substring` for pieces of words, `pending` the
   * table `searchSync: 'hash'` notes rows to index in (empty between writes).
   */
  search: { words?: number; substring?: number; pending?: number };
};

/**
 * The size of the database, and with `collections` (names of the collections) each collection's
 * parts, read from `dbstat`. Without `dbstat`, `collections` is left out.
 */
export async function measureSize(driver: SqlDriver, collections?: readonly string[]): Promise<DatabaseSize> {
  const [[pages], [pageSize], [free]] = await driver.execute([
    { sql: 'PRAGMA page_count' },
    { sql: 'PRAGMA page_size' },
    { sql: 'PRAGMA freelist_count' },
  ]);
  const bytesOf = (row: SqlRow | undefined) => Number(Object.values(row || {})[0]) || 0;
  const page = bytesOf(pageSize);
  const size: DatabaseSize = { bytes: bytesOf(pages) * page, freeBytes: bytesOf(free) * page };
  if (!collections) return size;
  let rows: SqlRow[];
  try {
    // One row per table or index, with the table an index belongs to.
    [rows] = await driver.execute([
      {
        sql:
          'SELECT s.name AS name, COALESCE(m.tbl_name, s.name) AS tbl, s.pgsize AS bytes ' +
          'FROM dbstat AS s LEFT JOIN sqlite_master AS m ON m.name = s.name WHERE s.aggregate = 1',
      },
    ]);
  } catch {
    // dbstat is a compile-time option of SQLite.
    return size;
  }
  // Longest name first, so a table goes to the collection it is named after.
  const names = collections.slice().sort((a, b) => b.length - a.length);
  const parts: Record<string, CollectionSize> = {};
  for (const name of collections) parts[name] = { bytes: 0, documents: 0, indexes: {}, search: {} };
  for (const row of rows) {
    const object = String(row.name);
    const table = String(row.tbl);
    const bytes = Number(row.bytes) || 0;
    const owner = names.find((name) => table === name || table.startsWith(`${name}__`));
    if (!owner) continue;
    const part = parts[owner];
    part.bytes += bytes;
    const add = (into: Record<string, number | undefined>, key: string) => (into[key] = (into[key] || 0) + bytes);
    if (table === owner) {
      if (object === owner) part.documents += bytes;
      else add(part.indexes, object.startsWith('sqlite_autoindex_') ? 'primary key' : object);
    } else if (table.startsWith(`${owner}___sqw`)) add(part.search, 'words');
    else if (table.startsWith(`${owner}___sqt`)) add(part.search, 'substring');
    // The pending rows of `searchSync: 'hash'`: empty between writes, one page at most.
    else if (table.startsWith(`${owner}___sqp`)) add(part.search, 'pending');
    // An array index's table, with whatever indexes SQLite keeps on it.
    else add(part.indexes, table);
  }
  size.collections = parts;
  return size;
}
