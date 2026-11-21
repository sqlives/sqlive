import { describe, expect, it } from 'vitest';
import { createDatabase, defineCollection, t } from '../src';
import type { Plugin } from '../src';
import { devtools, optimizer } from '../src/plugins';
import type { QueryReport } from '../src/plugins';
import { NodeSqliteDriver } from '../src/node';

const tasks = defineCollection({
  fields: {
    id: t.int(),
    project_id: t.int(),
    status: t.int(),
    updated_at: t.int(),
    title: t.string(),
    label_ids: t.array(t.int()),
  },
  primaryKey: 'id',
  indexes: [
    ['project_id', 'status', 'updated_at'],
    { path: 'label_ids', multi: true, orderBy: ['project_id', 'updated_at'] },
  ],
});

// Label 1 is rare (a handful of tasks); every status is common.
const docs = Array.from({ length: 3000 }, (_, i) => ({
  id: i + 1,
  project_id: 1 + (i % 2),
  status: i % 4,
  updated_at: (i * 37) % 3000,
  title: `Task ${i + 1}`,
  label_ids: i % 500 === 0 ? [1, 2] : [2 + (i % 7)],
}));

const open = async (plugins: Plugin[], driver = new NodeSqliteDriver()) => {
  const db = await createDatabase({ driver, collections: { tasks }, plugins });
  return db;
};

// The status condition comes first, so without statistics it drives.
const rare = {
  selector: { project_id: 1, status: { $in: [0, 2] }, label_ids: 1 },
  sort: [{ updated_at: 'desc' as const }],
  limit: 10,
};

describe('explain', () => {
  it('reports the statement, its plan and its driver', async () => {
    const db = await open([]);
    await db.collection('tasks').bulkUpsert(docs);
    const explained = await db.collection('tasks').explain(rare);
    expect(explained.sql).toContain('SELECT');
    expect(explained.plan.length).toBeGreaterThan(0);
    expect(explained.candidates.map((c) => c.path)).toEqual(['status', 'label_ids']);
    expect(explained.driver?.path).toBe('status');
    expect(explained.warnings).toEqual([]);
  });

  it('warns about full scans and sorts of every match', async () => {
    const db = await open([]);
    const explained = await db.collection('tasks').explain({ selector: { title: 'x' }, sort: [{ title: 'asc' }] });
    expect(explained.driver).toBeUndefined();
    expect(explained.warnings.some((w) => w.startsWith('SCAN tasks'))).toBe(true);
    expect(explained.warnings.some((w) => w.includes('TEMP B-TREE'))).toBe(true);
  });
});

describe('optimizer plugin', () => {
  it('drives a page from the rarer condition, with the same result', async () => {
    const driver = new NodeSqliteDriver();
    const plain = await open([], driver);
    await plain.collection('tasks').bulkUpsert(docs);
    const expected = await plain.collection('tasks').find(rare);
    expect(expected.length).toBeGreaterThan(0);

    const plugin = optimizer();
    const db = await open([plugin], driver);
    const explained = await db.collection('tasks').explain(rare);
    expect(explained.driver?.path).toBe('label_ids');
    const [status, labels] = explained.candidates.map((c) => plugin.estimate(c)!);
    expect(labels).toBeLessThan(status);
    expect(await db.collection('tasks').find(rare)).toEqual(expected);
    // Live queries are compiled with the same choice.
    const live = db.collection('tasks').live(rare);
    const result = await new Promise<unknown[]>((resolve) => {
      const stop = live.subscribe((rows) => {
        stop();
        resolve(rows);
      });
    });
    expect(result).toEqual(expected);
    await db.close();
  });

  it('analyzes on open when statistics are missing, and refreshes on demand', async () => {
    const plugin = optimizer();
    const db = await open([plugin]);
    // Empty at open: nothing to analyze yet, so no choice.
    expect((await db.collection('tasks').explain(rare)).driver?.path).toBe('status');
    await db.collection('tasks').bulkUpsert(docs);
    await plugin.refresh();
    expect((await db.collection('tasks').explain(rare)).driver?.path).toBe('label_ids');
  });

  it('leaves the choice alone when a candidate has no statistics', () => {
    const plugin = optimizer();
    expect(
      plugin.chooseDriver!(undefined as any, [
        { path: 'a', source: 'nowhere', pinned: 1, values: 1 },
        { path: 'b', source: 'nowhere', pinned: 1, values: 1 },
      ])
    ).toBeUndefined();
  });
});

describe('devtools plugin', () => {
  const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

  it('reports each slow statement once, and not the indexed ones', async () => {
    const reports: QueryReport[] = [];
    const db = await open([devtools({ onWarning: (report) => reports.push(report) })]);
    await db.collection('tasks').bulkUpsert(docs);
    const slow = { selector: { title: 'Task 3' }, sort: [{ title: 'asc' as const }], limit: 5 };
    await db.collection('tasks').find(slow);
    await db.collection('tasks').find(slow);
    await db.collection('tasks').find(rare);
    await db
      .collection('tasks')
      .find({ selector: { project_id: 1, status: 1 }, sort: [{ updated_at: 'desc' }], limit: 5 });
    await settle();
    expect(reports).toHaveLength(1);
    expect(reports[0].kind).toBe('find');
    expect(reports[0].statement.sql).toContain('"title"');
    expect(reports[0].warnings.length).toBeGreaterThan(0);
  });

  it('checks live queries and counts too', async () => {
    const reports: QueryReport[] = [];
    const db = await open([devtools({ onWarning: (report) => reports.push(report) })]);
    const stop = db
      .collection('tasks')
      .live({ selector: { title: 'x' }, sort: [{ title: 'asc' }], limit: 5 })
      .subscribe(() => undefined);
    await db.collection('tasks').count({ selector: { title: 'x' } });
    await settle();
    stop();
    expect(reports.map((r) => r.kind).sort()).toEqual(['count', 'live']);
  });
});
