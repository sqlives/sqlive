import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, expectTypeOf, it } from 'vitest';
import { createDatabase, defineCollection, t } from '../src';
import type {
  Collection,
  DocOf,
  ExecuteOptions,
  SharedChanges,
  SqlDriver,
  SqlRow,
  SqlStatement,
  TableChange,
} from '../src';
import { NodeSqliteDriver } from '../src/node';

/** Records the statements that read a table, and can hold their answers back. */
class RecordingDriver extends NodeSqliteDriver {
  sql: string[] = [];
  /** While set, a read of `label_docs` answers only once this resolves, with what it read before. */
  gate?: Promise<void>;
  override async execute(statements: SqlStatement[], options?: ExecuteOptions): Promise<SqlRow[][]> {
    this.sql.push(...statements.map((s) => s.sql));
    const result = await super.execute(statements, options);
    if (this.gate && statements.some((s) => /FROM "label_docs" WHERE/.test(s.sql))) await this.gate;
    return result;
  }
  readsOf(table: string) {
    return this.sql.filter((sql) => sql.startsWith('SELECT') && sql.includes(`FROM "${table}" WHERE`)).length;
  }
}

const labelFields = { id: t.int(), name: t.string(), archived: t.boolean() };

/** Labels read from SQLite on demand. */
const label_docs = defineCollection({ fields: labelFields, primaryKey: 'id' });
/** The same, held in memory. */
const label_mem = defineCollection({ fields: labelFields, primaryKey: 'id', cache: 'memory' });
const users = defineCollection({
  fields: { id: t.string(), name: t.string() },
  primaryKey: 'id',
  cache: 'memory',
});

const taskFields = {
  id: t.int(),
  at: t.int(),
  title: t.string(),
  label_ids: t.array(t.int()),
  owner_id: t.string().nullable(),
};

/** A shape of their own for labels and users, as views make them. Counted, to see each runs once. */
type Tag = { tag: string };
const viewCalls = { tag: 0 };
const toTag = (label: { name: string }): Tag => {
  viewCalls.tag++;
  return { tag: label.name };
};
const toPerson = (user: { id: string; name: string }) => ({ who: user.name, ref: user.id });

const tasks = defineCollection({
  fields: {
    ...taskFields,
    // Keys a function works out, stored in a column only: reads compute them again.
    first_label: t.computed(t.int(), (doc: { label_ids?: number[] }) => doc.label_ids?.[0] ?? 0),
  },
  primaryKey: 'id',
  indexes: [['at'], { path: 'label_ids', multi: true, orderBy: ['at'] }],
  relations: {
    labels: { from: 'label_docs', by: 'label_ids', many: true, match: { archived: false } },
    labelsInMemory: { from: 'label_mem', by: 'label_ids', many: true, match: { archived: false } },
    allLabels: { from: 'label_docs', by: 'label_ids', many: true },
    firstLabel: { from: 'label_docs', by: 'first_label' },
    owner: { from: 'users', by: 'owner_id' },
    tags: { from: 'label_mem', by: 'label_ids', many: true, match: { archived: false }, view: toTag },
    tagsFromSql: { from: 'label_docs', by: 'label_ids', many: true, match: { archived: false }, view: toTag },
    firstTag: { from: 'label_mem', by: 'first_label', view: toTag },
    ownerView: { from: 'users', by: 'owner_id', view: toPerson },
  },
});

const collections = { tasks, label_docs, label_mem, users };

const LABELS = [
  { id: 1, name: 'bug', archived: false },
  { id: 2, name: 'docs', archived: false },
  { id: 3, name: 'old', archived: true },
];

const open = async () => {
  const driver = new RecordingDriver();
  const db = await createDatabase({ driver, collections });
  await db.batch((tx) => {
    tx.collection('label_docs').bulkUpsert(LABELS);
    tx.collection('label_mem').bulkUpsert(LABELS);
    tx.collection('users').bulkUpsert([
      { id: 'u1', name: 'Ann' },
      { id: 'u2', name: 'Bo' },
    ]);
    tx.collection('tasks').bulkUpsert([
      { id: 1, at: 1, title: 'one', label_ids: [2, 1], owner_id: 'u1' },
      { id: 2, at: 2, title: 'two', label_ids: [1, 3, 9], owner_id: null },
      { id: 3, at: 3, title: 'three', label_ids: [], owner_id: 'u9' },
    ]);
  });
  driver.sql = [];
  return { db, driver, tasks: db.collection('tasks') };
};

const names = (docs: { name: string }[]) => docs.map((d) => d.name);

/** Collects what a live query delivers. */
const watch = <T>(live: { subscribe: (fn: (docs: T[]) => void, onError?: (e: unknown) => void) => () => void }) => {
  const seen: T[][] = [];
  const errors: unknown[] = [];
  const stop = live.subscribe(
    (docs) => seen.push(docs),
    (err) => errors.push(err)
  );
  return { seen, errors, stop, last: () => seen.at(-1)! };
};

const settle = () => new Promise((resolve) => setTimeout(resolve, 10));

