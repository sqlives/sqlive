import { describe, expect, it } from 'vitest';
import { createDatabase, defineCollection, t } from '../src';
import type { Query, SharedChanges, SqlDriver, SqlStatement, TableChange } from '../src';
import { NodeSqliteDriver } from '../src/node';
import { inspect } from '../src/plugins';
import { WasmMemoryDriver } from './wasmDriver';

/** Every kind of column the layout records: paths, arrays of objects, computed, search, `.column()`. */
const tasks = defineCollection({
  fields: {
    id: t.int(),
    project_id: t.int(),
    archived: t.boolean(),
    updated_at: t.int(),
    title: t.string(),
    status: t.string(),
    priority: t.int().column(),
    phone: t.string().optional(),
    assignee: t.object({ id: t.int(), name: t.string() }).nullable(),
    labels: t.array(t.object({ id: t.int() })),
    watcher_keys: t.array(t.string()),
    title_key: t.computed(t.string(), (doc: { title: string }) => doc.title.toLowerCase()),
    label_count: t.computed(t.array(t.int()), (doc: { labels: { id: number }[] }) => [doc.labels.length]),
  },
  primaryKey: 'id',
  indexes: [
    ['project_id', 'archived', 'updated_at'],
    ['project_id', 'status', 'updated_at'],
    ['assignee.id', 'updated_at'],
    ['title_key'],
    { path: 'labels.id', multi: true, orderBy: ['project_id', 'archived', 'updated_at'] },
    { path: 'watcher_keys', multi: true },
    { path: 'label_count', multi: true },
  ],
  search: { title: { match: 'both', weight: 5 }, 'assignee.name': 1, phone: { digits: true } },
});

const comments = defineCollection({
  fields: { id: t.string(), task_id: t.int(), created_at: t.int(), body: t.string() },
  primaryKey: 'id',
  indexes: [['task_id', 'created_at']],
});

const task = (id: number) => ({
  id,
  project_id: id % 3,
  archived: id % 4 === 0,
  updated_at: 1000 + ((id * 37) % 101),
  title: `Task ${id} ${['Fix login', 'Release notes', 'Écran de connexion'][id % 3]}`,
  status: ['open', 'review', 'done'][id % 3],
  priority: id % 5,
  ...(id % 2 ? { phone: `090 ${String(id).padStart(3, '0')} 4567` } : {}),
  assignee: id % 6 ? { id: id % 6, name: ['', 'Ana', 'Mia', 'Zoë', 'Leo', 'Noé'][id % 6] } : null,
  labels: Array.from({ length: id % 4 }, (_, i) => ({ id: (id + i) % 7 })),
  watcher_keys: id % 5 ? [`u${id % 5}`] : [],
});

const drivers: [string, () => SqlDriver | Promise<SqlDriver>][] = [
  ['node:sqlite', () => new NodeSqliteDriver()],
  ['sqlite-wasm', () => WasmMemoryDriver.open()],
];

