import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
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
    await plugin.refreshStale();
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

  it('analyzes every table on demand', async () => {
    const plugin = optimizer();
    const db = await open([plugin]);
    await db.collection('tasks').bulkUpsert(docs);
    expect((await db.collection('tasks').explain(rare)).driver?.path).toBe('status');
    await plugin.refresh();
    expect((await db.collection('tasks').explain(rare)).driver?.path).toBe('label_ids');
    await db.close();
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

describe('optimizer plugin: when it analyzes', () => {
  const labels = defineCollection({
    fields: { id: t.int(), name: t.string() },
    primaryKey: 'id',
    indexes: [['name']],
  });
  const labelDocs = (count: number) => Array.from({ length: count }, (_, i) => ({ id: i + 1, name: `Label ${i % 9}` }));

  /** Opens with `plugin` and lists every ANALYZE it runs on the collections, without SQLive's own small tables. */
  const openLogged = async (plugin: Plugin, driver = new NodeSqliteDriver()) => {
    const analyzed: string[] = [];
    const log: Plugin = {
      name: 'log',
      onStatement: ({ statements }) =>
        statements.forEach(({ sql }) => {
          if (sql.startsWith('ANALYZE') && !sql.includes('"_sqlive_')) analyzed.push(sql);
        }),
    };
    const db = await createDatabase({ driver, collections: { tasks, labels }, plugins: [plugin, log] });
    return { db, analyzed };
  };
  const tick = (ms: number) => vi.advanceTimersByTimeAsync(ms);
  const driverOf = async (db: Awaited<ReturnType<typeof openLogged>>['db']) =>
    (await db.collection('tasks').explain(rare)).driver?.path;

  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('never while opening, also with tables that are empty or have no statistics', async () => {
    const driver = new NodeSqliteDriver();
    const plain = await createDatabase({ driver, collections: { tasks, labels } });
    await plain.collection('tasks').bulkUpsert(docs);
    const { db, analyzed } = await openLogged(optimizer(), driver);
    expect(analyzed).toEqual([]);
    expect(await driverOf(db)).toBe('status');
    await db.close();
  });

  it('uses the statistics an earlier run stored as soon as it is open', async () => {
    const driver = new NodeSqliteDriver();
    const first = optimizer();
    const before = await openLogged(first, driver);
    await before.db.collection('tasks').bulkUpsert(docs);
    await first.refresh();
    const { db, analyzed } = await openLogged(optimizer(), driver);
    expect(await driverOf(db)).toBe('label_ids');
    expect(analyzed).toEqual([]);
    await db.close();
  });

  it('30 seconds after opening, then every 5 minutes, and only the tables that need it', async () => {
    const { db, analyzed } = await openLogged(optimizer());
    await tick(31_000);
    expect(analyzed).toEqual([]); // both tables are empty

    // The first sync fills one table after the first look.
    await db.collection('tasks').bulkUpsert(docs);
    await tick(290_000);
    expect(analyzed).toEqual([]);
    await tick(11_000);
    expect(analyzed.length).toBeGreaterThan(0);
    expect(analyzed.every((sql) => sql.includes('tasks'))).toBe(true);
    expect(await driverOf(db)).toBe('label_ids');

    // Settled: later looks find nothing to do.
    analyzed.length = 0;
    await tick(900_000);
    expect(analyzed).toEqual([]);

    await db.collection('labels').bulkUpsert(labelDocs(20));
    await tick(300_000);
    expect(analyzed).toEqual(['ANALYZE "main"."labels"']);

    // A table that grew far past its statistics is analyzed again, though nothing queried it.
    analyzed.length = 0;
    await db.collection('labels').bulkUpsert(labelDocs(5000));
    await tick(300_000);
    expect(analyzed).toEqual(['ANALYZE "main"."labels"']);
    analyzed.length = 0;
    await tick(300_000);
    expect(analyzed).toEqual([]);
    await db.close();
  });

  it('at the times the app asks for', async () => {
    const { db, analyzed } = await openLogged(optimizer({ autoAnalyze: { delayMs: 1000, intervalMs: 0 } }));
    await db.collection('labels').bulkUpsert(labelDocs(20));
    await tick(1100);
    expect(analyzed).toEqual(['ANALYZE "main"."labels"']);
    await db.collection('tasks').bulkUpsert(docs);
    await tick(3_600_000);
    expect(analyzed).toHaveLength(1); // intervalMs 0: only once
    await db.close();
  });

  it('only when the app says so with autoAnalyze: false', async () => {
    const plugin = optimizer({ autoAnalyze: false });
    const { db, analyzed } = await openLogged(plugin);
    await db.collection('labels').bulkUpsert(labelDocs(20));
    await tick(3_600_000);
    expect(analyzed).toEqual([]);
    // Two calls at once share one look.
    const both = Promise.all([plugin.refreshStale(), plugin.refreshStale()]);
    await tick(10);
    await both;
    expect(analyzed).toEqual(['ANALYZE "main"."labels"']);
    await db.close();
  });

  it('not after the database closed or was destroyed', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    for (const end of ['close', 'destroy'] as const) {
      const { db, analyzed } = await openLogged(optimizer({ optimizeOnClose: false }));
      await db.collection('labels').bulkUpsert(labelDocs(20));
      await db[end]();
      expect(vi.getTimerCount()).toBe(0);
      await tick(3_600_000);
      expect(analyzed).toEqual([]);
    }
    expect(warn).not.toHaveBeenCalled();
  });

  it('again at the next look after a failure', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const driver = new NodeSqliteDriver();
    const { db, analyzed } = await openLogged(optimizer(), driver);
    await db.collection('labels').bulkUpsert(labelDocs(20));
    const execute = vi.spyOn(driver, 'execute').mockRejectedValueOnce(new Error('disk I/O error'));
    await tick(31_000);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(analyzed).toEqual([]);
    execute.mockRestore();
    await tick(300_000);
    expect(analyzed).toEqual(['ANALYZE "main"."labels"']);
    await db.close();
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