describe('populate on reads', () => {
  it('attaches each relation, in the order of the keys, leaving out what is missing or filtered', async () => {
    const { tasks } = await open();
    const docs = await tasks.find(
      { sort: [{ at: 'asc' }] },
      { populate: ['labels', 'allLabels', 'owner', 'labelsInMemory'] }
    );
    expect(docs.map((d) => names(d.labels))).toEqual([['docs', 'bug'], ['bug'], []]);
    expect(docs.map((d) => names(d.labelsInMemory))).toEqual([['docs', 'bug'], ['bug'], []]);
    // No `match`: the archived label stays; key 9 has no document.
    expect(names(docs[1].allLabels)).toEqual(['bug', 'old']);
    expect(docs.map((d) => d.owner?.name ?? null)).toEqual(['Ann', null, null]);
  });

  it('reads each relation once for all the documents, and not at all from memory', async () => {
    const { tasks, driver } = await open();
    await tasks.find({}, { populate: ['labels', 'owner', 'labelsInMemory'] });
    expect(driver.readsOf('label_docs')).toBe(1);
    expect(driver.readsOf('label_mem')).toBe(0);
    expect(driver.readsOf('users')).toBe(0);
  });

  it('works for get, findOne and findByIds, and attaches nothing without populate', async () => {
    const { tasks } = await open();
    expect(names((await tasks.get(1, { populate: ['labels'] }))!.labels)).toEqual(['docs', 'bug']);
    expect((await tasks.findOne({ selector: { id: 2 } }, { populate: ['owner'] }))!.owner).toBeNull();
    const byIds = await tasks.findByIds([1, 3], { populate: ['owner'] });
    expect(byIds.map((d) => d.owner?.name ?? null)).toEqual(['Ann', null]);
    expect(await tasks.get(1)).not.toHaveProperty('labels');
  });

  it('follows a computed key that is not stored in the document', async () => {
    const { tasks } = await open();
    const docs = await tasks.find({ sort: [{ at: 'asc' }] }, { populate: ['firstLabel'] });
    expect(docs.map((d) => d.firstLabel?.name ?? null)).toEqual(['docs', 'bug', null]);
  });

  it('rejects a relation the schema does not declare', async () => {
    const { tasks } = await open();
    await expect(tasks.find({}, { populate: ['nope' as any] })).rejects.toThrow(/has no relation nope/);
    await expect(tasks.find({}, { populate: [{ path: 'nope' as any }] })).rejects.toThrow(/has no relation nope/);
  });
});

describe('views', () => {
  it('attaches the view of each document, the match testing the document itself', async () => {
    const { tasks } = await open();
    const docs = await tasks.find(
      { sort: [{ at: 'asc' }] },
      { populate: ['tags', 'tagsFromSql', 'firstTag', 'ownerView'] }
    );
    // `archived` is not in the view, yet the archived label is left out.
    expect(docs.map((d) => d.tags)).toEqual([[{ tag: 'docs' }, { tag: 'bug' }], [{ tag: 'bug' }], []]);
    expect(docs.map((d) => d.tagsFromSql)).toEqual(docs.map((d) => d.tags));
    expect(docs.map((d) => d.firstTag)).toEqual([{ tag: 'docs' }, { tag: 'bug' }, null]);
    expect(docs.map((d) => d.ownerView)).toEqual([{ who: 'Ann', ref: 'u1' }, null, null]);
  });

  it('makes one view per document, shared by the rows and the relations that use the function', async () => {
    const { tasks } = await open();
    const before = viewCalls.tag;
    const docs = await tasks.find({ sort: [{ at: 'asc' }] }, { populate: ['tags', 'firstTag'] });
    // Labels 1 and 2, held in memory: two views for four places.
    expect(viewCalls.tag - before).toBe(2);
    expect(docs[0].tags[1]).toBe(docs[1].tags[0]);
    expect(docs[1].firstTag).toBe(docs[1].tags[0]);
    const again = await tasks.find({ sort: [{ at: 'asc' }] }, { populate: ['tags'] });
    expect(again[0].tags[0]).toBe(docs[0].tags[0]);
    expect(viewCalls.tag - before).toBe(2);
  });

  it('narrows with a match on the document, not its view', async () => {
    const { tasks } = await open();
    const docs = await tasks.find({ sort: [{ at: 'asc' }] }, { populate: [{ path: 'tags', match: { name: 'bug' } }] });
    expect(docs.map((d) => d.tags)).toEqual([[{ tag: 'bug' }], [{ tag: 'bug' }], []]);
  });

  it.each([
    ['held in memory', 'tags', 'label_mem'],
    ['read from SQLite', 'tagsFromSql', 'label_docs'],
  ] as const)('keeps views and rows a commit did not reach, from labels %s', async (_, relation, source) => {
    const { db, tasks } = await open();
    const live = watch<any>(tasks.live({ sort: [{ at: 'asc' }] }, { populate: [relation] }));
    await settle();
    const before = live.last();
    await db.collection(source).patch(2, { name: 'guide' });
    await settle();
    const after = live.last();
    expect(after.map((d: any) => d[relation])).toEqual([[{ tag: 'guide' }, { tag: 'bug' }], [{ tag: 'bug' }], []]);
    expect(after[0]).not.toBe(before[0]);
    // Label 1 was not replaced: the same view, in the changed row and in the row left alone.
    expect(after[0][relation][1]).toBe(before[0][relation][1]);
    expect(after[1]).toBe(before[1]);
    live.stop();
  });

  it.each([
    ['held in memory', 'labelsInMemory', 'label_mem'],
    ['read from SQLite', 'labels', 'label_docs'],
  ] as const)('runs no query again for labels %s written unchanged with ifChanged', async (_, relation, source) => {
    const { db, tasks } = await open();
    const live = watch<any>(tasks.live({ sort: [{ at: 'asc' }] }, { populate: [relation] }));
    await settle();
    const emitted = live.seen.length;
    expect(await db.collection(source).bulkUpsert(LABELS, { ifChanged: true })).toBe(0);
    await settle();
    expect(live.seen.length).toBe(emitted);
    // A changed one is written, and the query runs again with it.
    expect(
      await db.collection(source).bulkUpsert([{ ...LABELS[1], name: 'guide' }, LABELS[0]], { ifChanged: true })
    ).toBe(1);
    await settle();
    expect(live.last()[0][relation].map((label: any) => label.name)).toEqual(['guide', 'bug']);
    expect(await db.collection(source).get(2)).toEqual({ id: 2, name: 'guide', archived: false });
    live.stop();
  });
});

