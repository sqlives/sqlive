import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, expectTypeOf, it } from 'vitest';
import { compileQuery, createDatabase, defineCollection, t, TableDef } from '../src';
import type { DocOf, Query } from '../src';
import { NodeSqliteDriver } from '../src/node';
import { collections, tasks as taskSchema } from './fixtures';
import type { Task } from './fixtures';

// Deterministic data, so a failure reproduces.
const rng = (seed: number) => () => {
  seed = (seed * 1664525 + 1013904223) % 4294967296;
  return seed / 4294967296;
};

const makeTask = (id: number, random: () => number): Task => {
  const task: Task = {
    id,
    project_id: 1 + (id % 2),
    archived: random() < 0.1,
    // A narrow range, so many tasks share a timestamp and the primary key has to break ties.
    updated_at: 1_700_000_000_000 + Math.floor(random() * 400) * 1000,
    title: `Task ${id}`,
    status: (['open', 'review', 'done'] as const)[Math.floor(random() * 3)],
    priority: Math.floor(random() * 3),
    unread: random() < 0.5,
    assignee: random() < 0.7 ? { id: 1 + Math.floor(random() * 4) } : null,
    labels: random() < 0.6 ? [{ id: 1 + Math.floor(random() * 5) }, { id: 6 + Math.floor(random() * 5) }] : [],
    watcher_keys: [`team:${id % 3}`, `user:${id % 4}`],
  };
  if (random() < 0.3) task.starred = true;
  if (random() < 0.5) task.milestone = { id: 1 + Math.floor(random() * 3) };
  return task;
};

const open = async (driver = new NodeSqliteDriver()) => {
  const db = await createDatabase({ driver, collections });
  return { db, driver, tasks: db.collection('tasks'), comments: db.collection('comments') };
};

const ids = (docs: { id: number | string }[]) => docs.map((d) => d.id);
const byActivity: Query<Task>['sort'] = [{ updated_at: 'desc' }];

/** The selector shapes a filtered list builds. */
const selectors: any[] = [
  { project_id: 1, archived: { $eq: false } },
  { project_id: 1, archived: { $eq: false }, updated_at: { $gt: 1_700_000_200_000 } },
  { project_id: 1, archived: { $eq: false }, watcher_keys: { $in: ['team:1', 'user:3'] } },
  { project_id: 1, archived: { $eq: false }, assignee: { $or: [{ 'assignee.id': 1 }, { 'assignee.id': 3 }] } },
  { project_id: 2, archived: { $eq: false }, labels: { $or: [{ 'labels.id': 2 }, { 'labels.id': 7 }] } },
  { project_id: 2, milestone: { $or: [{ 'milestone.id': 1 }] } },
  { project_id: 1, archived: true },
  { project_id: 1, $or: [{ 'assignee.id': { $eq: 2 } }, { 'assignee.id': { $eq: null } }] },
  { project_id: 1, 'assignee.id': { $eq: null } },
  { project_id: 2, unread: { $ne: true }, starred: true },
  { project_id: 2, priority: 1 },
  { project_id: 2, status: { $in: ['open', 'review'] } },
  { project_id: 1, 'labels.id': { $nin: [1, 2] } },
  { project_id: 1, labels: { $size: 0 } },
  { project_id: 1, starred: { $exists: false } },
  { project_id: 1, priority: { $not: { $in: [0, 2] } } },
  { $nor: [{ project_id: 1 }, { archived: true }] },
  { project_id: { $gte: 2 }, updated_at: { $lt: 1_700_000_300_000 } },
  { title: { $gte: 'Task 2', $lt: 'Task 3' } },
];

describe('query semantics', () => {
  it('SQL and the JS matcher agree on every selector', async () => {
    const { tasks } = await open();
    const random = rng(42);
    const docs = Array.from({ length: 400 }, (_, i) => makeTask(i + 1, random));
    await tasks.bulkUpsert(docs);
    const def = new TableDef('tasks', taskSchema);
    for (const selector of selectors) {
      const query = { selector, sort: byActivity };
      const fromSql = ids(await tasks.find(query));
      const compiled = compileQuery(def, query);
      // JSON round trip: the matcher sees documents as stored, where undefined fields are gone.
      const stored: Task[] = docs.map((d) => JSON.parse(JSON.stringify(d)));
      const fromJs = ids(stored.filter(compiled.match).sort(compiled.compare));
      expect({ selector, rows: fromJs }).toEqual({ selector, rows: fromSql });
      expect(fromSql.length).toBeGreaterThan(0);
    }
  });

  // The primary key tie-break takes the direction of the last sort term, so an index ending in
  // the primary key can serve a descending sort too.
  it('sorts, limits and skips like the SQL order, primary key breaking ties', async () => {
    const { tasks } = await open();
    await tasks.bulkUpsert([
      { ...makeTask(3, rng(1)), priority: 1 },
      { ...makeTask(1, rng(2)), priority: 1 },
      { ...makeTask(2, rng(3)), priority: 0 },
    ]);
    expect(ids(await tasks.find({ sort: [{ priority: 'desc' }] }))).toEqual([3, 1, 2]);
    expect(ids(await tasks.find({ sort: [{ priority: 'desc' }], limit: 1, skip: 1 }))).toEqual([1]);
    expect(ids(await tasks.find({ sort: [{ priority: 'asc' }] }))).toEqual([2, 1, 3]);
    expect((await tasks.findOne({ sort: [{ priority: 'asc' }] }))?.id).toBe(2);
  });

  it.each([
    ['one direction', [{ updated_at: 'desc' }]],
    ['ascending', [{ updated_at: 'asc' }]],
    ['mixed directions', [{ priority: 'asc' }, { updated_at: 'desc' }]],
    ['a JSON path', [{ 'assignee.id': 'desc' }, { updated_at: 'asc' }]],
  ] as const)('pages through a list with cursors: %s', async (_name, sort) => {
    const { tasks } = await open();
    const random = rng(8);
    await tasks.bulkUpsert(
      Array.from({ length: 150 }, (_, i) => ({ ...makeTask(i + 1, random), assignee: { id: 1 + (i % 4) } }))
    );
    const query: Query<Task> = { selector: { project_id: 1 }, sort: sort as any };
    const all = await tasks.find(query);
    const def = new TableDef('tasks', taskSchema);
    const paged: Task[] = [];
    let cursor: unknown[] | undefined;
    for (;;) {
      const page = await tasks.find({ ...query, limit: 7, startAfter: cursor });
      if (cursor) {
        // The matcher draws the same line as SQL.
        const { match } = compileQuery(def, { ...query, startAfter: cursor });
        expect(ids(all.filter(match)).slice(0, 7)).toEqual(ids(page));
      }
      if (!page.length) break;
      paged.push(...page);
      cursor = tasks.cursorOf(page[page.length - 1], query.sort);
    }
    expect(ids(paged)).toEqual(ids(all));
    expect(all.length).toBeGreaterThan(50);
    // startAt includes the row at the cursor.
    const from = await tasks.find({ ...query, limit: 2, startAt: tasks.cursorOf(all[10], query.sort) });
    expect(ids(from)).toEqual([all[10].id, all[11].id]);
  });

  it('serves list queries in index order, so LIMIT stops early', async () => {
    const { driver, tasks } = await open();
    const random = rng(5);
    await tasks.bulkUpsert(Array.from({ length: 50 }, (_, i) => makeTask(i + 1, random)));
    const plan = async (collection: keyof typeof collections, query: Query) => {
      const compiled = compileQuery(new TableDef(collection, collections[collection]), query);
      const sql = `EXPLAIN QUERY PLAN SELECT 1 FROM "${collection}" WHERE ${compiled.where} ORDER BY ${compiled.orderBy}`;
      const [rows] = await driver.execute([{ sql, params: compiled.params }]);
      return rows.map((r) => r.detail).join(' | ');
    };
    const list = { project_id: 1, archived: { $eq: false }, labels: { $or: [{ 'labels.id': 1 }] } };
    for (const direction of ['asc', 'desc'] as const) {
      const listPlan = await plan('tasks', { selector: list, sort: [{ updated_at: direction }] });
      expect(listPlan).toContain('idx_tasks_project_id_archived_updated_at_id');
      expect(listPlan).not.toContain('TEMP B-TREE');
      const commentPlan = await plan('comments', { selector: { task_id: 3 }, sort: [{ created_at: direction }] });
      expect(commentPlan).not.toContain('TEMP B-TREE');
    }
    // A cursor is a range on the same index, not a filter over a scan.
    const cursorPlan = await plan('tasks', {
      selector: list,
      sort: [{ updated_at: 'desc' }],
      startAfter: [1_700_000_100_000, 20],
    });
    expect(cursorPlan).toContain('idx_tasks_project_id_archived_updated_at_id');
    expect(cursorPlan).toMatch(/updated_at[<>]/);
    expect(cursorPlan).not.toContain('TEMP B-TREE');
  });

  it('rejects what it cannot express instead of guessing', async () => {
    const { tasks } = await open();
    await expect(tasks.find({ selector: { title: { $regex: 'a' } as any } })).rejects.toThrow('not supported');
    await expect(tasks.find({ sort: byActivity, startAfter: [1, 2, 3] })).rejects.toThrow('cursor');
  });
});

