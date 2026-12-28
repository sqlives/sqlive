import { describe, expect, it } from 'vitest';
import { migration } from '../src/plugins';
import { compileQuery, createDatabase, defineCollection, selectStatement, t, TableDef } from '../src';
import type { DocOf, Query } from '../src';
import { NodeSqliteDriver } from '../src/node';

/** Tasks indexed every way the library can: a nested path, an IN column and two arrays. */
const issues = defineCollection({
  fields: {
    id: t.int(),
    project_id: t.int(),
    archived: t.boolean(),
    updated_at: t.int(),
    status: t.string(),
    title: t.string(),
    assignee: t.object({ id: t.int(), name: t.string() }).nullable(),
    meta: t.json<{ source?: { id: number } }>(),
    labels: t.array(t.object({ id: t.int() })),
    watcher_ids: t.array(t.int()),
  },
  primaryKey: 'id',
  indexes: [
    ['project_id', 'archived', 'updated_at'],
    ['project_id', 'archived', 'status', 'updated_at'],
    // The `IN` column first, the equalities after it: still a branch per value.
    ['assignee.id', 'project_id', 'archived', 'updated_at'],
    { path: 'meta.source.id' },
    { path: 'labels.id', multi: true, orderBy: ['project_id', 'archived', 'updated_at'] },
    { path: 'watcher_ids', multi: true },
  ],
});
type Issue = DocOf<typeof issues>;

/** The array a contact is searched by is computed: the document only holds `tags`. */
const contacts = defineCollection({
  fields: {
    id: t.string(),
    tags: t.array(t.object({ name: t.string() })),
    tag_keys: t.computed(t.array(t.string()), (doc: { tags: { name: string }[] }) =>
      doc.tags.map((tag) => tag.name.toLowerCase())
    ),
  },
  primaryKey: 'id',
  indexes: [{ path: 'tag_keys', multi: true }],
});

const collections = { issues, contacts };

const rng = (seed: number) => () => {
  seed = (seed * 1664525 + 1013904223) % 4294967296;
  return seed / 4294967296;
};

const STATUSES = ['open', 'review', 'done', 'blocked'];

const makeIssue = (id: number, random: () => number): Issue => {
  const pick = (n: number) => Math.floor(random() * n);
  const labels = [1 + pick(4), 5 + pick(4)].slice(0, pick(3));
  // A repeated value must not break the index.
  if (random() < 0.1 && labels.length) labels.push(labels[0]);
  return {
    id,
    project_id: 1 + (id % 2),
    archived: random() < 0.15,
    updated_at: 1_700_000_000_000 + pick(300) * 1000,
    status: STATUSES[pick(4)],
    title: `Issue ${id}`,
    assignee: random() < 0.7 ? { id: 1 + pick(4), name: 'x' } : null,
    meta: random() < 0.5 ? { source: { id: pick(3) } } : {},
    labels: labels.map((label) => ({ id: label })),
    watcher_ids: Array.from({ length: pick(4) }, () => 1 + pick(6)),
  };
};

const open = async (driver = new NodeSqliteDriver()) => {
  const db = await createDatabase({ driver, collections });
  return { db, driver, issues: db.collection('issues'), contacts: db.collection('contacts') };
};

const ids = (docs: { id: number | string }[]) => docs.map((d) => d.id);
const flush = () => new Promise((resolve) => setTimeout(resolve, 5));
const def = new TableDef('issues', issues);
const byActivity: Query<Issue>['sort'] = [{ updated_at: 'desc' }];
const list = { project_id: 1, archived: { $eq: false } };

const selectors: any[] = [
  { ...list, 'labels.id': 2 },
  { ...list, 'labels.id': { $in: [2, 6, 3] } },
  { ...list, 'labels.id': { $in: [1, 2] }, 'assignee.id': 2 },
  { ...list, 'labels.id': { $in: [1, 5] }, watcher_ids: { $in: [2, 3] }, status: 'open' },
  { ...list, watcher_ids: 4 },
  { ...list, watcher_ids: { $in: [1, 2] }, 'labels.id': { $nin: [3] } },
  { ...list, status: { $in: ['open', 'review'] } },
  { ...list, status: { $in: ['done', 'blocked', 'open'] }, 'labels.id': 1 },
  { ...list, 'assignee.id': { $in: [1, 3] } },
  { ...list, 'assignee.id': { $eq: null } },
  { 'meta.source.id': 1 },
  { 'labels.id': { $in: [4, 8] } },
  { project_id: 2, labels: { $size: 0 } },
  { project_id: 2, 'labels.id': { $ne: 2 } },
];

