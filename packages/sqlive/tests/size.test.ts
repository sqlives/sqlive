import { describe, expect, it } from 'vitest';
import { createDatabase, defineCollection, t } from '../src';
import type { CollectionSize, SqlDriver } from '../src';
import { NodeSqliteDriver } from '../src/node';
import { WasmMemoryDriver } from './wasmDriver';

const tasks = defineCollection({
  fields: { id: t.int(), project_id: t.int(), updated_at: t.int(), title: t.string(), label_ids: t.array(t.int()) },
  primaryKey: 'id',
  indexes: [['project_id', 'updated_at'], { path: 'label_ids', multi: true }],
  search: { title: { match: 'both' } },
});

const notes = defineCollection({
  fields: { id: t.int(), body: t.string() },
  primaryKey: 'id',
});

const task = (id: number) => ({
  id,
  project_id: id % 7,
  updated_at: id,
  title: `Task ${id}: fix the login page and check the release notes`,
  label_ids: [id % 5, (id % 5) + 10],
});

const drivers: [string, () => SqlDriver | Promise<SqlDriver>][] = [
  ['node:sqlite', () => new NodeSqliteDriver()],
  ['sqlite-wasm', () => WasmMemoryDriver.open()],
];

describe.each(drivers)('db.size() on %s', (_, makeDriver) => {
  const open = async () => {
    const db = await createDatabase({ driver: await makeDriver(), collections: { tasks, notes } });
    return { db, tasks: db.collection('tasks'), notes: db.collection('notes') };
  };

  it('counts pages in use and free pages', async () => {
    const { db, tasks: col } = await open();
    const empty = await db.size();
    expect(empty.bytes).toBeGreaterThan(0);
    expect(empty).not.toHaveProperty('collections');

    // Not awaited: size() waits for the writes queued before it.
    void col.bulkUpsert(Array.from({ length: 2000 }, (_, i) => task(i + 1)));
    const full = await db.size();
    expect(full.bytes).toBeGreaterThan(empty.bytes + 500_000);
    const [[pages], [pageSize]] = await db.driver.execute([{ sql: 'PRAGMA page_count' }, { sql: 'PRAGMA page_size' }]);
    expect(full.bytes).toBe(Number(pages.page_count) * Number(pageSize.page_size));

    await col.removeWhere({ selector: { id: { $gt: 100 } } });
    const removed = await db.size();
    expect(removed.bytes).toBe(full.bytes);
    expect(removed.freeBytes).toBeGreaterThan(full.bytes / 4);

    await db.compact();
    const compacted = await db.size();
    expect(compacted.freeBytes).toBe(0);
    expect(compacted.bytes).toBe(removed.bytes - removed.freeBytes);
  });

  it('splits bytes per collection, with its indexes, index tables and search tables', async () => {
    const { db, tasks: col, notes: noteCol } = await open();
    await col.bulkUpsert(Array.from({ length: 2000 }, (_, i) => task(i + 1)));
    await noteCol.upsert({ id: 1, body: 'short' });
    const size = await db.size({ collections: true });
    const { collections } = size;
    expect(collections).toBeDefined();
    expect(Object.keys(collections!).sort()).toEqual(['notes', 'tasks']);
    const { tasks: taskSize, notes: noteSize } = collections!;
    expect(noteSize.documents).toBeGreaterThan(0);
    expect(noteSize.indexes).toEqual({});
    expect(noteSize.search).toEqual({});
    expect(taskSize.bytes).toBeGreaterThan(noteSize.bytes * 20);

    // Each part on its own: the column index, the label index table, both search tables.
    expect(Object.keys(taskSize.indexes).sort()).toEqual(['idx_tasks_project_id_updated_at_id', 'tasks__label_ids']);
    expect(taskSize.documents).toBeGreaterThan(0);
    for (const bytes of Object.values(taskSize.indexes)) expect(bytes).toBeGreaterThan(0);
    expect(taskSize.search.words).toBeGreaterThan(0);
    expect(taskSize.search.substring).toBeGreaterThan(taskSize.search.words!);
    const parts = (c: CollectionSize) =>
      c.documents +
      Object.values(c.indexes).reduce((a, b) => a + b, 0) +
      (c.search.words || 0) +
      (c.search.substring || 0) +
      (c.search.pending || 0);
    expect(parts(taskSize)).toBe(taskSize.bytes);
    expect(parts(noteSize)).toBe(noteSize.bytes);

    // Every table and index the tasks collection owns is counted under it.
    const [owned] = await db.driver.execute([
      {
        sql: "SELECT SUM(s.pgsize) AS bytes FROM dbstat AS s JOIN sqlite_master AS m ON m.name = s.name WHERE s.aggregate = 1 AND (m.tbl_name = 'tasks' OR m.tbl_name LIKE 'tasks\\_\\_%' ESCAPE '\\')",
      },
    ]);
    expect(taskSize.bytes).toBe(Number(owned[0].bytes));

    // What is left over is SQLite's own: the schema, sqlive's meta table, pointer-map pages.
    const counted = taskSize.bytes + noteSize.bytes;
    expect(counted).toBeLessThanOrEqual(size.bytes - size.freeBytes);
    expect(counted).toBeGreaterThan((size.bytes - size.freeBytes) * 0.8);
  });

  it('counts a string primary key as an index', async () => {
    const db = await createDatabase({
      driver: await makeDriver(),
      collections: { tags: defineCollection({ fields: { id: t.string(), name: t.string() }, primaryKey: 'id' }) },
    });
    await db
      .collection('tags')
      .bulkUpsert(Array.from({ length: 500 }, (_, i) => ({ id: `tag-${i}`, name: `Tag ${i}` })));
    const { collections } = await db.size({ collections: true });
    expect(Object.keys(collections!.tags.indexes)).toEqual(['primary key']);
  });
});