describe('schema', () => {
  const columnsOf = async (driver: NodeSqliteDriver, table: string) => {
    const [rows] = await driver.execute([{ sql: `PRAGMA table_xinfo("${table}")` }]);
    return rows.map((r) => r.name);
  };

  it('keeps a column only for fields an index or .column() needs', async () => {
    const { driver } = await open();
    expect(await columnsOf(driver, 'tasks')).toEqual([
      'id',
      'project_id',
      'archived',
      'updated_at',
      'status',
      'priority',
      '_data',
    ]);
    expect(await columnsOf(driver, 'jobs')).toEqual(['id', 'name', 'status', 'run_at', '_data']);
  });

  it('uses an integer primary key as the rowid, with no index of its own', async () => {
    const { driver, tasks } = await open();
    await tasks.upsert(makeTask(7, rng(1)));
    const [rows, indexes] = await driver.execute([
      { sql: 'SELECT rowid AS r FROM tasks' },
      { sql: `SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name IN ('tasks', 'comments')` },
    ]);
    expect(rows).toEqual([{ r: 7 }]);
    const names = indexes.map((r) => r.name);
    expect(names.some((n) => n.startsWith('sqlite_autoindex_tasks'))).toBe(false);
    expect(names.some((n) => n.startsWith('sqlite_autoindex_comments'))).toBe(true);
    await expect(tasks.get('nope')).rejects.toThrow('integer key');
  });

  it('infers the document type from the fields', () => {
    const schema = defineCollection({
      fields: {
        id: t.string(),
        count: t.int().nullable(),
        note: t.string().optional(),
        tags: t.array(t.string()),
        author: t.object({ id: t.int(), name: t.string().optional() }),
        meta: t.json<{ source: string }>(),
        size: t.computed(t.int(), (doc: { tags: string[] }) => doc.tags.length),
      },
      primaryKey: 'id',
    });
    expect(Object.keys(schema.fields)).toContain('size');
    expectTypeOf<DocOf<typeof schema>>().toEqualTypeOf<{
      id: string;
      count: number | null;
      tags: string[];
      author: { id: number; name?: string };
      meta: { source: string };
      note?: string;
    }>();
  });

  it('types selectors on union, nullable and array fields', () => {
    type Doc = { status: 'open' | 'review' | 'done'; owner: number | null; tags: string[]; maybe: number[] | null };
    expectTypeOf<{ status: { $in: ('open' | 'review')[] } }>().toExtend<Query<Doc>['selector']>();
    expectTypeOf<{ status: 'open'; owner: null; tags: 'a'; maybe: null }>().toExtend<Query<Doc>['selector']>();
    expectTypeOf<{ tags: { $in: string[] }; maybe: { $size: 2 } }>().toExtend<Query<Doc>['selector']>();
    expectTypeOf<{ status: 'closed' }>().not.toExtend<Query<Doc>['selector']>();
    expectTypeOf<{ tags: 1 }>().not.toExtend<Query<Doc>['selector']>();
  });

  it('rejects schemas it cannot store', () => {
    const fields = { id: t.int(), tags: t.array(t.string()), maybe: t.int().optional() };
    expect(() => new TableDef('x', defineCollection({ fields, primaryKey: 'id', indexes: [['tags']] }))).toThrow(
      'not a scalar'
    );
    expect(() => new TableDef('x', { ...defineCollection({ fields, primaryKey: 'id' }), primaryKey: 'maybe' })).toThrow(
      'primary key'
    );
  });

  it('fills computed columns on every write and queries them like fields', async () => {
    const { db, driver } = await open();
    const contacts = db.collection('contacts');
    await contacts.bulkUpsert([
      { id: 1, name: '  Ada Lovelace', visits: 1, tags: ['a', 'b'] },
      { id: 2, name: 'Grace Hopper ', visits: 5, tags: [] },
      { id: 3, name: 'Alan Turing', visits: 2, tags: ['c'] },
    ]);
    expect(ids(await contacts.find({ selector: { name_key: 'ada lovelace' } }))).toEqual([1]);
    expect(ids(await contacts.find({ selector: { tag_count: { $gte: 1 } }, sort: [{ name_key: 'desc' }] }))).toEqual([
      3, 1,
    ]);
    // Not part of the document.
    expect(await contacts.get(1)).toEqual({ id: 1, name: '  Ada Lovelace', visits: 1, tags: ['a', 'b'] });

    // A patch cannot be done in SQL here: the computed columns have to follow the new document.
    expect(await contacts.patch(2, { name: 'Ada Byron', tags: ['x'] })).toBe(true);
    expect(await contacts.patch(99, { name: 'Nobody' })).toBe(false);
    expect(ids(await contacts.find({ selector: { name_key: { $gte: 'ada', $lt: 'adb' } } }))).toEqual([1, 2]);
    const updated = await contacts.update({ selector: { tag_count: 1 } }, { $inc: { visits: 10 }, $set: { tags: [] } });
    expect(updated.map((c) => [c.id, c.visits])).toEqual([
      [2, 15],
      [3, 12],
    ]);
    expect(await contacts.count({ selector: { tag_count: 0 } })).toBe(2);

    // Writes issued together must not build on a stale read of the same document.
    driver.calls = [];
    await Promise.all([
      contacts.upsert({ id: 4, name: 'New', visits: 0, tags: [] }),
      contacts.patch(4, { visits: 1 }),
      contacts.patch(4, { name: 'Renamed' }),
      contacts.patch(1, { visits: 7 }),
    ]);
    expect(await contacts.get(4)).toEqual({ id: 4, name: 'Renamed', visits: 1, tags: [] });
    expect(ids(await contacts.find({ selector: { name_key: 'renamed' } }))).toEqual([4]);
    expect((await contacts.get(1))?.visits).toBe(7);
  });
});

