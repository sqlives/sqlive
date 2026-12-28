import { describe, expect, it, vi } from 'vitest';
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

    // What is left over is SQLite's own: the schema, SQLive's meta table, pointer-map pages.
    const counted = taskSize.bytes + noteSize.bytes;
    expect(counted).toBeLessThanOrEqual(size.bytes - size.freeBytes);
    expect(counted).toBeGreaterThan((size.bytes - size.freeBytes) * 0.8);
  });

  describe('compact options', () => {
    const filled = async () => {
      const { db, tasks: col } = await open();
      await col.bulkUpsert(Array.from({ length: 2000 }, (_, i) => task(i + 1)));
      await col.removeWhere({ selector: { id: { $gt: 100 } } });
      const [[pageSize]] = await db.driver.execute([{ sql: 'PRAGMA page_size' }]);
      return { db, col, removed: await db.size(), pageSize: Number(pageSize.page_size) };
    };

    it('frees everything in one transaction by default', async () => {
      const { db, removed } = await filled();
      expect(removed.freeBytes).toBeGreaterThan(0);
      await db.compact();
      expect((await db.size()).freeBytes).toBe(0);
      expect(db.stats.compactSteps).toBe(1);
    });

    it('frees stepBytes per transaction, and lets other reads in between', async () => {
      const { db, col, removed } = await filled();
      const done = db.compact({ stepBytes: 16 * 1024 });
      // A read started meanwhile is answered before compaction ends.
      let readFirst = false;
      const read = col.count().then(() => (readFirst = db.stats.compactSteps < 10));
      await Promise.all([done, read]);
      expect(readFirst).toBe(true);
      expect((await db.size()).freeBytes).toBe(0);
      expect(db.stats.compactSteps).toBeGreaterThan(removed.freeBytes / (16 * 1024) - 1);
    });

    it('leaves keepFreeBytes of free pages', async () => {
      const { db, removed, pageSize } = await filled();
      const keep = Math.floor(removed.freeBytes / 3);
      await db.compact({ keepFreeBytes: keep, stepBytes: 32 * 1024 });
      const after = await db.size();
      // Down to the page: what is kept is the whole pages under keepFreeBytes.
      expect(after.freeBytes).toBe(Math.floor(keep / pageSize) * pageSize);
      expect(after.bytes).toBe(removed.bytes - (removed.freeBytes - after.freeBytes));
    });

    it('does nothing when no more than keepFreeBytes are free', async () => {
      const { db, removed } = await filled();
      await db.compact({ keepFreeBytes: removed.freeBytes });
      expect((await db.size()).freeBytes).toBe(removed.freeBytes);
      expect(db.stats.compactSteps).toBe(0);
    });
  });

  describe('autoCompact', () => {
    const waitFor = async (check: () => Promise<boolean>) => {
      for (let i = 0; i < 200; i++) {
        if (await check()) return;
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      throw new Error('timed out');
    };

    it('frees the pages deletes left, a step at a time, after a write', async () => {
      const db = await createDatabase({
        driver: await makeDriver(),
        collections: { tasks, notes },
        autoCompact: { minFreeBytes: 64 * 1024, stepBytes: 16 * 1024, delayMs: 0 },
      });
      const col = db.collection('tasks');
      await col.bulkUpsert(Array.from({ length: 2000 }, (_, i) => task(i + 1)));
      const full = await db.size();
      await col.removeWhere({ selector: { id: { $gt: 100 } } });
      await waitFor(async () => (await db.size()).freeBytes === 0);
      const compacted = await db.size();
      expect(compacted.bytes).toBeLessThan(full.bytes / 2);
      // Many small steps, not one large one.
      expect(db.stats.compactSteps).toBeGreaterThan(5);
      await db.close();
    });

    it('stops at keepFreeBytes', async () => {
      const keepFreeBytes = 128 * 1024;
      const db = await createDatabase({
        driver: await makeDriver(),
        collections: { tasks, notes },
        autoCompact: { minFreeBytes: 256 * 1024, keepFreeBytes, stepBytes: 16 * 1024, delayMs: 0 },
      });
      const col = db.collection('tasks');
      await col.bulkUpsert(Array.from({ length: 2000 }, (_, i) => task(i + 1)));
      await col.removeWhere({ selector: { id: { $gt: 100 } } });
      await waitFor(async () => (await db.size()).freeBytes <= keepFreeBytes);
      const [[pageSize]] = await db.driver.execute([{ sql: 'PRAGMA page_size' }]);
      const page = Number(pageSize.page_size);
      expect((await db.size()).freeBytes).toBe(Math.floor(keepFreeBytes / page) * page);
      await db.close();
    });

    it('rejects keepFreeBytes that is not below minFreeBytes', async () => {
      const driver = await makeDriver();
      await expect(
        createDatabase({ driver, collections: { tasks }, autoCompact: { minFreeBytes: 1024, keepFreeBytes: 1024 } })
      ).rejects.toThrow(/keepFreeBytes/);
    });

    it('leaves fewer free pages than minFreeBytes alone', async () => {
      const db = await createDatabase({
        driver: await makeDriver(),
        collections: { tasks, notes },
        autoCompact: { minFreeBytes: 1024 * 1024 * 1024, delayMs: 0 },
      });
      const col = db.collection('tasks');
      await col.bulkUpsert(Array.from({ length: 2000 }, (_, i) => task(i + 1)));
      await col.removeWhere({ selector: { id: { $gt: 100 } } });
      await col.upsert(task(1));
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(db.stats.compactSteps).toBe(0);
      expect((await db.size()).freeBytes).toBeGreaterThan(0);
      await db.close();
    });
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

describe('autoCompact on a database SQLive did not create', () => {
  it('warns and stays off', async () => {
    const driver = new NodeSqliteDriver();
    // A table already there: SQLive cannot switch the file to incremental auto-vacuum.
    await driver.execute([{ sql: 'CREATE TABLE other (x)' }]);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const db = await createDatabase({ driver, collections: { tasks }, autoCompact: { delayMs: 0 } });
      expect(warn.mock.calls.some(([message]) => String(message).includes('autoCompact'))).toBe(true);
      await db.collection('tasks').bulkUpsert(Array.from({ length: 500 }, (_, i) => task(i + 1)));
      await db.collection('tasks').removeWhere({});
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(db.stats.compactSteps).toBe(0);
      await db.close();
    } finally {
      warn.mockRestore();
    }
  });
});