const expected = (docs: Issue[], query: Query<Issue>) => {
  const compiled = compileQuery(def, query);
  const rows = docs.filter(compiled.match).sort(compiled.compare);
  const from = compiled.skip;
  return ids(compiled.limit === undefined ? rows.slice(from) : rows.slice(from, from + compiled.limit));
};

describe('indexes on paths and arrays', () => {
  it('answers every selector the same with and without a limit, page by page', async () => {
    const { issues } = await open();
    const random = rng(7);
    const docs = Array.from({ length: 600 }, (_, i) => makeIssue(i + 1, random));
    await issues.bulkUpsert(docs);
    for (const selector of selectors) {
      for (const sort of [byActivity, [{ updated_at: 'asc' }], undefined] as Query<Issue>['sort'][]) {
        const query = { selector, sort };
        const all = ids(await issues.find(query));
        expect({ selector, rows: all }).toEqual({ selector, rows: expected(docs, query) });
        expect(all.length).toBeGreaterThan(0);
        expect(await issues.count({ selector })).toBe(all.length);
        const paged: (number | string)[] = [];
        let cursor: unknown[] | undefined;
        for (;;) {
          const page = await issues.find({ ...query, limit: 9, startAfter: cursor });
          if (!page.length) break;
          paged.push(...ids(page));
          cursor = issues.cursorOf(page[page.length - 1], sort);
        }
        expect({ selector, sort, rows: paged }).toEqual({ selector, sort, rows: all });
        expect(ids(await issues.find({ ...query, limit: 5, skip: 3 }))).toEqual(all.slice(3, 8));
      }
    }
  });

  it('plans a sorted page as ordered reads that stop at the limit', async () => {
    const { driver, issues } = await open();
    const random = rng(3);
    await issues.bulkUpsert(Array.from({ length: 200 }, (_, i) => makeIssue(i + 1, random)));
    const plan = async (selector: any, sort = byActivity) => {
      const statement = selectStatement(def, compileQuery(def, { selector, sort, limit: 20 }));
      const [rows] = await driver.execute([{ ...statement, sql: `EXPLAIN QUERY PLAN ${statement.sql}` }]);
      return { sql: statement.sql, detail: rows.map((row) => String(row.detail)).join('\n') };
    };
    // One label: the array index alone, in order.
    const one = await plan({ ...list, 'labels.id': 2 });
    expect(one.sql).toContain('issues__labels_id');
    expect(one.detail).not.toMatch(/TEMP B-TREE FOR ORDER BY|SCAN t\b/);
    // Several labels: a limited read per label. Only the merge sorts, and it holds a page per label.
    const many = await plan({ ...list, 'labels.id': { $in: [2, 6, 3] } });
    expect(many.sql.match(/issues__labels_id/g)).toHaveLength(3);
    expect(many.detail).not.toMatch(/SCAN t\b|SCAN issues\b/);
    // IN on a column in front of the sort column: a branch per value over the collection's index.
    const statuses = await plan({ ...list, status: { $in: ['open', 'review'] } });
    expect(statuses.sql.match(/UNION ALL/g)).toHaveLength(1);
    expect(statuses.detail).toMatch(/idx_issues_project_id_archived_status_updated_at/);
    expect(statuses.detail).not.toMatch(/SCAN issues\b/);
    // The same with the equalities after the IN column in the index.
    const assignees = await plan({ ...list, 'assignee.id': { $in: [1, 3] } });
    expect(assignees.sql.match(/UNION ALL/g)).toHaveLength(1);
    expect(assignees.detail).toMatch(/idx_issues_assignee\.id_project_id_archived_updated_at/);
    expect(assignees.detail).not.toMatch(/SCAN issues\b/);
    // An equality missing after the IN column: the branches could not stop at the limit.
    expect((await plan({ project_id: 1, 'assignee.id': { $in: [1, 3] } })).sql).not.toMatch(/UNION ALL/);
    // An array index without orderBy cannot serve a sorted page: the list index does, probing each row.
    const watchers = await plan({ ...list, watcher_ids: 4 });
    expect(watchers.sql).not.toContain('issues__watcher_ids');
    expect(watchers.detail).toMatch(/idx_issues_project_id_archived_updated_at/);
    // ...but it answers a count or an unlimited read.
    expect(compileQuery(def, { selector: { watcher_ids: 4 } }).where).toContain('issues__watcher_ids');
    // A sort the array index does not carry falls back to the plain form.
    expect((await plan({ ...list, 'labels.id': 2 }, [{ title: 'asc' }])).sql).not.toContain('issues__labels_id');
  });

  it('keeps derived columns and array indexes in step with every kind of write', async () => {
    const { db, issues } = await open();
    const random = rng(21);
    const check = async () => {
      const docs = await issues.find();
      const labelRows = docs.flatMap((doc) =>
        [...new Set((doc.labels || []).map((label) => label.id))].map((label) =>
          [label, doc.project_id, doc.archived ? 1 : 0, doc.updated_at, doc.id].join(':')
        )
      );
      const watcherRows = docs.flatMap((doc) => [...new Set(doc.watcher_ids)].map((w) => `${w}:${doc.id}`));
      const sort = (rows: string[]) => rows.sort();
      const stored = await db.sql`SELECT _sqv, _sqo0, _sqo1, _sqo2, _sqk FROM issues__labels_id`;
      expect(sort(stored.map((row) => Object.values(row).join(':')))).toEqual(sort(labelRows));
      const watchers = await db.sql`SELECT _sqv, _sqk FROM issues__watcher_ids`;
      expect(sort(watchers.map((row) => Object.values(row).join(':')))).toEqual(sort(watcherRows));
      const columns = await db.sql`SELECT id, "assignee.id" AS a, "meta.source.id" AS m FROM issues ORDER BY id`;
      expect(columns).toEqual(
        docs
          .sort((a, b) => a.id - b.id)
          .map((doc) => ({ id: doc.id, a: doc.assignee?.id ?? null, m: doc.meta?.source?.id ?? null }))
      );
    };
    await issues.bulkUpsert(Array.from({ length: 120 }, (_, i) => makeIssue(i + 1, random)));
    await check();
    // Replace, patch the array, patch a sort field, patch an object a column is derived from.
    await issues.bulkUpsert(Array.from({ length: 40 }, (_, i) => makeIssue(i * 3 + 1, random)));
    await issues.patch(2, { labels: [{ id: 9 }, { id: 1 }] });
    await issues.patch(3, { updated_at: 5, archived: true });
    await issues.patch(4, { assignee: { id: 77, name: 'y' }, meta: { source: { id: 9 } } });
    await issues.patch(5, { assignee: null, labels: [], watcher_ids: [] });
    await check();
    await issues.update({ selector: { project_id: 1 } }, { $set: { 'assignee.id': 5, labels: [{ id: 3 }] } });
    await issues.update({ selector: { project_id: 2 } }, { $inc: { updated_at: 10 }, $unset: { 'meta.source': 1 } });
    await issues.update({ selector: { id: { $lt: 10 } } }, { $set: { watcher_ids: [1, 1, 2] }, $unset: { labels: 1 } });
    await check();
    expect(await issues.count({ selector: { project_id: 1, 'assignee.id': 5 } })).toBeGreaterThan(20);
    await issues.removeByIds([1, 2, 3]);
    await issues.removeWhere({ selector: { 'labels.id': 3 }, limit: 10 });
    await check();
    await issues.removeWhere();
    await check();
    expect(await db.sql`SELECT COUNT(*) AS n FROM issues__labels_id`).toEqual([{ n: 0 }]);
  });

  it('indexes an array a function computes', async () => {
    const { contacts } = await open();
    await contacts.bulkUpsert([
      { id: 'a', tags: [{ name: 'VIP' }, { name: 'Lead' }] },
      { id: 'b', tags: [{ name: 'lead' }] },
      { id: 'c', tags: [] },
    ]);
    expect(ids(await contacts.find({ selector: { tag_keys: 'lead' } }))).toEqual(['a', 'b']);
    expect(await contacts.count({ selector: { tag_keys: { $in: ['vip', 'none'] } } })).toBe(1);
    await contacts.patch('b', { tags: [{ name: 'Vip' }] });
    expect(ids(await contacts.find({ selector: { tag_keys: 'vip' }, limit: 5 }))).toEqual(['a', 'b']);
    expect(ids(await contacts.find({ selector: { tag_keys: { $exists: false } } }))).toEqual(['c']);
    // The computed array is not part of the document.
    expect(await contacts.get('b')).toEqual({ id: 'b', tags: [{ name: 'Vip' }] });
  });

  it('drops the tables of indexes the schema no longer has', async () => {
    const driver = new NodeSqliteDriver();
    const first = await createDatabase({ driver, collections });
    await first.collection('issues').upsert(makeIssue(1, rng(1)));
    const slim = defineCollection({ fields: { id: t.int(), title: t.string() }, primaryKey: 'id' });
    const second = await createDatabase({ driver, collections: { issues: slim } });
    const tables = await second.sql`SELECT name FROM sqlite_master WHERE name LIKE 'issues%' ORDER BY name`;
    expect(tables).toEqual([{ name: 'issues' }]);
  });

  it('reads the fields of a virtual index from the document, with the same answers', async () => {
    // The same indexes, generated from `_data`, except `status`, which a stored index also uses.
    const virtualIssues = {
      ...issues,
      indexes: [
        { fields: ['project_id', 'archived', 'updated_at'], virtual: true },
        { fields: ['project_id', 'archived', 'status', 'updated_at'], virtual: true },
        ['status'],
        { fields: ['project_id', 'archived', 'assignee.id', 'updated_at'], virtual: true },
        { path: 'meta.source.id', virtual: true },
        { path: 'labels.id', multi: true, orderBy: ['project_id', 'archived', 'updated_at'], virtual: true },
        { path: 'watcher_ids', multi: true },
      ],
    };
    const generated = new TableDef('issues', virtualIssues).columns.filter((c) => c.virtual).map((c) => c.name);
    expect(generated.sort()).toEqual(['archived', 'assignee.id', 'meta.source.id', 'project_id', 'updated_at']);

    const plain = await open();
    const driver = new NodeSqliteDriver();
    const db = await createDatabase({ driver, collections: { issues: virtualIssues }, plugins: [migration()] });
    const hidden = await db.sql`SELECT name FROM pragma_table_xinfo('issues') WHERE hidden = 2`;
    expect(hidden.map((row) => row.name).sort()).toEqual(generated);

    const both = [plain.issues, db.collection('issues')];
    const random = rng(5);
    const docs = Array.from({ length: 200 }, (_, i) => makeIssue(i + 1, random));
    const replaced = Array.from({ length: 40 }, (_, i) => makeIssue(i * 3 + 1, random));
    for (const c of both) {
      await c.bulkUpsert(docs);
      await c.bulkUpsert(replaced);
      await c.patch(3, { updated_at: 5, archived: true });
      await c.patch(4, { assignee: { id: 77, name: 'y' }, meta: { source: { id: 9 } } });
      await c.update({ selector: { project_id: 2 } }, { $inc: { updated_at: 10 }, $unset: { 'meta.source': 1 } });
      await c.update({ selector: { project_id: 1 } }, { $set: { 'assignee.id': 5, labels: [{ id: 3 }] } });
    }
    const side = (d: { sql: typeof db.sql }) => d.sql`SELECT * FROM issues__labels_id ORDER BY _sqv, _sqk`;
    expect(await side(db)).toEqual(await side(plain.db));
    for (const selector of selectors) {
      for (const query of [{ selector, sort: byActivity, limit: 20 }, { selector }] as Query<Issue>[]) {
        expect(ids(await both[1].find(query))).toEqual(ids(await both[0].find(query)));
      }
    }

    // Stored and virtual are two layouts: the migration rewrites the collection and keeps it.
    const stored = await createDatabase({ driver, collections, plugins: [migration()] });
    expect(await stored.sql`SELECT name FROM pragma_table_xinfo('issues') WHERE hidden = 2`).toEqual([]);
    expect(ids(await stored.collection('issues').find({ selector: selectors[0], sort: byActivity }))).toEqual(
      ids(await plain.issues.find({ selector: selectors[0], sort: byActivity }))
    );
  });

  it('rejects indexes it cannot build', () => {
    const fields = { id: t.int(), tags: t.array(t.int()), who: t.object({ id: t.int() }) };
    const build = (indexes: any[]) => new TableDef('x', defineCollection({ fields, primaryKey: 'id', indexes }));
    expect(() => build([['tags']])).toThrow(/not a scalar/);
    expect(() => build([{ path: 'who.id', multi: true }])).toThrow(/does not lead into an array/);
    expect(() => build([['who.name']])).toThrow(/is not a field/);
    expect(() => build([{ path: 'tags', multi: true, orderBy: ['nope'] }])).toThrow(/is not a field/);
    expect(() => new TableDef('a__b', defineCollection({ fields, primaryKey: 'id' }))).toThrow(/__/);
  });
});