describe('populate on search', () => {
  const notes = defineCollection({
    fields: { id: t.int(), task_id: t.int(), owner_id: t.string(), text: t.string() },
    primaryKey: 'id',
    search: { text: 1 },
    relations: {
      owner: { from: 'users', by: 'owner_id' },
      ownerView: { from: 'users', by: 'owner_id', view: toPerson },
    },
  });

  const openNotes = async () => {
    const db = await createDatabase({ driver: new NodeSqliteDriver(), collections: { ...collections, notes } });
    await db.batch((tx) => {
      tx.collection('users').bulkUpsert([
        { id: 'u1', name: 'Ann' },
        { id: 'u2', name: 'Bo' },
      ]);
      tx.collection('notes').bulkUpsert([
        { id: 1, task_id: 1, owner_id: 'u1', text: 'report draft' },
        { id: 2, task_id: 1, owner_id: 'u2', text: 'report review' },
        { id: 3, task_id: 2, owner_id: 'u9', text: 'report sent' },
        { id: 4, task_id: 2, owner_id: 'u1', text: 'lunch' },
      ]);
    });
    return db.collection('notes');
  };

  it('attaches relations to each hit, views included', async () => {
    const notes = await openNotes();
    const hits = await notes.search('report', { order: [{ id: 'asc' }], populate: ['owner', 'ownerView'] });
    expect(hits.map((hit) => hit.doc.owner?.name ?? null)).toEqual(['Ann', 'Bo', null]);
    expect(hits.map((hit) => hit.doc.ownerView)).toEqual([{ who: 'Ann', ref: 'u1' }, { who: 'Bo', ref: 'u2' }, null]);
    expect(hits[0].ranges.text).toBeDefined();
  });

  it('attaches them to the best match of each group', async () => {
    const notes = await openNotes();
    const hits = await notes.search('report', { groupBy: 'task_id', order: [{ id: 'desc' }], populate: ['owner'] });
    expect(hits.map((hit) => [hit.group, hit.count, hit.doc.id, hit.doc.owner?.name ?? null])).toEqual([
      [2, 1, 3, null],
      [1, 2, 2, 'Bo'],
    ]);
  });

  it('attaches nothing without populate, and refuses a relation the schema does not declare', async () => {
    const notes = await openNotes();
    const [hit] = await notes.search('draft');
    expect(hit.doc).not.toHaveProperty('owner');
    await expect(notes.search('draft', { populate: ['nope' as any] })).rejects.toThrow(/has no relation nope/);
  });

  it('types the hits as populated documents', async () => {
    const notes = await openNotes();
    const hits = await notes.search('report', { populate: ['owner', 'ownerView'] });
    expectTypeOf(hits[0].doc.owner).toEqualTypeOf<DocOf<typeof users> | null>();
    expectTypeOf(hits[0].doc.ownerView).toEqualTypeOf<{ who: string; ref: string } | null>();
    const plain = await notes.search('report');
    expectTypeOf(plain[0].doc).not.toHaveProperty('owner');
  });
});

describe('populate on documents given', () => {
  it('attaches relations to copies, leaving the documents given as they are', async () => {
    const { tasks, driver } = await open();
    const given = [{ id: 7, at: 7, title: 'seven', label_ids: [1, 2], owner_id: 'u2', first_label: 1 }];
    const [shown] = await tasks.populate(given, { populate: ['labels', 'ownerView'] });
    expect(names(shown.labels)).toEqual(['bug', 'docs']);
    expect(shown.ownerView).toEqual({ who: 'Bo', ref: 'u2' });
    expect(shown.title).toBe('seven');
    expect(given[0]).not.toHaveProperty('labels');
    expect(shown).not.toBe(given[0]);
    // The task itself is not read, nor stored.
    expect(driver.readsOf('tasks')).toBe(0);
    expect(await tasks.get(7)).toBeNull();
  });

  it('attaches nothing without populate', async () => {
    const { tasks } = await open();
    const docs = await tasks.find({});
    const copies = await tasks.populate(docs, {});
    expect(copies).toEqual(docs);
    expect(copies[0]).not.toBe(docs[0]);
  });
});

describe('populate with a match', () => {
  it('attaches only what also matches, on top of the schema match', async () => {
    const { tasks } = await open();
    const docs = await tasks.find(
      { sort: [{ at: 'asc' }] },
      {
        populate: [
          { path: 'labels', match: { name: { $ne: 'docs' } } },
          { path: 'allLabels', match: { archived: true } },
          { path: 'labelsInMemory', match: { name: 'docs' } },
        ],
      }
    );
    expect(docs.map((d) => names(d.labels))).toEqual([['bug'], ['bug'], []]);
    // The schema match (archived: false) still applies: nothing matches both.
    const both = await tasks.find({}, { populate: [{ path: 'labels', match: { archived: true } }] });
    expect(both.map((d) => d.labels)).toEqual([[], [], []]);
    expect(docs.map((d) => names(d.allLabels))).toEqual([[], ['old'], []]);
    expect(docs.map((d) => names(d.labelsInMemory))).toEqual([['docs'], [], []]);
    // The documents read are not filtered.
    expect(docs.map((d) => d.title)).toEqual(['one', 'two', 'three']);
  });

  it('reads a single relation that does not match as null', async () => {
    const { tasks } = await open();
    const docs = await tasks.find({ sort: [{ at: 'asc' }] }, { populate: [{ path: 'owner', match: { name: 'Bo' } }] });
    expect(docs.map((d) => d.owner)).toEqual([null, null, null]);
    const ann = await tasks.get(1, { populate: [{ path: 'owner', match: { name: 'Ann' } }] });
    expect(ann!.owner?.name).toBe('Ann');
  });

  it('takes a name twice, but not a match and the name again', async () => {
    const { tasks } = await open();
    const docs = await tasks.find({}, { populate: ['owner', 'owner', { path: 'labels' }] });
    expect(docs[0].owner?.name).toBe('Ann');
    await expect(tasks.find({}, { populate: ['labels', { path: 'labels', match: { name: 'bug' } }] })).rejects.toThrow(
      /relation labels more than once/
    );
  });

  it('keeps the match on a live query as the labels change', async () => {
    const { db, tasks } = await open();
    const live = watch<any>(
      tasks.live({ sort: [{ at: 'asc' }] }, { populate: [{ path: 'labels', match: { name: { $ne: 'docs' } } }] })
    );
    await settle();
    expect(live.last().map((d: any) => names(d.labels))).toEqual([['bug'], ['bug'], []]);
    await db.collection('label_docs').patch(1, { name: 'docs' });
    await db.collection('label_docs').patch(2, { name: 'guide' });
    await settle();
    expect(live.last().map((d: any) => names(d.labels))).toEqual([['guide'], [], []]);
    live.stop();
  });
});