describe('writes', () => {
  it('upsert replaces the whole document; patch merges shallowly', async () => {
    const { tasks } = await open();
    await tasks.upsert({ ...makeTask(1, rng(1)), milestone: { id: 9 } });
    await tasks.upsert({ ...makeTask(1, rng(1)), title: 'Replaced', milestone: undefined, unread: false });
    let doc = (await tasks.get(1))!;
    expect(doc.title).toBe('Replaced');
    expect(doc.milestone).toBeUndefined();
    expect(await tasks.patch(1, { unread: true, assignee: { id: 2 }, status: 'done' })).toBe(true);
    doc = (await tasks.get(1))!;
    expect([doc.unread, doc.assignee, doc.title]).toEqual([true, { id: 2 }, 'Replaced']);
    // The column copy is kept in step with the JSON: a filter on status reads the column.
    expect(await tasks.count({ selector: { status: 'done' } })).toBe(1);
    expect(await tasks.count({ selector: { unread: true } })).toBe(1);
    expect(await tasks.patch(404, { unread: true })).toBe(false);
  });

  it('update supports $set, $inc and $unset over a query', async () => {
    const { db } = await open();
    const jobs = db.collection('jobs');
    const job = (id: string, runAt: number, taskId: number) => ({
      id,
      name: 'notify',
      status: 'pending',
      run_at: runAt,
      args: { target: { task_id: taskId } },
    });
    await jobs.bulkUpsert([job('j1', 100, 5), job('j2', 200, 5), job('j3', 300, 6)]);
    const updated = await jobs.update(
      { selector: { $and: [{ name: 'notify' }, { 'args.target.task_id': 5 }, { id: { $ne: 'j1' } }] } },
      { $inc: { run_at: 50 }, $set: { status: 'waiting' }, $unset: { args: '' } }
    );
    expect(updated.map((j) => [j.id, j.run_at, j.status, j.args])).toEqual([['j2', 250, 'waiting', undefined]]);
    expect(await jobs.count({ selector: { run_at: 250 } })).toBe(1);
    await expect(jobs.update({}, { $push: { x: 1 } } as any)).rejects.toThrow('not supported');
  });

  it('upsert with ifNewer keeps a newer stored document', async () => {
    const { tasks } = await open();
    const live = tasks.live({ selector: { project_id: 1 }, sort: [{ id: 'asc' }] });
    const seen: Task[][] = [];
    const stop = live.subscribe((docs) => seen.push(docs));
    const task = { ...makeTask(2, rng(1)), project_id: 1, updated_at: 100, title: 'v100' };
    expect(await tasks.upsert(task, { ifNewer: 'updated_at' })).toBe(true);
    // Older: skipped, and live queries are not told about it.
    const emitted = seen.length;
    expect(await tasks.upsert({ ...task, updated_at: 50, title: 'v50' }, { ifNewer: 'updated_at' })).toBe(false);
    expect((await tasks.get(2))!.title).toBe('v100');
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(seen.length).toBe(emitted);
    // Equal and newer are written.
    expect(await tasks.upsert({ ...task, title: 'again' }, { ifNewer: 'updated_at' })).toBe(true);
    expect(await tasks.upsert({ ...task, updated_at: 200, title: 'v200' }, { ifNewer: 'updated_at' })).toBe(true);
    expect(live.getSnapshot().map((d) => d.title)).toEqual(['v200']);

    // A bulk upsert writes the ones that are not older, and says how many.
    const others = [3, 4].map((id) => ({ ...makeTask(id, rng(id)), updated_at: 100 }));
    await tasks.bulkUpsert(others);
    const count = await tasks.bulkUpsert(
      [
        { ...task, updated_at: 150 },
        { ...others[0], updated_at: 101, title: 'newer' },
        { ...others[1], updated_at: 99, title: 'older' },
        { ...makeTask(5, rng(5)), updated_at: 1 },
      ],
      { ifNewer: 'updated_at' }
    );
    expect(count).toBe(2);
    expect((await tasks.findByIds([2, 3, 4, 5])).map((d) => d.updated_at)).toEqual([200, 101, 100, 1]);
    stop();
  });

  it('upsert with ifChanged writes only what differs, and tells live queries only about that', async () => {
    const { db, tasks } = await open();
    const live = tasks.live({ selector: { project_id: 1 }, sort: [{ id: 'asc' }] });
    const seen: Task[][] = [];
    const stop = live.subscribe((docs) => seen.push(docs));
    const task = { ...makeTask(2, rng(1)), project_id: 1, title: 'first' };
    // Not stored yet: inserted.
    expect(await tasks.upsert(task, { ifChanged: true })).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 0));
    const emitted = seen.length;
    // The same again: nothing written, nothing told.
    expect(await tasks.upsert({ ...task }, { ifChanged: true })).toBe(false);
    await db.batch((tx) => tx.collection('tasks').bulkUpsert([{ ...task }], { ifChanged: true }));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(seen.length).toBe(emitted);
    // Different: written.
    expect(await tasks.upsert({ ...task, title: 'second' }, { ifChanged: true })).toBe(true);
    expect(live.getSnapshot().map((d) => d.title)).toEqual(['second']);

    // A bulk upsert counts the ones it wrote.
    const others = [3, 4].map((id) => ({ ...makeTask(id, rng(id)), project_id: 2 }));
    await tasks.bulkUpsert(others);
    const count = await tasks.bulkUpsert(
      [{ ...task, title: 'second' }, others[0], { ...others[1], title: 'changed' }, { ...makeTask(5, rng(5)) }],
      { ifChanged: true }
    );
    expect(count).toBe(2);
    expect((await tasks.findByIds([4, 5])).map((d) => d.id)).toEqual([4, 5]);
    expect((await tasks.get(4))!.title).toBe('changed');

    // With ifNewer, both must hold: an older document is skipped even when it differs.
    const versioned = { ...task, updated_at: 100 };
    await tasks.upsert(versioned);
    expect(
      await tasks.upsert({ ...versioned, updated_at: 50, title: 'old' }, { ifNewer: 'updated_at', ifChanged: true })
    ).toBe(false);
    expect(await tasks.upsert({ ...versioned }, { ifNewer: 'updated_at', ifChanged: true })).toBe(false);
    expect(await tasks.upsert({ ...versioned, title: 'same time' }, { ifNewer: 'updated_at', ifChanged: true })).toBe(
      true
    );
    stop();
  });

  it('insert leaves stored documents alone and says which keys it inserted', async () => {
    const { db, tasks, comments } = await open();
    const live = tasks.live({ selector: { project_id: 1 }, sort: [{ id: 'asc' }] });
    const seen: Task[][] = [];
    const stop = live.subscribe((docs) => seen.push(docs));
    const task = { ...makeTask(2, rng(1)), project_id: 1, title: 'first' };
    expect(await tasks.insert(task)).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 0));
    const emitted = seen.length;
    expect(await tasks.insert({ ...task, title: 'second' })).toBe(false);
    expect((await tasks.get(2))!.title).toBe('first');
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(seen.length).toBe(emitted);

    // In the order given; a key twice in one call keeps the first.
    const keys = await tasks.bulkInsert([
      { ...makeTask(4, rng(4)), project_id: 1, title: 'four' },
      { ...task, title: 'again' },
      { ...makeTask(3, rng(3)), project_id: 1, title: 'three' },
      { ...makeTask(4, rng(4)), project_id: 1, title: 'four, later' },
    ]);
    expect(keys).toEqual([4, 3]);
    expect(live.getSnapshot().map((d) => d.title)).toEqual(['first', 'three', 'four']);
    expect(await tasks.bulkInsert([])).toEqual([]);

    // String keys, and inside a batch with other writes.
    await db.batch((tx) => {
      tx.collection('comments').bulkInsert([
        { id: 'c1', task_id: 2, created_at: 1, body: 'one' },
        { id: 'c2', task_id: 2, created_at: 2, body: 'two' },
      ]);
      tx.collection('comments').insert({ id: 'c1', task_id: 2, created_at: 3, body: 'not this' });
      tx.collection('tasks').patch(2, { title: 'patched' });
    });
    expect((await comments.find({ sort: [{ id: 'asc' }] })).map((c) => c.body)).toEqual(['one', 'two']);
    expect(await comments.bulkInsert([{ id: 'c2', task_id: 2, created_at: 2, body: 'x' }])).toEqual([]);
    expect((await tasks.get(2))!.title).toBe('patched');
    stop();
  });

  it('insert indexes only the documents it inserted for search', async () => {
    const notes = defineCollection({
      fields: { id: t.int(), text: t.string() },
      primaryKey: 'id',
      search: { text: 1 },
      searchSync: 'js',
    });
    const db = await createDatabase({ driver: new NodeSqliteDriver(), collections: { notes } });
    const coll = db.collection('notes');
    await coll.bulkInsert([
      { id: 1, text: 'apple' },
      { id: 1, text: 'banana' },
    ]);
    await coll.insert({ id: 1, text: 'cherry' });
    const found = async (text: string) => (await coll.search(text)).map((hit) => hit.key);
    expect(await found('apple')).toEqual([1]);
    expect(await found('banana')).toEqual([]);
    expect(await found('cherry')).toEqual([]);
  });

  it('ifNewer compares fields without a column, and a missing value never blocks', async () => {
    const { tasks } = await open();
    const task = { ...makeTask(1, rng(1)), milestone: { id: 5 } };
    await tasks.upsert(task);
    expect(await tasks.upsert({ ...task, milestone: { id: 4 } }, { ifNewer: 'milestone.id' })).toBe(false);
    expect(await tasks.upsert({ ...task, milestone: { id: 6 } }, { ifNewer: 'milestone.id' })).toBe(true);
    expect(await tasks.upsert({ ...task, milestone: undefined }, { ifNewer: 'milestone.id' })).toBe(true);
    expect((await tasks.get(1))!.milestone).toBeUndefined();
    await expect(tasks.upsert(task, { ifNewer: 'labels.id' })).rejects.toThrow('is an array');
  });

  it('modify reads, changes and writes a document without losing concurrent writes', async () => {
    const { tasks } = await open();
    await tasks.upsert({ ...makeTask(1, rng(1)), labels: [], unread: false });
    const addLabel = (id: number) => tasks.modify(1, (task) => task && { ...task, labels: [...task.labels, { id }] });
    // Issued in one tick, so they share commit windows: each one still builds on the last.
    const results = await Promise.all([1, 2, 3, 4, 5].map(addLabel).concat([tasks.patch(1, { unread: true })] as any));
    expect(results[4]).toMatchObject({ labels: [{ id: 1 }, { id: 2 }, { id: 3 }, { id: 4 }, { id: 5 }] });
    const stored = (await tasks.get(1))!;
    expect(stored.labels.map((l) => l.id)).toEqual([1, 2, 3, 4, 5]);
    expect(stored.unread).toBe(true);

    // An upsert just before it in the same commit: modify reads again rather than undo it.
    const [, afterUpsert] = await Promise.all([
      tasks.upsert({ ...stored, status: 'done' }),
      tasks.modify(1, (task) => task && { ...task, labels: [] }),
    ]);
    expect([afterUpsert!.status, afterUpsert!.labels]).toEqual(['done', []]);

    // A change in place is fine: the document passed in is a copy.
    await tasks.modify(1, (task) => {
      task!.title = 'Edited';
      return task!;
    });
    expect((await tasks.get(1))!.title).toBe('Edited');

    // `undefined` leaves it alone, and resolves to what is stored.
    const kept = await tasks.modify(1, (task) => {
      task!.title = 'Not kept';
      return undefined;
    });
    expect(kept!.title).toBe('Edited');
    expect((await tasks.get(1))!.title).toBe('Edited');

    // A missing document comes in as null and can be created.
    expect(await tasks.modify(9, (task) => task ?? undefined)).toBeNull();
    const created = await tasks.modify(9, (task) => task ?? { ...makeTask(9, rng(9)), title: 'Created' });
    expect(created!.title).toBe('Created');
    expect(await tasks.count()).toBe(2);

    await expect(tasks.modify(1, (task) => ({ ...task!, id: 2 }))).rejects.toThrow('primary key');
    await expect(tasks.modify(1, (async (task: Task) => task) as any)).rejects.toThrow('synchronous');
    expect((await tasks.get(1))!.title).toBe('Edited');
  });

  it('bulkModify reads, changes and writes many documents at once', async () => {
    const { db, tasks } = await open();
    await tasks.bulkUpsert([1, 2, 3].map((id) => ({ ...makeTask(id, rng(id)), title: `Task ${id}` })));

    // 1 and 3 are changed, 2 is left alone, 9 is created, 8 stays missing. Given out of order, 1 twice.
    const { transactions } = db.stats;
    const seen: (string | number)[] = [];
    const result = await tasks.bulkModify([3, 9, 1, 8, 2, 1], (task, id) => {
      seen.push(id);
      if (id === 9) return task ?? { ...makeTask(9, rng(9)), title: 'Created' };
      if (id === 2) task!.title = 'Not kept';
      return task && id !== 2 ? { ...task, title: `${task.title} edited` } : undefined;
    });
    expect(db.stats.transactions).toBe(transactions + 1);
    expect(seen.sort()).toEqual([1, 2, 3, 8, 9]);
    expect(result.map((task) => task && task.title)).toEqual([
      'Task 3 edited',
      'Created',
      'Task 1 edited',
      null,
      'Task 2',
      'Task 1 edited',
    ]);
    expect(await tasks.findByIds([1, 2, 3, 8, 9])).toEqual([result[2], result[4], result[0], result[1]]);

    // Next to other writes of the same tick, each one builds on the last.
    const count = (task: Task | null) => task && { ...task, labels: [...task.labels, { id: task.labels.length }] };
    await tasks.bulkModify([1, 2], (task) => task && { ...task, labels: [] });
    await Promise.all([
      tasks.bulkModify([1, 2], count),
      tasks.patch(1, { unread: true }),
      tasks.modify(1, count),
      tasks.bulkModify([2, 1], count),
    ]);
    const [first, second] = await tasks.findByIds([1, 2]);
    expect([first.labels.length, first.unread, second.labels.length]).toEqual([3, true, 2]);

    // More keys than one read takes.
    const many = Array.from({ length: 1200 }, (_, i) => 1000 + i);
    await tasks.bulkModify(many, (task, id) => task ?? makeTask(id, rng(id)));
    expect(await tasks.count({ selector: { id: { $gte: 1000 } } })).toBe(1200);

    expect(await tasks.bulkModify([], () => undefined)).toEqual([]);
  });

  it('bulkModify stores nothing when its function fails', async () => {
    const { tasks } = await open();
    await tasks.bulkUpsert([1, 2].map((id) => ({ ...makeTask(id, rng(id)), title: 'Kept' })));
    const failing = [
      [
        'no luck',
        (task: Task | null, id: number) => {
          if (id === 2) throw new Error('no luck');
          return { ...task!, title: 'Lost' };
        },
      ],
      ['cannot change the primary key', (task: Task | null) => ({ ...task!, id: 2 })],
      ['bulkModify callback must be synchronous', (async (task: Task) => task) as any],
    ] as const;
    for (const [message, fn] of failing) await expect(tasks.bulkModify([1, 2], fn)).rejects.toThrow(message);
    expect((await tasks.findByIds([1, 2])).map((task) => task.title)).toEqual(['Kept', 'Kept']);
  });

  it('modify keeps computed columns current', async () => {
    const { db } = await open();
    const contacts = db.collection('contacts');
    await contacts.upsert({ id: 1, name: 'Ann', visits: 0, tags: [] } as any);
    await Promise.all([1, 2, 3].map(() => contacts.modify(1, (c: any) => ({ ...c, visits: c.visits + 1 }))));
    await contacts.modify(1, (c: any) => ({ ...c, name: '  BOB ', tags: ['x'] }));
    expect(await contacts.find({ selector: { name_key: 'bob' } })).toMatchObject([{ visits: 3, tags: ['x'] }]);
    await contacts.bulkModify([1, 2], (c: any, id) => ({ ...c, id, name: ' Cy ', visits: 0, tags: [] }));
    expect(await contacts.count({ selector: { name_key: 'cy' } })).toBe(2);
  });

  it('removes by key and by query', async () => {
    const { tasks } = await open();
    const random = rng(7);
    await tasks.bulkUpsert(Array.from({ length: 20 }, (_, i) => makeTask(i + 1, random)));
    await tasks.remove(1);
    await tasks.removeByIds([2, 3]);
    await tasks.removeWhere({ selector: { project_id: 2 } });
    // Odd ids are project 2 (gone with the query), so what is left is the even ids but 2.
    expect(ids(await tasks.find({ sort: [{ id: 'asc' }] }))).toEqual([4, 6, 8, 10, 12, 14, 16, 18, 20]);
    await tasks.removeWhere({ sort: [{ id: 'asc' }], limit: 2 });
    expect(await tasks.count()).toBe(7);
  });

  it('groups concurrent writes into one transaction and isolates a failing one', async () => {
    const { tasks, driver } = await open();
    driver.calls = [];
    const random = rng(9);
    await Promise.all(Array.from({ length: 50 }, (_, i) => tasks.upsert(makeTask(i + 1, random))));
    expect(driver.calls.filter((c) => c.transaction)).toEqual([{ statements: 50, transaction: true }]);

    driver.failOn = 'json_set';
    const results = await Promise.allSettled([
      tasks.upsert(makeTask(100, random)),
      tasks.patch(1, { unread: true }),
      tasks.upsert(makeTask(101, random)),
    ]);
    driver.failOn = undefined;
    expect(results.map((r) => r.status)).toEqual(['fulfilled', 'rejected', 'fulfilled']);
    expect(await tasks.findByIds([100, 101])).toHaveLength(2);
  });

  it('commits a batch across collections together, or not at all', async () => {
    const { db, driver, tasks, comments } = await open();
    await tasks.upsert(makeTask(1, rng(1)));
    driver.calls = [];
    await db.batch((tx) => {
      tx.collection('comments').upsert({ id: 'c1', task_id: 1, created_at: 5, body: 'First' });
      tx.collection('tasks').patch(1, { updated_at: 5, title: 'Commented' });
    });
    expect(driver.calls).toEqual([{ statements: 2, transaction: true }]);
    expect((await tasks.get(1))?.title).toBe('Commented');

    driver.failOn = 'json_set';
    const other = tasks.upsert(makeTask(2, rng(2)));
    const failed = db.batch((tx) => {
      tx.collection('comments').upsert({ id: 'c2', task_id: 1, created_at: 6, body: 'Second' });
      tx.collection('tasks').patch(1, { title: 'Never' });
    });
    await expect(failed).rejects.toThrow('forced failure');
    driver.failOn = undefined;
    // The write that shared the commit window still went through; nothing of the batch did.
    await other;
    expect(await tasks.count()).toBe(2);
    expect(await comments.count()).toBe(1);
    expect((await tasks.get(1))?.title).toBe('Commented');
    // A document that cannot be stored fails the batch before anything is sent.
    const invalid = db.batch((tx) => {
      tx.collection('tasks').patch(1, { title: 'Not this either' });
      tx.collection('comments').upsert({ task_id: 1, created_at: 7, body: 'No key' } as any);
    });
    await expect(invalid).rejects.toThrow('no primary key');
    expect((await tasks.get(1))?.title).toBe('Commented');
    await expect(db.batch((async () => undefined) as any)).rejects.toThrow('synchronous');
  });

  it('recreates a table whose schema changed', async () => {
    const driver = new NodeSqliteDriver();
    const first = await createDatabase({ driver, collections: { tasks: taskSchema } });
    await first.collection('tasks').upsert(makeTask(1, rng(1)));
    const second = await createDatabase({ driver, collections: { tasks: { ...taskSchema, version: 1 } } });
    expect(await second.collection('tasks').count()).toBe(0);
  });

  it('gives freed pages back to the file on compact', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sqlive-test-'));
    const filename = join(dir, 'db.sqlite3');
    const { db, tasks, driver } = await open(new NodeSqliteDriver({ filename }));
    const random = rng(3);
    await tasks.bulkUpsert(Array.from({ length: 3000 }, (_, i) => makeTask(i + 1, random)));
    await db.compact();
    expect(await db.sql`PRAGMA auto_vacuum`).toEqual([{ auto_vacuum: 2 }]);
    const full = statSync(filename).size;
    await tasks.removeWhere({ selector: { id: { $gt: 100 } } });
    await db.compact();
    expect(statSync(filename).size).toBeLessThan(full / 4);
    expect(await db.sql`SELECT COUNT(*) AS n FROM tasks WHERE id <= ${100}`).toEqual([{ n: 100 }]);
    await driver.destroy();
    rmSync(dir, { recursive: true, force: true });
  });
});