describe('live queries over indexed arrays', () => {
  it('stays equal to the database under random writes', async () => {
    const { db, issues } = await open();
    const random = rng(99);
    await issues.bulkUpsert(Array.from({ length: 300 }, (_, i) => makeIssue(i + 1, random)));
    const queries: Query<Issue>[] = [
      { selector: { ...list, 'labels.id': 2 }, sort: byActivity, limit: 10 },
      { selector: { ...list, 'labels.id': { $in: [1, 5, 6] } }, sort: byActivity, limit: 15 },
      { selector: { ...list, status: { $in: ['open', 'done'] } }, sort: byActivity, limit: 12 },
      { selector: { ...list, watcher_ids: { $in: [2, 3] }, 'assignee.id': 1 }, sort: byActivity },
    ];
    const latest: Issue[][] = queries.map(() => []);
    const stops = queries.map((q, i) => issues.live(q, { verify: true }).subscribe((docs) => (latest[i] = docs)));
    await flush();
    for (let round = 0; round < 50; round++) {
      const writes: Promise<unknown>[] = [];
      for (let n = 0; n < 6; n++) {
        const id = 1 + Math.floor(random() * 330);
        const action = random();
        if (action < 0.4) writes.push(issues.patch(id, { updated_at: 1_700_000_000_000 + round * 1000 + n }));
        else if (action < 0.55) writes.push(issues.patch(id, { labels: [{ id: 1 + Math.floor(random() * 8) }] }));
        else if (action < 0.7) writes.push(issues.patch(id, { archived: random() < 0.5 }));
        else if (action < 0.9) writes.push(issues.upsert(makeIssue(id, random)));
        else writes.push(issues.remove(id));
      }
      await Promise.all(writes);
      await flush();
      await flush();
      for (let i = 0; i < queries.length; i++) {
        expect({ query: i, round, rows: ids(latest[i]) }).toEqual({
          query: i,
          round,
          rows: ids(await issues.find(queries[i])),
        });
      }
    }
    expect(db.stats.verifyMismatches).toBe(0);
    expect(db.stats.fastPath).toBeGreaterThan(db.stats.requery);
    stops.forEach((stop) => stop());
  });

  it('refills a page from its buffer instead of asking the database', async () => {
    const { db, issues } = await open();
    const random = rng(4);
    await issues.bulkUpsert(
      Array.from({ length: 60 }, (_, i) => ({ ...makeIssue(i + 1, random), project_id: 1, archived: false }))
    );
    const query: Query<Issue> = { selector: list, sort: byActivity, limit: 10 };
    let latest: Issue[] = [];
    const stop = issues.live(query, { buffer: 5 }).subscribe((docs) => (latest = docs));
    await flush();
    expect(latest).toHaveLength(10);
    db.resetStats();
    // Five rows leave the page one by one: each time the next row comes from the buffer.
    for (let i = 0; i < 5; i++) {
      await issues.patch(latest[0].id, { archived: true });
      await flush();
      expect(ids(latest)).toEqual(ids(await issues.find(query)));
    }
    expect(db.stats.requery).toBe(0);
    // The buffer is used up: the sixth asks again, and fills it again.
    await issues.remove(latest[3].id);
    await flush();
    expect(db.stats.requery).toBe(1);
    expect(ids(latest)).toEqual(ids(await issues.find(query)));
    // A row that falls off the end of the page is still held, so moving it back up needs no query.
    const last = latest[9];
    await issues.patch(last.id, { updated_at: latest[0].updated_at + 1 });
    await flush();
    expect(latest[0].id).toBe(last.id);
    expect(db.stats.requery).toBe(1);
    stop();
  });
});