describe('writes and relations', () => {
  it('stores a populated document without its relations', async () => {
    const { tasks, driver } = await open();
    const doc = (await tasks.get(1, { populate: ['labels', 'owner'] }))!;
    await tasks.upsert({ ...doc, title: 'edited' });
    const [[row]] = await driver.execute([{ sql: 'SELECT _data FROM tasks WHERE id = 1' }]);
    expect(Object.keys(JSON.parse(row._data)).sort()).toEqual(['at', 'id', 'label_ids', 'owner_id', 'title']);
  });

  it('ignores a relation in a patch and refuses it in an update', async () => {
    const { tasks } = await open();
    await tasks.patch(1, { title: 'x', labels: [] } as any);
    expect(await tasks.get(1)).not.toHaveProperty('labels');
    await expect(tasks.update({ selector: { id: 1 } }, { $set: { labels: [] } as any })).rejects.toThrow(
      /it is a relation/
    );
  });
});

describe('memory cache', () => {
  it('reads synchronously and follows every commit', async () => {
    const { db } = await open();
    const users = db.collection('users');
    expect(users.cached('u1')?.name).toBe('Ann');
    expect(users.cached('nobody')).toBeNull();
    await users.upsert({ id: 'u3', name: 'Cy' });
    await users.patch('u1', { name: 'Anna' });
    await users.remove('u2');
    expect(users.cached('u1')?.name).toBe('Anna');
    expect(users.cached('u2')).toBeNull();
    expect(names(users.cachedAll()).sort()).toEqual(['Anna', 'Cy']);
    expect(() => db.collection('tasks').cached(1)).toThrow(/cache: 'memory'/);
  });

  it('loads what is stored when the database opens', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sqlive-relations-'));
    try {
      const filename = join(dir, 'db.sqlite');
      const first = await createDatabase({ driver: new NodeSqliteDriver({ filename }), collections });
      await first.collection('users').upsert({ id: 'u1', name: 'Ann' });
      await first.close();
      const again = await createDatabase({ driver: new NodeSqliteDriver({ filename }), collections });
      expect(again.collection('users').cached('u1')?.name).toBe('Ann');
      await again.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe.each([
  ['read from SQLite', 'labels', 'label_docs'],
  ['held in memory', 'labelsInMemory', 'label_mem'],
] as const)('live populate, labels %s', (_, relation, source) => {
  const openLive = async () => {
    const opened = await open();
    const live = watch<any>(opened.tasks.live({ sort: [{ at: 'asc' }] }, { populate: [relation, 'owner'] }));
    await settle();
    return { ...opened, live, labelsOf: (docs: any[]) => docs.map((d) => names(d[relation])) };
  };

  it('gives new objects only to the rows a changed label reaches', async () => {
    const { db, live, labelsOf } = await openLive();
    const before = live.last();
    expect(labelsOf(before)).toEqual([['docs', 'bug'], ['bug'], []]);
    await db.collection(source).patch(2, { name: 'guide' });
    await settle();
    expect(live.seen).toHaveLength(2);
    const after = live.last();
    expect(labelsOf(after)).toEqual([['guide', 'bug'], ['bug'], []]);
    expect(after[0]).not.toBe(before[0]);
    expect(after[1]).toBe(before[1]);
    expect(after[2]).toBe(before[2]);
  });

  it('delivers nothing for a change to a label no row shows', async () => {
    const { db, live } = await openLive();
    await db.collection(source).upsert({ id: 50, name: 'unused', archived: false });
    await settle();
    expect(live.seen).toHaveLength(1);
  });

  it('attaches a label that arrives after the row referring to it', async () => {
    const { db, live, labelsOf } = await openLive();
    await db.collection(source).upsert({ id: 9, name: 'late', archived: false });
    await settle();
    expect(labelsOf(live.last())[1]).toEqual(['bug', 'late']);
  });

  it('drops a label that stops matching, or is removed', async () => {
    const { db, live, labelsOf } = await openLive();
    await db.collection(source).patch(1, { archived: true });
    await settle();
    expect(labelsOf(live.last())).toEqual([['docs'], [], []]);
    await db.collection(source).remove(2);
    await settle();
    expect(labelsOf(live.last())).toEqual([[], [], []]);
  });

  it('delivers a commit that changes rows and labels once, already right', async () => {
    const { db, live, labelsOf } = await openLive();
    await db.batch((tx) => {
      // Listed first, so its live queries hear of the commit before the labels' watchers do.
      tx.collection('tasks').patch(1, { label_ids: [2] });
      tx.collection(source).patch(2, { name: 'guide' });
    });
    await settle();
    expect(live.seen).toHaveLength(2);
    expect(labelsOf(live.last())[0]).toEqual(['guide']);
  });

  it('follows rows that come and go', async () => {
    const { tasks, live, labelsOf } = await openLive();
    await tasks.upsert({ id: 4, at: 4, title: 'four', label_ids: [3, 2], owner_id: 'u2' });
    await settle();
    expect(labelsOf(live.last())[3]).toEqual(['docs']);
    expect(live.last()[3].owner.name).toBe('Bo');
    await tasks.remove(1);
    await settle();
    expect(live.last().map((d: any) => d.id)).toEqual([2, 3, 4]);
  });

  it('stops watching the labels once unsubscribed', async () => {
    const { db, live } = await openLive();
    live.stop();
    await db.collection(source).patch(2, { name: 'guide' });
    await settle();
    expect(live.seen).toHaveLength(1);
  });
});

describe('live populate from SQLite', () => {
  it('reads only the keys it has not read yet, and forgets keys no row refers to', async () => {
    const { tasks, driver } = await open();
    const live = watch<any>(tasks.live({ sort: [{ at: 'asc' }] }, { populate: ['labels'] }));
    await settle();
    expect(driver.readsOf('label_docs')).toBe(1);
    // Labels 1 and 2 are known: nothing to read.
    await tasks.upsert({ id: 4, at: 4, title: 'four', label_ids: [1, 2], owner_id: null });
    await settle();
    expect(driver.readsOf('label_docs')).toBe(1);
    await tasks.patch(4, { label_ids: [1, 2, 7] });
    await settle();
    expect(driver.readsOf('label_docs')).toBe(2);
    const read = driver.sql.filter((sql) => sql.includes('FROM "label_docs" WHERE'));
    expect(read.at(-1)).toMatch(/IN \(\?\)$/);
    // Every row that showed label 9 or 7 is gone: once they come back, they are read again.
    await tasks.removeByIds([2, 4]);
    await settle();
    await tasks.upsert({ id: 5, at: 5, title: 'five', label_ids: [9], owner_id: null });
    await settle();
    expect(driver.readsOf('label_docs')).toBe(3);
    live.stop();
  });

  it('keeps a commit made while a read is in flight over what the read saw', async () => {
    const { db, tasks, driver } = await open();
    let release!: () => void;
    driver.gate = new Promise<void>((resolve) => (release = resolve));
    const live = watch<any>(tasks.live({ sort: [{ at: 'asc' }] }, { populate: ['labels'] }));
    await settle();
    expect(live.seen).toHaveLength(0);
    driver.gate = undefined;
    await db.collection('label_docs').patch(2, { name: 'guide' });
    release();
    await settle();
    expect(names(live.last()[0].labels)).toEqual(['guide', 'bug']);
  });

  it('pages with a window', async () => {
    const { tasks } = await open();
    const window = tasks.window({ sort: [{ at: 'asc' }] }, { pageSize: 2, populate: ['owner'] });
    const states: any[] = [];
    const stop = window.subscribe((state) => states.push(state));
    await settle();
    expect(states.at(-1).rows.map((d: any) => d.owner?.name ?? null)).toEqual(['Ann', null]);
    stop();
  });
});

describe.each([
  ['read from SQLite', 'labels', 'label_docs'],
  ['held in memory', 'labelsInMemory', 'label_mem'],
] as const)('live populate with throttleMs, labels %s', (_, relation, source) => {
  const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  const openThrottled = async () => {
    const opened = await open();
    const live = watch<any>(opened.tasks.live({ sort: [{ at: 'asc' }] }, { populate: [relation], throttleMs: 150 }));
    await settle();
    return { ...opened, live, labelsOf: (docs: any[]) => docs.map((d) => names(d[relation])) };
  };

  it('holds label changes to the window, then delivers the last state once', async () => {
    const { db, live, labelsOf } = await openThrottled();
    for (const name of ['a', 'b', 'c']) await db.collection(source).patch(2, { name });
    await wait(30);
    expect(live.seen).toHaveLength(1);
    await wait(200);
    expect(live.seen).toHaveLength(2);
    expect(labelsOf(live.last())[0]).toEqual(['c', 'bug']);
  });

  it('delivers a row change and a label change of the same window together', async () => {
    const { db, tasks, live, labelsOf } = await openThrottled();
    await tasks.patch(1, { label_ids: [2] });
    await db.collection(source).patch(2, { name: 'guide' });
    await wait(250);
    expect(live.seen).toHaveLength(2);
    expect(labelsOf(live.last())[0]).toEqual(['guide']);
  });

  it('delivers nothing once stopped, even with a window pending', async () => {
    const { db, live } = await openThrottled();
    await db.collection(source).patch(2, { name: 'guide' });
    live.stop();
    await wait(250);
    expect(live.seen).toHaveLength(1);
  });
});

describe('live populate from SQLite, throttled', () => {
  it('reads the keys a burst of rows needs once, when the window ends', async () => {
    const { tasks, driver } = await open();
    const live = watch<any>(tasks.live({ sort: [{ at: 'asc' }] }, { populate: ['labels'], throttleMs: 150 }));
    await settle();
    const before = driver.readsOf('label_docs');
    for (let i = 0; i < 5; i++) {
      await tasks.upsert({ id: 10 + i, at: 10 + i, title: 'new', label_ids: [100 + i], owner_id: null });
    }
    expect(driver.readsOf('label_docs')).toBe(before);
    await new Promise((resolve) => setTimeout(resolve, 250));
    expect(driver.readsOf('label_docs')).toBe(before + 1);
    expect(live.seen).toHaveLength(2);
    live.stop();
  });
});

describe('schema checks', () => {
  const task = (relations: any, fields: any = taskFields) =>
    defineCollection({ fields, primaryKey: 'id' as never, relations });

  it('refuses a relation to an unknown collection', async () => {
    await expect(
      createDatabase({
        driver: new NodeSqliteDriver(),
        collections: { tasks: task({ labels: { from: 'nope', by: 'label_ids', many: true } }) },
      })
    ).rejects.toThrow(/unknown collection nope/);
  });

  it('refuses a by that is not a field, and a relation named like a field', async () => {
    await expect(
      createDatabase({
        driver: new NodeSqliteDriver(),
        collections: { label_docs, tasks: task({ labels: { from: 'label_docs', by: 'nope' } }) },
      })
    ).rejects.toThrow(/nope is not a field/);
    await expect(
      createDatabase({
        driver: new NodeSqliteDriver(),
        collections: { label_docs, tasks: task({ title: { from: 'label_docs', by: 'label_ids' } }) },
      })
    ).rejects.toThrow(/has the name of a field/);
  });

  it('refuses an option it does not know, naming match for where', async () => {
    const relation = { from: 'label_docs', by: 'label_ids', many: true };
    await expect(
      createDatabase({
        driver: new NodeSqliteDriver(),
        collections: { label_docs, tasks: task({ labels: { ...relation, where: { archived: false } } }) },
      })
    ).rejects.toThrow(/relation labels: unknown option where \(it is named match\)/);
    await expect(
      createDatabase({
        driver: new NodeSqliteDriver(),
        collections: { label_docs, tasks: task({ labels: { ...relation, ondelete: 'cascade' } }) },
      })
    ).rejects.toThrow(/unknown option ondelete$/);
  });

  it('refuses a view that is not a function', async () => {
    await expect(
      createDatabase({
        driver: new NodeSqliteDriver(),
        collections: { label_docs, tasks: task({ labels: { from: 'label_docs', by: 'label_ids', view: 'name' } }) },
      })
    ).rejects.toThrow(/relation labels: view must be a function/);
  });
});

/** Connections to one file, each told what the others commit: tabs, without a browser. */
class Bus {
  private readonly listeners = new Set<{ from: SharedNode; listener: (changes: TableChange[]) => void }>();
  send(from: SharedNode, changes: TableChange[]) {
    setTimeout(() => this.listeners.forEach((l) => l.from !== from && l.listener(changes)), 0);
  }
  add(from: SharedNode, listener: (changes: TableChange[]) => void) {
    const entry = { from, listener };
    this.listeners.add(entry);
    return () => void this.listeners.delete(entry);
  }
}

class SharedNode implements SqlDriver {
  readonly name = 'node:sqlite (shared)';
  private readonly inner: NodeSqliteDriver;
  readonly shared: SharedChanges;
  constructor(filename: string, bus: Bus) {
    this.inner = new NodeSqliteDriver({ filename });
    this.shared = {
      publish: (changes) =>
        // Like a tab that changed too many rows to list them.
        bus.send(this, this.manyKeys ? changes.map((c) => ({ ...c, keys: null })) : changes),
      subscribe: (listener) => bus.add(this, listener),
    };
  }
  manyKeys = false;
  execute(statements: SqlStatement[], options?: ExecuteOptions) {
    return this.inner.execute(statements, options);
  }
  close() {
    return this.inner.close();
  }
  destroy() {
    return this.inner.close();
  }
}

describe('relations across connections', () => {
  it.each([false, true])('follows labels another connection changes (keys unknown: %s)', async (manyKeys) => {
    const dir = mkdtempSync(join(tmpdir(), 'sqlive-relations-'));
    try {
      const filename = join(dir, 'db.sqlite');
      const bus = new Bus();
      const drivers = [new SharedNode(filename, bus), new SharedNode(filename, bus)];
      const a = await createDatabase({ driver: drivers[0], collections });
      const b = await createDatabase({ driver: drivers[1], collections });
      await a.batch((tx) => {
        tx.collection('label_docs').bulkUpsert(LABELS);
        tx.collection('label_mem').bulkUpsert(LABELS);
        tx.collection('tasks').upsert({ id: 1, at: 1, title: 'one', label_ids: [1, 2], owner_id: null });
      });
      await settle();
      const live = watch<any>(b.collection('tasks').live({}, { populate: ['labels', 'labelsInMemory'] }));
      await settle();
      expect(names(live.last()[0].labelsInMemory)).toEqual(['bug', 'docs']);
      drivers[0].manyKeys = manyKeys;
      await a.batch((tx) => {
        tx.collection('label_docs').patch(1, { name: 'defect' });
        tx.collection('label_mem').patch(1, { name: 'defect' });
      });
      await settle();
      await settle();
      expect(names(live.last()[0].labels)).toEqual(['defect', 'docs']);
      expect(names(live.last()[0].labelsInMemory)).toEqual(['defect', 'docs']);
      expect(b.collection('label_mem').cached(1)?.name).toBe('defect');
      live.stop();
      await a.close();
      await b.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('nested populate', () => {
  const users = defineCollection({
    fields: { id: t.int(), name: t.string(), manager_id: t.int() },
    primaryKey: 'id',
    relations: { manager: { from: 'users', by: 'manager_id' } },
  });
  /** The same users, held in memory. */
  const users_mem = defineCollection({
    fields: { id: t.int(), name: t.string(), manager_id: t.int() },
    primaryKey: 'id',
    cache: 'memory',
  });
  const taskSchema = {
    fields: { id: t.int(), title: t.string(), owner_id: t.int(), archived: t.boolean() },
    primaryKey: 'id',
    relations: {
      owner: { from: 'users', by: 'owner_id' },
      ownerInMemory: { from: 'users_mem', by: 'owner_id' },
      ownerView: { from: 'users', by: 'owner_id', view: (user: { name: string }) => ({ who: user.name }) },
    },
  } as const;
  const tasks = defineCollection(taskSchema);
  const tasks_mem = defineCollection({ ...taskSchema, cache: 'memory' });
  const commentsDef = defineCollection({
    fields: { id: t.int(), task_id: t.int(), task_ids: t.array(t.int()), text: t.string() },
    primaryKey: 'id',
    search: { text: 1 },
    relations: {
      task: { from: 'tasks', by: 'task_id' },
      taskInMemory: { from: 'tasks_mem', by: 'task_id' },
      tasks: { from: 'tasks', by: 'task_ids', many: true, match: { archived: false } },
      taskView: { from: 'tasks', by: 'task_id', view: (task: { title: string }) => task.title },
    },
  });

  /** Holds back reads of `users` while `gate` is set. */
  class GatedDriver extends NodeSqliteDriver {
    sql: string[] = [];
    gate?: Promise<void>;
    fail = false;
    override async execute(statements: SqlStatement[], options?: ExecuteOptions): Promise<SqlRow[][]> {
      this.sql.push(...statements.map((s) => s.sql));
      const ofUsers = statements.some((s) => /FROM "users" WHERE/.test(s.sql));
      if (ofUsers && this.fail) throw new Error('no users');
      const result = await super.execute(statements, options);
      if (ofUsers && this.gate) await this.gate;
      return result;
    }
    userReads = () => this.sql.filter((sql) => sql.startsWith('SELECT') && sql.includes('FROM "users" WHERE')).length;
  }

  const openComments = async () => {
    const driver = new GatedDriver();
    const db = await createDatabase({
      driver,
      collections: { users, users_mem, tasks, tasks_mem, comments: commentsDef },
    });
    const team = [
      { id: 1, name: 'Ann', manager_id: 2 },
      { id: 2, name: 'Bo', manager_id: 0 },
    ];
    const work = [
      { id: 1, title: 'one', owner_id: 1, archived: false },
      { id: 2, title: 'two', owner_id: 2, archived: false },
      { id: 3, title: 'three', owner_id: 9, archived: false },
      { id: 4, title: 'four', owner_id: 1, archived: true },
    ];
    await db.batch((tx) => {
      tx.collection('users').bulkUpsert(team);
      tx.collection('users_mem').bulkUpsert(team);
      tx.collection('tasks').bulkUpsert(work);
      tx.collection('tasks_mem').bulkUpsert(work);
      tx.collection('comments').bulkUpsert([
        { id: 1, task_id: 1, task_ids: [2, 4, 1], text: 'report' },
        { id: 2, task_id: 3, task_ids: [1], text: 'lunch' },
        { id: 3, task_id: 8, task_ids: [], text: 'gone' },
      ]);
    });
    driver.sql = [];
    return { db, driver, comments: db.collection('comments') };
  };
  const byId = { sort: [{ id: 'asc' as const }] };

  it('attaches relations of the attached documents, to any depth', async () => {
    const { comments } = await openComments();
    const docs = await comments.find(byId, {
      populate: [{ path: 'task', populate: [{ path: 'owner', populate: ['manager'] }, 'ownerInMemory'] }],
    });
    expect(docs[0].task!.title).toBe('one');
    expect(docs[0].task!.owner!.name).toBe('Ann');
    expect(docs[0].task!.owner!.manager!.name).toBe('Bo');
    expect(docs[0].task!.ownerInMemory!.name).toBe('Ann');
    expect(docs[1].task!.owner).toBeNull();
    expect(docs[2].task).toBeNull();
  });

  it('attaches them to each document of a many relation, with its matches, in one read', async () => {
    const { comments, driver } = await openComments();
    const docs = await comments.find(byId, {
      populate: [
        { path: 'tasks', match: { title: { $ne: 'x' } }, populate: [{ path: 'owner', match: { name: 'Ann' } }] },
      ],
    });
    // Task 4 is archived; Bo does not match.
    expect(docs.map((d) => d.tasks.map((task) => [task.id, task.owner?.name ?? null]))).toEqual([
      [
        [2, null],
        [1, 'Ann'],
      ],
      [[1, 'Ann']],
      [],
    ]);
    expect(driver.userReads()).toBe(1);
  });

  it('works for get, search and documents given, and stores nothing of it', async () => {
    const { db, comments } = await openComments();
    const populate = [{ path: 'task', populate: ['owner'] }] as const;
    const comment = (await comments.get(1, { populate }))!;
    expect(comment.task!.owner!.name).toBe('Ann');
    expect((await comments.search('report', { populate }))[0].doc.task!.owner!.name).toBe('Ann');
    const [given] = await comments.populate([{ id: 9, task_id: 2, task_ids: [], text: '' }], { populate });
    expect(given.task!.owner!.name).toBe('Bo');
    await comments.upsert(comment);
    expect(await comments.get(1)).not.toHaveProperty('task');
    expect(await db.collection('tasks').get(1)).not.toHaveProperty('owner');
  });

  it('leaves documents held in memory as they are', async () => {
    const { db, comments } = await openComments();
    const populate = [{ path: 'taskInMemory', populate: ['ownerInMemory'] }] as const;
    expect((await comments.get(1, { populate }))!.taskInMemory!.ownerInMemory!.name).toBe('Ann');
    const live = watch(comments.live(byId, { populate }));
    await settle();
    expect(live.last()[0].taskInMemory!.ownerInMemory!.name).toBe('Ann');
    expect(db.collection('tasks_mem').cached(1)).not.toHaveProperty('ownerInMemory');
    live.stop();
  });

  it('refuses an unknown relation, a relation with a view, and a name given again', async () => {
    const { comments } = await openComments();
    const find = (populate: any): Promise<any[]> => comments.find({}, { populate });
    await expect(find([{ path: 'task', populate: ['nope'] }])).rejects.toThrow(/tasks has no relation nope/);
    await expect(find([{ path: 'taskView', populate: ['owner'] }])).rejects.toThrow(/taskView has a view/);
    await expect(find(['task', { path: 'task', populate: ['owner'] }])).rejects.toThrow(/more than once/);
    // Nothing to attach in turn: as the name alone.
    expect((await find(['task', { path: 'task', populate: [] }]))[0].task.title).toBe('one');
  });

  describe.each([
    ['read from SQLite', 'task', 'tasks', 'owner', 'users'],
    ['held in memory', 'taskInMemory', 'tasks_mem', 'ownerInMemory', 'users_mem'],
  ] as const)('on a live query, %s', (_, task, tasksName, owner, usersName) => {
    // The names are unions here, which an entry's `path` does not take.
    const populate: any = [{ path: task, populate: [owner] }];
    const openLive = async () => {
      const opened = await openComments();
      const live = watch<any>(opened.comments.live(byId, { populate }));
      await settle();
      return { ...opened, live, owners: () => live.last().map((d) => d[task]?.[owner]?.name ?? null) };
    };

    it('does not follow a nested document, until the document it is attached to is written', async () => {
      const { db, live, owners } = await openLive();
      expect(live.seen).toHaveLength(1);
      expect(owners()).toEqual(['Ann', null, null]);
      const before = live.last();
      await db.collection(usersName).patch(1, { name: 'Anna' });
      // Stored only now: its task still reads without it.
      await db.collection(usersName).upsert({ id: 9, name: 'Cy', manager_id: 0 });
      await settle();
      expect(live.seen).toHaveLength(1);

      await db.collection(tasksName).patch(1, { title: 'edited' });
      await settle();
      expect(live.seen).toHaveLength(2);
      expect(live.last()[0][task].title).toBe('edited');
      expect(owners()).toEqual(['Anna', null, null]);
      expect(live.last()[1]).toBe(before[1]);
      live.stop();
    });

    it('keeps what a nested relation read when only the row changes, and reads again once restarted', async () => {
      const { db, comments, live, owners } = await openLive();
      await db.collection(usersName).patch(1, { name: 'Anna' });
      const attached = live.last()[0][task];
      await comments.patch(1, { text: 'changed' });
      await settle();
      expect(live.last()[0].text).toBe('changed');
      expect(live.last()[0][task]).toBe(attached);
      expect(owners()[0]).toBe('Ann');
      live.stop();
      const again = watch<any>(comments.live(byId, { populate }));
      await settle();
      expect(again.last()[0][task][owner].name).toBe('Anna');
      again.stop();
    });

    it('delivers a task that arrives, and one removed', async () => {
      const { db, live, owners } = await openLive();
      await db.collection(tasksName).upsert({ id: 8, title: 'late', owner_id: 2, archived: false });
      await settle();
      expect(owners()).toEqual(['Ann', null, 'Bo']);
      await db.collection(tasksName).remove(1);
      await settle();
      expect(live.last()[0][task]).toBeNull();
      live.stop();
    });
  });

  it('delivers the last state of a document replaced while its nested relations are read', async () => {
    const { db, driver, comments } = await openComments();
    let release!: () => void;
    driver.gate = new Promise<void>((resolve) => (release = resolve));
    const live = watch(comments.live(byId, { populate: [{ path: 'task', populate: ['owner'] }] }));
    await settle();
    expect(live.seen).toHaveLength(0);
    await db.collection('tasks').patch(1, { title: 'edited', owner_id: 2 });
    driver.gate = undefined;
    release();
    await settle();
    expect(live.seen).toHaveLength(1);
    expect(live.last()[0].task!.title).toBe('edited');
    expect(live.last()[0].task!.owner!.name).toBe('Bo');
    live.stop();
  });

  it('reports a nested read that fails, and recovers with the next change', async () => {
    const { comments, driver } = await openComments();
    driver.fail = true;
    const live = watch(comments.live(byId, { populate: [{ path: 'task', populate: ['owner'] }] }));
    await settle();
    expect(live.errors).toHaveLength(1);
    expect(live.seen).toHaveLength(0);
    driver.fail = false;
    await comments.patch(1, { text: 'again' });
    await settle();
    expect(live.last()[0].task!.owner!.name).toBe('Ann');
    live.stop();
  });

  it('keeps a collection assignable to one that leaves its relations open', async () => {
    const { comments } = await openComments();
    const open: Collection<DocOf<typeof commentsDef>> = comments;
    const [comment] = await open.find(byId, { populate: [{ path: 'task', populate: ['owner'] }] });
    expect(comment.task.owner.name).toBe('Ann');
  });

  it('types the nested documents', async () => {
    const { comments } = await openComments();
    const docs = await comments.find(byId, {
      populate: [
        { path: 'task', populate: [{ path: 'owner', populate: ['manager'] }] },
        { path: 'tasks', populate: ['ownerView'] },
        'taskView',
      ],
    });
    type User = DocOf<typeof users>;
    const owner = docs[0].task!.owner!;
    expectTypeOf(owner.name).toEqualTypeOf<string>();
    expectTypeOf(owner.manager).toEqualTypeOf<User | null>();
    expectTypeOf(docs[0].tasks[0].ownerView).toEqualTypeOf<{ who: string } | null>();
    expectTypeOf(docs[0].taskView).toEqualTypeOf<string | null>();
    expectTypeOf(docs[0].tasks[0]).not.toHaveProperty('owner');
    const wrong = () => [
      // @ts-expect-error not a relation of tasks
      comments.find({}, { populate: [{ path: 'task', populate: ['nope'] }] }),
      // @ts-expect-error a relation with a view has no nested populate
      comments.find({}, { populate: [{ path: 'taskView', populate: ['owner'] }] }),
      // @ts-expect-error a name is a string
      comments.find({}, { populate: [{ path: 'task', populate: [{ path: 'owner', match: { name: 3 } }] }] }),
      // @ts-expect-error not an option
      comments.find({}, { populate: [{ path: 'task', mach: { id: 1 } }] }),
      // @ts-expect-error not an option
      comments.find({}, { populate: [{ path: 'task', populate: [{ path: 'owner', mach: { id: 1 } }] }] }),
    ];
    expect(wrong).toBeTypeOf('function');
  });
});

describe('types', () => {
  it('types populated documents from the schemas', async () => {
    const { tasks } = await open();
    type Label = DocOf<typeof label_docs>;
    type User = DocOf<typeof users>;
    const docs = await tasks.find({}, { populate: ['labels', 'owner'] });
    expectTypeOf(docs[0].labels).toEqualTypeOf<Label[]>();
    expectTypeOf(docs[0].owner).toEqualTypeOf<User | null>();
    expectTypeOf(docs[0].title).toEqualTypeOf<string>();
    const plain = await tasks.find({});
    expectTypeOf(plain[0]).not.toHaveProperty('labels');
    const _live = tasks.live({}, { populate: ['firstLabel'] });
    expectTypeOf<ReturnType<typeof _live.getSnapshot>[number]['firstLabel']>().toEqualTypeOf<Label | null>();
    // @ts-expect-error not a relation of tasks
    await tasks.find({}, { populate: ['nope'] }).catch(() => undefined);
    const matched = await tasks.find({}, { populate: ['owner', { path: 'labels', match: { archived: false } }] });
    expectTypeOf(matched[0].labels).toEqualTypeOf<Label[]>();
    expectTypeOf(matched[0].owner).toEqualTypeOf<User | null>();
    // @ts-expect-error not a relation of tasks
    await tasks.find({}, { populate: [{ path: 'nope' }] }).catch(() => undefined);
  });

  it('types a relation with a view as what the view returns, and its match as the document', async () => {
    const { tasks } = await open();
    const docs = await tasks.find({}, { populate: ['tags', 'firstTag', 'ownerView'] });
    expectTypeOf(docs[0].tags).toEqualTypeOf<Tag[]>();
    expectTypeOf(docs[0].firstTag).toEqualTypeOf<Tag | null>();
    expectTypeOf(docs[0].ownerView).toEqualTypeOf<{ who: string; ref: string } | null>();
    await tasks.find({}, { populate: [{ path: 'tags', match: { archived: false } }] });
    // @ts-expect-error a match tests the label, whose archived is a boolean
    await tasks.find({}, { populate: [{ path: 'tags', match: { archived: 'no' } }] }).catch(() => undefined);
    const _given = await tasks.populate([], { populate: ['tags'] });
    expectTypeOf<(typeof _given)[number]['tags']>().toEqualTypeOf<Tag[]>();
  });
});