describe.each(drivers)('inspect() on %s', (_, makeDriver) => {
  const open = async () => {
    const driver = await makeDriver();
    const db = await createDatabase({ driver, collections: { tasks, comments } });
    await db.collection('tasks').bulkUpsert(Array.from({ length: 300 }, (_, i) => task(i + 1)));
    await db
      .collection('comments')
      .bulkUpsert(
        Array.from({ length: 50 }, (_, i) => ({ id: `c${i}`, task_id: (i % 10) + 1, created_at: i, body: `note ${i}` }))
      );
    return { db, driver, inspector: await inspect(driver) };
  };

  it('lists the collections the file records, with their indexes', async () => {
    const { inspector } = await open();
    const list = inspector.collectionList;
    expect(list.map((c) => c.name)).toEqual(['comments', 'tasks']);
    expect(list.every((c) => !c.error)).toBe(true);
    const tasksInfo = list.find((c) => c.name === 'tasks')!;
    expect(tasksInfo.layout.pk).toBe('id');
    expect(tasksInfo.indexes.map((index) => index.name)).toContain('idx_tasks_assignee.id_updated_at_id');
    expect(tasksInfo.layout.multis.map((multi) => multi.path)).toEqual(['labels.id', 'watcher_keys', 'label_count']);
    expect(tasksInfo.layout.searchSync).toBe('hash');
    expect(list.find((c) => c.name === 'comments')!.layout.integerKey).toBe(false);
  });

  it('answers queries as the app does, with the same statements', async () => {
    const { db, inspector } = await open();
    const queries: Query[] = [
      { selector: { project_id: 1, archived: false }, sort: [{ updated_at: 'desc' }], limit: 20 },
      { selector: { project_id: 2, status: { $in: ['open', 'done'] } }, sort: [{ updated_at: 'desc' }], limit: 10 },
      {
        selector: { 'labels.id': { $in: [1, 3] }, project_id: 0, archived: false },
        sort: [{ updated_at: 'desc' }],
        limit: 15,
      },
      { selector: { watcher_keys: 'u2' }, sort: [{ id: 'asc' }] },
      { selector: { 'assignee.id': 3 }, sort: [{ updated_at: 'asc' }], limit: 5, skip: 2 },
      { selector: { title_key: { $gte: 'task 2' } }, limit: 30 },
      { selector: { label_count: 3 }, limit: 30 },
      { selector: { priority: { $gt: 2 }, phone: { $exists: true } } },
      { selector: { assignee: null } },
    ];
    for (const query of queries) {
      const app = db.collection('tasks');
      const seen = inspector.collection('tasks');
      expect(await seen.find(query)).toEqual(await app.find(query));
      expect(await seen.count(query)).toBe(await app.count(query));
      const [ours, theirs] = [await seen.explain(query), await app.explain(query)];
      expect(ours.sql).toBe(theirs.sql);
      expect(ours.plan).toEqual(theirs.plan);
    }
    expect(
      await inspector.collection('comments').find({ selector: { task_id: 3 }, sort: [{ created_at: 'desc' }] })
    ).toEqual(await db.collection('comments').find({ selector: { task_id: 3 }, sort: [{ created_at: 'desc' }] }));
    expect(await inspector.collection('comments').get('c7')).toEqual(await db.collection('comments').get('c7'));
  });

  it('searches as the app does', async () => {
    const { db, inspector } = await open();
    for (const text of ['login', 'ecran de', 'Zoë', 'elea', '0904567']) {
      const keys = (hits: { key: unknown }[]) => hits.map((hit) => hit.key);
      expect(keys(await inspector.collection('tasks').search(text, { limit: 20 }))).toEqual(
        keys(await db.collection('tasks').search(text, { limit: 20 }))
      );
    }
  });

  it('shows a collection search: its fields, tables, dictionary and queries', async () => {
    const { inspector } = await open();
    const info = await inspector.search('tasks');
    expect(info.sync).toBe('hash');
    expect(info.fields.map((f) => [f.path, f.weight, f.words, f.substring, f.digits])).toEqual([
      ['title', 5, true, true, false],
      ['assignee.name', 1, true, false, false],
      ['phone', 1, false, true, true],
    ]);
    const words = info.tables.find((table) => table.kind === 'words')!;
    expect(words.name).toBe('tasks___sqw');
    expect(words.tokenizer).toContain('unicode61');
    expect(words.documents).toBe(300);
    expect(words.segments).toBeGreaterThan(0);
    expect(info.tables.find((table) => table.kind === 'substring')!.tokenizer).toContain('trigram');

    const vocabulary = await inspector.searchVocabulary('tasks', 'words');
    expect(vocabulary.terms).toBeGreaterThan(300);
    expect(vocabulary.kinds.reduce((sum, kind) => sum + kind.terms, 0)).toBe(vocabulary.terms);
    // `task` is in every title; a title's number appears once
    const [top] = await inspector.searchTerms('tasks', 'words', { order: 'documents', descending: true, limit: 1 });
    expect(top).toEqual({ term: 'task', documents: 300, count: 300 });
    // The prefix is folded as the fields fold text
    expect((await inspector.searchTerms('tasks', 'words', { prefix: 'ÉCRAN' })).map((term) => term.term)).toEqual([
      'ecran',
    ]);
    const digits = await inspector.searchTerms('tasks', 'words', { kind: 'digits', hapax: true, limit: 500 });
    expect(digits.length).toBeGreaterThan(0);
    expect(digits.every((term) => /^[0-9]+$/.test(term.term) && term.count === 1)).toBe(true);

    const parts = await inspector.explainSearch('tasks', 'ecran de');
    expect(parts.map((part) => part.by)).toEqual(['phrase', 'words', 'substring']);
    expect(parts[0].hits).toBe(100);
    expect(inspector.indexedText('tasks', 'title', 'Écran de CONNEXION')).toEqual({
      words: 'ecran de connexion',
      substring: 'ecrandeconnexion',
    });
  });

  it('refuses writes through collections', async () => {
    const { inspector } = await open();
    await expect(inspector.collection('tasks').patch(1, { title: 'x' })).rejects.toThrow('only reads');
    await expect(inspector.collection('comments').remove('c1')).rejects.toThrow('only reads');
  });

  it('runs SQL that reads, and refuses SQL that writes', async () => {
    const { db, inspector } = await open();
    const all = await inspector.sql(
      "SELECT id, json_extract(_data, '$.title') AS title FROM tasks ORDER BY id DESC;",
      [],
      { maxRows: 100 }
    );
    expect(all.columns).toEqual(['id', 'title']);
    expect(all.rows).toHaveLength(100);
    expect(all.rows[0].id).toBe(300);
    expect(all.truncated).toBe(true);
    const one = await inspector.sql('SELECT COUNT(*) AS n FROM tasks WHERE project_id = ? -- trailing note', [1]);
    expect(one).toMatchObject({ columns: ['n'], rows: [{ n: 100 }], truncated: false });
    expect((await inspector.sql('PRAGMA table_info(tasks)')).rows.length).toBeGreaterThan(5);
    expect((await inspector.sql("SELECT ';' AS s")).rows).toEqual([{ s: ';' }]);

    const refused = [
      'DELETE FROM tasks',
      'UPDATE tasks SET _data = _data',
      "INSERT INTO comments (id, _data) VALUES ('1', '{}')",
      'WITH doomed AS (SELECT id FROM tasks) DELETE FROM tasks WHERE id IN doomed',
      'DROP TABLE comments',
      'CREATE TABLE extra (x)',
      'CREATE TEMP TABLE extra (x)',
      'PRAGMA user_version = 3',
      'VACUUM',
      'BEGIN',
      "INSERT INTO tasks___sqw (tasks___sqw) VALUES ('optimize')",
      'SELECT 1; DELETE FROM tasks',
    ];
    for (const sql of refused) await expect(inspector.sql(sql), sql).rejects.toThrow(/only reads|one statement/);
    expect(await db.collection('tasks').count()).toBe(300);
    expect(await db.collection('comments').count()).toBe(50);
  });

  it('measures the size of every recorded collection', async () => {
    const { db, inspector } = await open();
    expect(await inspector.size({ collections: true })).toEqual(await db.size({ collections: true }));
    const objects = await inspector.objects();
    expect(objects.find((o) => o.name === 'tasks__labels_id')).toMatchObject({
      type: 'table',
      table: 'tasks__labels_id',
    });
  });

  it('sees nothing in a file SQLive has not written to', async () => {
    const inspector = await inspect(await makeDriver());
    expect(inspector.collectionList).toEqual([]);
    expect(() => inspector.collection('tasks')).toThrow('unknown collection');
  });
});