describe('upsert keepFields', () => {
  it('keeps the fields the incoming document lacks, as stored', async () => {
    const { tasks } = await open();
    const { milestone: _milestone, starred: _starred, ...task } = makeTask(1, rng(1));
    await tasks.upsert(task);
    await tasks.patch(1, { starred: true, milestone: { id: 7 } });

    // The incoming document lacks them: they stay.
    expect(await tasks.upsert({ ...task, title: 'rewritten' }, { keepFields: ['starred', 'milestone'] })).toBe(true);
    const stored = await tasks.get(1);
    expect(stored!.title).toBe('rewritten');
    expect(stored!.starred).toBe(true);
    expect(stored!.milestone).toEqual({ id: 7 });

    // One the incoming document has wins, a null included.
    await tasks.upsert({ ...task, starred: false, milestone: undefined }, { keepFields: ['starred', 'milestone'] });
    expect(await tasks.get(1)).toMatchObject({ starred: false, milestone: { id: 7 } });

    // Without the option, the document is replaced whole.
    await tasks.upsert(task);
    const replaced = await tasks.get(1);
    expect(replaced).not.toHaveProperty('starred');
    expect(replaced).not.toHaveProperty('milestone');
  });

  it('adds nothing for a field neither has, and inserts a new document as given', async () => {
    const { tasks } = await open();
    const { starred: _starred, ...task } = makeTask(2, rng(2));
    await tasks.bulkUpsert([task], { keepFields: ['starred'] });
    expect(await tasks.get(2)).not.toHaveProperty('starred');
    await tasks.bulkUpsert([{ ...task, title: 'again' }], { keepFields: ['starred'] });
    expect(await tasks.get(2)).not.toHaveProperty('starred');
  });

  it('tells live queries the stored document, in a batch too', async () => {
    const { db, tasks } = await open();
    const { starred: _starred, ...rest } = makeTask(3, rng(3));
    const task = { ...rest, project_id: 1 };
    await tasks.upsert(task);
    await tasks.patch(3, { starred: true });
    const live = tasks.live({ selector: { project_id: 1 } });
    const stop = live.subscribe(() => undefined);
    await new Promise((resolve) => setTimeout(resolve, 0));

    await db.batch((tx) => tx.collection('tasks').upsert({ ...task, title: 'batched' }, { keepFields: ['starred'] }));
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(live.getSnapshot()).toEqual([expect.objectContaining({ title: 'batched', starred: true })]);
    stop();
  });

  it('with ifChanged, compares the document with the kept fields', async () => {
    const { tasks } = await open();
    const { starred: _starred, ...task } = makeTask(4, rng(4));
    await tasks.upsert(task);
    await tasks.patch(4, { starred: true });
    // The incoming one, with what is kept, is what is stored: nothing to write. Kept fields go last, as stored.
    const stored = await tasks.get(4);
    const { starred, ...incoming } = stored!;
    expect(starred).toBe(true);
    expect(await tasks.upsert(incoming as typeof task, { keepFields: ['starred'], ifChanged: true })).toBe(false);
    expect(
      await tasks.upsert({ ...incoming, title: 'changed' } as typeof task, { keepFields: ['starred'], ifChanged: true })
    ).toBe(true);
    expect(await tasks.get(4)).toMatchObject({ title: 'changed', starred: true });
  });

  // A local flag on tasks the server sends whole, found through an index: the nearest pending reminder of an assignee.
  const reminders = defineCollection({
    fields: {
      id: t.int(),
      assignee_id: t.int(),
      remind_at: t.int(),
      title: t.string(),
      reminder_pending: t.int().optional(),
      label_ids: t.array(t.int()).optional(),
    },
    primaryKey: 'id',
    indexes: [
      ['assignee_id', 'reminder_pending', 'remind_at'],
      { path: 'label_ids', multi: true, orderBy: ['assignee_id', 'remind_at'] },
    ],
  });
  const openReminders = async () => {
    const db = await createDatabase({ driver: new NodeSqliteDriver(), collections: { tasks: reminders } });
    return { db, tasks: db.collection('tasks') };
  };
  const nearest = {
    selector: { assignee_id: 7, reminder_pending: 1 },
    sort: [{ remind_at: 'asc' as const }],
    limit: 1,
  };

  it('keeps a field with a column, and the index that reads it', async () => {
    const { db, tasks } = await openReminders();
    await tasks.bulkUpsert([
      { id: 1, assignee_id: 7, remind_at: 300, title: 'a' },
      { id: 2, assignee_id: 7, remind_at: 100, title: 'b' },
      { id: 3, assignee_id: 7, remind_at: 200, title: 'c' },
    ]);
    await tasks.patch(1, { reminder_pending: 1 });
    await tasks.patch(3, { reminder_pending: 1 });
    const live = tasks.live(nearest);
    const stop = live.subscribe(() => undefined);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(live.getSnapshot().map((d) => d.id)).toEqual([3]);

    // Written again whole, without the flag: it stays, and the index follows the new `remind_at`.
    await tasks.bulkUpsert(
      [
        { id: 1, assignee_id: 7, remind_at: 50, title: 'a2' },
        { id: 2, assignee_id: 7, remind_at: 100, title: 'b2' },
        { id: 3, assignee_id: 7, remind_at: 200, title: 'c2' },
      ],
      { keepFields: ['reminder_pending'] }
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(await tasks.get(1)).toMatchObject({ title: 'a2', reminder_pending: 1 });
    expect(await tasks.get(2)).not.toHaveProperty('reminder_pending');
    expect((await tasks.find(nearest)).map((d) => d.id)).toEqual([1]);
    expect(live.getSnapshot().map((d) => d.id)).toEqual([1]);

    // The incoming document wins when it has the field, null included.
    await tasks.upsert(
      { id: 1, assignee_id: 7, remind_at: 50, title: 'a3', reminder_pending: 0 },
      { keepFields: ['reminder_pending'] }
    );
    await tasks.upsert(
      { id: 3, assignee_id: 7, remind_at: 200, title: 'c3', reminder_pending: null as any },
      {
        keepFields: ['reminder_pending'],
      }
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect((await tasks.find(nearest)).map((d) => d.id)).toEqual([]);
    expect(live.getSnapshot()).toEqual([]);

    // The column and the document never disagree.
    expect(
      await db.sql`SELECT id FROM tasks WHERE reminder_pending IS NOT json_extract(_data, '$.reminder_pending')`
    ).toEqual([]);
    stop();
  });

  it('keeps an array index with its field', async () => {
    const { tasks } = await openReminders();
    await tasks.upsert({ id: 1, assignee_id: 7, remind_at: 10, title: 'a', label_ids: [9] });
    const byLabel = {
      selector: { label_ids: 9 },
      sort: [{ assignee_id: 'asc' as const }, { remind_at: 'asc' as const }],
    };

    await tasks.upsert({ id: 1, assignee_id: 8, remind_at: 20, title: 'a2' }, { keepFields: ['label_ids'] });
    expect(await tasks.find(byLabel)).toEqual([expect.objectContaining({ id: 1, assignee_id: 8, label_ids: [9] })]);

    await tasks.upsert(
      { id: 1, assignee_id: 8, remind_at: 20, title: 'a3', label_ids: [4] },
      { keepFields: ['label_ids'] }
    );
    expect(await tasks.find(byLabel)).toEqual([]);
    expect((await tasks.find({ selector: { label_ids: 4 } })).map((d) => d.id)).toEqual([1]);
  });

  it('with ifChanged, compares the document with a kept column', async () => {
    const { tasks } = await openReminders();
    await tasks.upsert({ id: 1, assignee_id: 7, remind_at: 10, title: 'a' });
    await tasks.patch(1, { reminder_pending: 1 });
    const options = { keepFields: ['reminder_pending'], ifChanged: true };
    expect(await tasks.upsert({ id: 1, assignee_id: 7, remind_at: 10, title: 'a' }, options)).toBe(false);
    expect(await tasks.upsert({ id: 1, assignee_id: 7, remind_at: 10, title: 'b' }, options)).toBe(true);
    expect((await tasks.find(nearest)).map((d) => d.id)).toEqual([1]);
  });

  it('keeps the columns of the fixture tasks too', async () => {
    const { tasks } = await open();
    const { priority: _priority, status: _status, ...task } = makeTask(5, rng(5));
    await tasks.upsert({ ...task, priority: 2, status: 'review' });
    await tasks.upsert(task as Task, { keepFields: ['priority', 'status'] });
    expect(await tasks.get(5)).toMatchObject({ priority: 2, status: 'review' });
    expect(
      (await tasks.find({ selector: { project_id: task.project_id, status: 'review' } })).map((d) => d.id)
    ).toEqual([5]);
  });

  it('refuses a field SQL alone cannot carry over', async () => {
    const { tasks } = await open();
    for (const field of ['id', 'assignee.id']) {
      await expect(tasks.upsert(makeTask(5, rng(5)), { keepFields: [field] })).rejects.toThrow(/cannot keep/);
    }
    // A computed column without deps may read any field; one with deps reads those.
    const db = await createDatabase({ driver: new NodeSqliteDriver(), collections });
    const contact = { id: 1, name: 'Ann', visits: 1, tags: [] };
    for (const field of ['name', 'name_key']) {
      await expect(db.collection('contacts').upsert(contact, { keepFields: [field] })).rejects.toThrow(/cannot keep/);
    }
    const searched = defineCollection({
      fields: { id: t.int(), title: t.string(), done: t.int() },
      primaryKey: 'id',
      indexes: [['done']],
      search: { title: 1 },
    });
    const withSearch = await createDatabase({ driver: new NodeSqliteDriver(), collections: { notes: searched } });
    const notes = withSearch.collection('notes');
    await expect(notes.upsert({ id: 1, title: 'x', done: 0 }, { keepFields: ['title'] })).rejects.toThrow(
      /search text reads it/
    );
    expect(await notes.upsert({ id: 1, title: 'x', done: 0 }, { keepFields: ['done'] })).toBe(true);
  });
});

describe('live queries', () => {
  const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

  it.each([1234, 99, 7, 2026, 31337])('stays equal to the query result under random writes (seed %i)', async (seed) => {
    const { db, tasks } = await open();
    const random = rng(seed);
    await tasks.bulkUpsert(Array.from({ length: 300 }, (_, i) => makeTask(i + 1, random)));
    const queries: Query<Task>[] = [
      { selector: { project_id: 1, archived: { $eq: false } }, sort: byActivity, limit: 20 },
      { selector: { project_id: 2, unread: { $ne: true } }, sort: [{ updated_at: 'asc' }], limit: 15 },
      { selector: { project_id: 1, labels: { $or: [{ 'labels.id': 3 }] } }, sort: byActivity },
      { selector: { project_id: 2 }, sort: byActivity, limit: 10, skip: 5 },
      { selector: { project_id: 1 }, sort: byActivity, limit: 10, startAfter: [1_700_000_200_000, 150] },
      { selector: { project_id: 2 }, sort: [{ priority: 'asc' }, { updated_at: 'desc' }], limit: 12 },
    ];
    const latest: Task[][] = queries.map(() => []);
    const stops = queries.map((q, i) => tasks.live(q).subscribe((docs) => (latest[i] = docs)));
    await flush();

    for (let round = 0; round < 60; round++) {
      const writes: Promise<unknown>[] = [];
      for (let n = 0; n < 8; n++) {
        const id = 1 + Math.floor(random() * 320);
        const action = random();
        if (action < 0.45) {
          const updatedAt = 1_700_000_000_000 + Math.floor(random() * 800) * 1000;
          writes.push(tasks.patch(id, { updated_at: updatedAt, unread: true }));
        } else if (action < 0.65) writes.push(tasks.patch(id, { archived: random() < 0.5, unread: false }));
        else if (action < 0.85) writes.push(tasks.upsert(makeTask(id, random)));
        else if (action < 0.95) writes.push(tasks.remove(id));
        else
          writes.push(tasks.update({ selector: { project_id: 2, priority: 1 } }, { $set: { unread: random() < 0.5 } }));
      }
      await Promise.all(writes);
      await flush();
      await flush();
      for (let i = 0; i < queries.length; i++) {
        expect({ query: i, round, rows: ids(latest[i]) }).toEqual({
          query: i,
          round,
          rows: ids(await tasks.find(queries[i])),
        });
      }
    }
    stops.forEach((stop) => stop());
    // This workload is deliberately heavy on removals, archiving and an offset query, which all
    // need a re-run, so only check the fast path was taken at all. The bench has the real ratio.
    expect(db.stats.fastPath).toBeGreaterThan(0);
    expect(db.stats.liveQueries).toBe(0);
  });

  it('keeps unchanged rows as the same objects and emits once per transaction', async () => {
    const { tasks } = await open();
    const random = rng(5);
    await tasks.bulkUpsert(
      Array.from({ length: 30 }, (_, i) => ({ ...makeTask(i + 1, random), project_id: 1, archived: false }))
    );
    const emissions: Task[][] = [];
    const live = tasks.live({ selector: { project_id: 1, archived: { $eq: false } }, sort: byActivity, limit: 10 });
    expect(live.getState()).toEqual({ docs: [], status: 'loading' });
    const stop = live.subscribe((docs) => emissions.push(docs));
    await flush();
    const first = emissions[emissions.length - 1];
    expect(live.getSnapshot()).toBe(first);
    expect(live.getState().status).toBe('ready');
    const target = first[5];
    // Ten writes in one tick share one transaction, so the query answers once.
    await Promise.all(Array.from({ length: 10 }, (_, i) => tasks.patch(target.id, { title: `Renamed ${i}` })));
    await flush();
    expect(emissions.length).toBe(2);
    const second = emissions[1];
    expect(second[5].title).toBe('Renamed 9');
    expect(second[5]).not.toBe(target);
    second.forEach((doc, i) => {
      if (i !== 5) expect(doc).toBe(first[i]);
    });
    // A second subscriber shares the query and starts from the current result.
    const late: Task[][] = [];
    const stopLate = live.subscribe((docs) => late.push(docs));
    expect(late).toEqual([second]);
    stop();
    await tasks.patch(target.id, { title: 'Again' });
    await flush();
    expect(late).toHaveLength(2);
    expect(emissions).toHaveLength(2);
    stopLate();
    expect(live.getSnapshot()).toEqual([]);
  });

  it('throttles emissions without losing the last result', async () => {
    const { tasks } = await open();
    const emissions: Task[][] = [];
    const stop = tasks
      .live({ selector: { project_id: 1 }, sort: byActivity }, { throttleMs: 40 })
      .subscribe((docs) => emissions.push(docs));
    await flush();
    const random = rng(11);
    for (let i = 0; i < 10; i++) await tasks.upsert({ ...makeTask(i * 2 + 2, random), project_id: 1 });
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(emissions.length).toBeLessThan(6);
    expect(emissions[emissions.length - 1]).toHaveLength(10);
    stop();
  });

  it('works with its methods passed on their own, as useSyncExternalStore does', async () => {
    const { tasks } = await open();
    await tasks.upsert({ ...makeTask(1, rng(3)), project_id: 1 });
    const { subscribe, getSnapshot } = tasks.live({ selector: { project_id: 1 } });
    let calls = 0;
    const stop = subscribe(() => calls++);
    await flush();
    expect(calls).toBeGreaterThan(0);
    expect(getSnapshot()).toHaveLength(1);
    stop();
  });
});