/** One connection, told by hand about commits made by "another" one: a tab, without a browser. */
class Listening implements SqlDriver {
  readonly name = 'listening';
  private readonly listeners = new Set<(changes: TableChange[]) => void>();
  readonly shared: SharedChanges = {
    publish: () => undefined,
    subscribe: (listener) => {
      this.listeners.add(listener);
      return () => void this.listeners.delete(listener);
    },
  };
  constructor(private readonly inner: SqlDriver) {}
  execute(statements: SqlStatement[], options?: { transaction?: boolean }) {
    return this.inner.execute(statements, options);
  }
  announce(changes: TableChange[]) {
    this.listeners.forEach((listener) => listener(changes));
  }
  close() {
    return this.inner.close();
  }
  destroy() {
    return this.inner.destroy();
  }
}

describe('inspect() and other connections', () => {
  it('keeps live queries current and says which tables changed', async () => {
    const inner = new NodeSqliteDriver();
    const db = await createDatabase({ driver: inner, collections: { tasks, comments } });
    const listening = new Listening(inner);
    const inspector = await inspect(listening);
    const seen: string[][] = [];
    inspector.onChange((tables) => seen.push(tables));
    const live = inspector.collection('tasks').live({ selector: { project_id: 1 }, sort: [{ id: 'asc' }] });
    const states: number[] = [];
    live.subscribe((docs) => states.push(docs.length));
    await new Promise((resolve) => setTimeout(resolve, 10));

    await db.collection('tasks').bulkUpsert([task(1), task(4)]);
    listening.announce([{ table: 'tasks', keys: ['1', '4'] }]);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(seen).toEqual([['tasks']]);
    expect(live.getSnapshot().map((doc: any) => doc.id)).toEqual([1, 4]);
    expect(states.at(-1)).toBe(2);
    inspector.close();
  });
});
