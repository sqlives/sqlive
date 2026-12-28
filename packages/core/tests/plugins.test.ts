import { describe, expect, it } from 'vitest';
import { createDatabase, defineCollection, t } from '../src';
import { devtools, migration, statsChannelName } from '../src/plugins';
import type { StatementLogEntry, StatsMessage, StatsPort } from '../src/plugins';
import type { ChangeMap, Plugin, StatementEvent } from '../src';
import { NodeSqliteDriver } from '../src/node';

const v1Options = {
  fields: {
    id: t.int(),
    project_id: t.int(),
    updated_at: t.int(),
    title: t.string(),
    owner: t.object({ id: t.int() }).nullable(),
    label_ids: t.array(t.int()),
  },
  primaryKey: 'id' as const,
  indexes: [['project_id', 'updated_at']],
};
const v1 = defineCollection(v1Options);

const docs = Array.from({ length: 50 }, (_, i) => ({
  id: i + 1,
  project_id: 1 + (i % 2),
  updated_at: 1000 + ((i * 7) % 50),
  title: `Task ${i + 1}`,
  owner: i % 3 ? { id: 1 + (i % 4) } : null,
  label_ids: i % 5 ? [1 + (i % 3), 4] : [],
}));

const seeded = async () => {
  const driver = new NodeSqliteDriver();
  const db = await createDatabase({ driver, collections: { tasks: v1 } });
  await db.collection('tasks').bulkUpsert(docs);
  return driver;
};

const ids = (rows: { id: number | string }[]) => rows.map((row) => row.id);

describe('migration plugin', () => {
  it('without it, a changed schema starts the collection empty', async () => {
    const driver = await seeded();
    const next = defineCollection({ fields: { id: t.int(), title: t.string() }, primaryKey: 'id' });
    const db = await createDatabase({ driver, collections: { tasks: next } });
    expect(await db.collection('tasks').count()).toBe(0);
  });

  it('adds and removes indexes, path columns and array indexes in place', async () => {
    const driver = await seeded();
    const next = defineCollection({
      fields: {
        id: t.int(),
        project_id: t.int(),
        updated_at: t.int(),
        title: t.string(),
        owner: t.object({ id: t.int() }).nullable(),
        label_ids: t.array(t.int()),
      },
      primaryKey: 'id',
      indexes: [
        ['project_id', 'owner.id', 'updated_at'],
        { path: 'label_ids', multi: true, orderBy: ['project_id', 'updated_at'] },
      ],
    });
    driver.calls = [];
    const db = await createDatabase({ driver, collections: { tasks: next }, plugins: [migration()] });
    const tasks = db.collection('tasks');
    expect(await tasks.count()).toBe(50);
    const want = (match: (doc: (typeof docs)[number]) => boolean) =>
      docs
        .filter(match)
        .sort((a, b) => b.updated_at - a.updated_at || b.id - a.id)
        .map((doc) => doc.id);
    const sort = [{ updated_at: 'desc' as const }];
    expect(ids(await tasks.find({ selector: { project_id: 1, 'owner.id': 2 }, sort, limit: 100 }))).toEqual(
      want((doc) => doc.project_id === 1 && doc.owner?.id === 2)
    );
    expect(
      ids(await tasks.find({ selector: { project_id: 2, label_ids: { $in: [1, 4] } }, sort, limit: 100 }))
    ).toEqual(want((doc) => doc.project_id === 2 && doc.label_ids.some((label) => label === 1 || label === 4)));
    const entries = await db.sql`SELECT COUNT(*) AS n FROM tasks__label_ids`;
    expect(entries[0].n).toBe(docs.reduce((n, doc) => n + new Set(doc.label_ids).size, 0));
    // The new index keeps following writes.
    await tasks.patch(1, { label_ids: [9] });
    expect(ids(await tasks.find({ selector: { label_ids: 9 } }))).toEqual([1]);
    const names = await db.sql`SELECT name FROM sqlite_master WHERE tbl_name = 'tasks' AND type = 'index'`;
    expect(names.map((row) => row.name)).toEqual(['idx_tasks_project_id_owner.id_updated_at_id']);

    // And back: the array index and the path column go away, the data stays.
    const back = await createDatabase({ driver, collections: { tasks: v1 }, plugins: [migration()] });
    expect(await back.collection('tasks').count()).toBe(50);
    const left = await back.sql`SELECT name FROM sqlite_master WHERE name LIKE 'tasks\\_\\_%' ESCAPE '\\'`;
    expect(left).toEqual([]);
    const columns = await back.sql`SELECT name FROM pragma_table_xinfo('tasks')`;
    expect(columns.map((row) => row.name)).toEqual(['id', 'project_id', 'updated_at', '_data']);
    expect(ids(await back.collection('tasks').find({ selector: { label_ids: 9 } }))).toEqual([1]);
  });

  it('rewrites documents through the steps of a new version', async () => {
    const driver = await seeded();
    const v3 = defineCollection({
      version: 3,
      fields: {
        id: t.string(),
        project_id: t.int(),
        updated_at: t.int(),
        name: t.string(),
        starred: t.boolean(),
        label_ids: t.array(t.int()),
        name_key: t.computed(t.string(), (doc: { name: string }) => doc.name.toLowerCase()),
      },
      primaryKey: 'id',
      indexes: [['name_key'], { path: 'label_ids', multi: true }],
    });
    const progress: number[] = [];
    const db = await createDatabase({
      driver,
      collections: { tasks: v3 },
      plugins: [
        migration({
          batchSize: 20,
          onProgress: ({ done }) => progress.push(done),
          collections: {
            tasks: {
              steps: {
                // 1 → 2: title becomes name, and archived tasks (here: project 2) are dropped.
                2: ({ title, owner: _owner, ...doc }) => (doc.project_id === 2 ? null : { ...doc, name: title }),
                3: (doc) => ({ ...doc, id: `t${doc.id}`, starred: false }),
              },
            },
          },
        }),
      ],
    });
    const tasks = db.collection('tasks');
    expect(await tasks.count()).toBe(25);
    expect(await tasks.get('t1')).toEqual({
      id: 't1',
      project_id: 1,
      updated_at: 1000,
      name: 'Task 1',
      starred: false,
      label_ids: [],
    });
    expect(ids(await tasks.find({ selector: { name_key: 'task 3' } }))).toEqual(['t3']);
    expect((await tasks.count({ selector: { label_ids: 4 } })) > 0).toBe(true);
    // Documents read, in batches of 20: the last report is the whole collection.
    expect(progress).toEqual([20, 40, 50]);
  });

  it('leaves the collection as it was when a migration fails', async () => {
    const driver = await seeded();
    const v2 = defineCollection({
      version: 2,
      fields: { id: t.int(), project_id: t.int(), updated_at: t.int(), title: t.string() },
      primaryKey: 'id',
    });
    const open = (step: (doc: any) => any) =>
      createDatabase({
        driver,
        collections: { tasks: v2 },
        plugins: [migration({ collections: { tasks: { steps: { 2: step } } } })],
      });
    await expect(
      open((doc) => {
        if (doc.id === 40) throw new Error('bad document');
        return doc;
      })
    ).rejects.toThrow('bad document');
    // A failure inside the write transaction: a document without its key.
    driver.failOn = 'INSERT INTO "tasks"';
    await expect(open((doc) => doc)).rejects.toThrow('forced failure');
    driver.failOn = undefined;
    const db = await createDatabase({ driver, collections: { tasks: v1 } });
    expect(await db.collection('tasks').count()).toBe(50);
    expect(await db.collection('tasks').get(40)).toEqual(docs[39]);
  });

  it('records a new version with no step without touching the documents', async () => {
    const driver = await seeded();
    const v2 = defineCollection({ ...v1Options, version: 2 });
    // Any write to the table would fail.
    driver.failOn = 'INSERT INTO "tasks"';
    const db = await createDatabase({ driver, collections: { tasks: v2 }, plugins: [migration()] });
    driver.failOn = undefined;
    expect(await db.collection('tasks').count()).toBe(50);
    expect(await db.collection('tasks').get(7)).toEqual(docs[6]);
  });

  it('recomputes computed fields when the version changes with no step', async () => {
    const driver = new NodeSqliteDriver();
    const withKey = (version: number, compute: (doc: { title: string }) => string) =>
      defineCollection({
        version,
        fields: { id: t.int(), title: t.string(), key: t.computed(t.string(), compute) },
        primaryKey: 'id',
        indexes: [['key']],
      });
    const first = await createDatabase({ driver, collections: { tasks: withKey(1, (doc) => doc.title) } });
    await first.collection('tasks').bulkUpsert([
      { id: 1, title: 'Alpha' },
      { id: 2, title: 'Beta' },
    ]);
    const db = await createDatabase({
      driver,
      collections: { tasks: withKey(2, (doc) => doc.title.toLowerCase()) },
      plugins: [migration()],
    });
    expect(ids(await db.collection('tasks').find({ selector: { key: 'beta' } }))).toEqual([2]);
  });

  it('rewrites a collection with a text key in batches, and rolls back a failure after some of them', async () => {
    const driver = new NodeSqliteDriver();
    const named = (version: number) =>
      defineCollection({
        version,
        fields: { id: t.string(), n: t.int(), label_ids: t.array(t.int()) },
        primaryKey: 'id',
        indexes: [['n'], { path: 'label_ids', multi: true }],
      });
    const first = await createDatabase({ driver, collections: { items: named(1) } });
    const items = Array.from({ length: 95 }, (_, i) => ({ id: `i${i}`, n: i, label_ids: [i % 3] }));
    await first.collection('items').bulkUpsert(items);
    const open = (step: (doc: any) => any) =>
      createDatabase({
        driver,
        collections: { items: named(2) },
        plugins: [migration({ batchSize: 10, collections: { items: { steps: { 2: step } } } })],
      });
    await expect(
      open((doc) => {
        if (doc.n === 57) throw new Error('bad document');
        return { ...doc, n: doc.n * 2 };
      })
    ).rejects.toThrow('bad document');
    const before = await createDatabase({ driver, collections: { items: named(1) } });
    expect(await before.collection('items').count()).toBe(95);
    expect(await before.collection('items').get('i50')).toEqual(items[50]);
    expect(await before.collection('items').count({ selector: { label_ids: 1 } })).toBe(32);
    const tables = await before.sql`SELECT name FROM sqlite_master WHERE name LIKE '%sqlive_old%'`;
    expect(tables).toEqual([]);

    const db = await open((doc) => ({ ...doc, n: doc.n * 2 }));
    expect(await db.collection('items').count()).toBe(95);
    expect(await db.collection('items').get('i50')).toEqual({ id: 'i50', n: 100, label_ids: [2] });
    expect(ids(await db.collection('items').find({ selector: { n: 100 } }))).toEqual(['i50']);
    expect(await db.collection('items').count({ selector: { label_ids: 1 } })).toBe(32);
  });

  it('drops the tables of removed collections only when asked', async () => {
    const driver = new NodeSqliteDriver();
    const notes = defineCollection({ fields: { id: t.int(), title: t.string() }, primaryKey: 'id' });
    const labelled = defineCollection({
      fields: { id: t.int(), label_ids: t.array(t.int()) },
      primaryKey: 'id',
      indexes: [{ path: 'label_ids', multi: true }],
    });
    const first = await createDatabase({ driver, collections: { notes, labelled } });
    await first.collection('labelled').upsert({ id: 1, label_ids: [1, 2] });
    const tables = async (db: { sql: (s: TemplateStringsArray) => Promise<any[]> }) =>
      (await db.sql`SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name`).map((row) => row.name);
    const removed: string[][] = [];
    const watcher: Plugin = {
      name: 'watcher',
      onOpen: (context) => void removed.push(context.removed.map((r) => r.name)),
    };

    const kept = await createDatabase({ driver, collections: { notes }, plugins: [migration(), watcher] });
    expect(await tables(kept)).toEqual(['_sqlive_meta', 'labelled', 'labelled__label_ids', 'notes']);
    const dropped = await createDatabase({
      driver,
      collections: { notes },
      plugins: [migration({ dropRemoved: true }), watcher],
    });
    expect(await tables(dropped)).toEqual(['_sqlive_meta', 'notes']);
    expect(removed).toEqual([['labelled'], ['labelled']]);
    // Forgotten, so it comes back empty and is no longer reported.
    const back = await createDatabase({ driver, collections: { notes, labelled }, plugins: [watcher] });
    expect(await back.collection('labelled').count()).toBe(0);
    expect(removed.at(-1)).toEqual([]);
  });

  it('can rebuild or refuse per collection, and refuses a downgrade', async () => {
    const next = defineCollection({ version: 1, fields: { id: t.int(), title: t.string() }, primaryKey: 'id' });
    const open = async (onMismatch: 'rebuild' | 'error') =>
      createDatabase({
        driver: await seeded(),
        collections: { tasks: next },
        plugins: [migration({ collections: { tasks: { onMismatch } } })],
      });
    expect(await (await open('rebuild')).collection('tasks').count()).toBe(0);
    await expect(open('error')).rejects.toThrow(/does not match the schema/);
    const driver = new NodeSqliteDriver();
    await createDatabase({ driver, collections: { tasks: next } });
    await expect(createDatabase({ driver, collections: { tasks: v1 }, plugins: [migration()] })).rejects.toThrow(
      /newer than the schema/
    );
  });
});

describe('plugin hooks', () => {
  it('shows beforeCommit what each write asked for, so it can validate documents', async () => {
    const seen: string[] = [];
    const validate: Plugin = {
      name: 'validate',
      beforeCommit: (writes) => {
        for (const write of writes) {
          if (write.kind === 'upsert' || write.kind === 'insert') {
            seen.push(`${write.kind} ${write.docs.map((doc) => doc.id).join(',')}`);
            if (write.docs.some((doc) => !doc.title)) throw new Error('a task needs a title');
          } else if (write.kind === 'patch') {
            seen.push(`patch ${write.key} ${Object.keys(write.patch).join(',')}`);
            if (write.patch.title === '') throw new Error('a task needs a title');
          } else if (write.kind === 'update') {
            seen.push(`update ${JSON.stringify(write.update)}`);
          } else if (write.kind === 'remove') {
            seen.push(`remove ${write.keys.join(',')}`);
          } else {
            seen.push(`removeWhere ${JSON.stringify(write.query?.selector)}`);
          }
        }
      },
    };
    const db = await createDatabase({
      driver: new NodeSqliteDriver(),
      collections: { tasks: v1 },
      plugins: [validate],
    });
    const tasks = db.collection('tasks');
    await tasks.bulkUpsert(docs.slice(0, 3));
    await expect(tasks.upsert({ ...docs[3], title: '' })).rejects.toThrow('a task needs a title');
    await expect(tasks.patch(1, { title: '' })).rejects.toThrow('a task needs a title');
    await expect(tasks.insert({ ...docs[3], title: '' })).rejects.toThrow('a task needs a title');
    await tasks.patch(1, { updated_at: 5 });
    await tasks.update({ selector: { id: 2 } }, { $set: { title: 'Two' } });
    await tasks.remove(3);
    await tasks.removeWhere({ selector: { project_id: 9 } });
    expect(seen).toEqual([
      'upsert 1,2,3',
      'upsert 4',
      'patch 1 title',
      'insert 4',
      'patch 1 updated_at',
      'update {"$set":{"title":"Two"}}',
      'remove 3',
      'removeWhere {"project_id":9}',
    ]);
    expect(ids(await tasks.find({ sort: [{ id: 'asc' }] }))).toEqual([1, 2]);
    expect((await tasks.get(1))?.title).toBe('Task 1');
  });

  it('reports committed changes, and lets a plugin refuse a write without failing its neighbours', async () => {
    const seen: [string, string, unknown][] = [];
    let opened = 0;
    const audit: Plugin = {
      name: 'audit',
      onOpen: ({ tables }) => void (opened = tables.length),
      afterCommit: (changes: ReadonlyMap<string, ChangeMap>) =>
        changes.forEach((docs, collection) => docs.forEach((doc, key) => seen.push([collection, key, doc?.doc.title]))),
    };
    const readOnly: Plugin = {
      name: 'read-only-notes',
      beforeCommit: (writes) => {
        if (writes.some((write) => write.collection === 'notes')) throw new Error('notes are read-only');
      },
    };
    const notes = defineCollection({ fields: { id: t.int(), title: t.string() }, primaryKey: 'id' });
    const db = await createDatabase({
      driver: new NodeSqliteDriver(),
      collections: { tasks: v1, notes },
      plugins: [audit, readOnly],
    });
    expect(opened).toBe(2);
    const results = await Promise.allSettled([
      db.collection('tasks').upsert(docs[0]),
      db.collection('notes').upsert({ id: 1, title: 'no' }),
      db.collection('tasks').remove(77),
      db.collection('tasks').patch(1, { title: 'Renamed' }),
    ]);
    expect(results.map((r) => r.status)).toEqual(['fulfilled', 'rejected', 'fulfilled', 'fulfilled']);
    expect(await db.collection('notes').count()).toBe(0);
    expect(seen).toEqual([
      ['tasks', '1', 'Task 1'],
      ['tasks', '1', 'Renamed'],
    ]);
  });
});

describe('onStatement', () => {
  const logged = async () => {
    const events: StatementEvent[] = [];
    const db = await createDatabase({
      driver: new NodeSqliteDriver(),
      collections: { tasks: v1 },
      plugins: [{ name: 'log', onStatement: (event) => events.push(event) }],
    });
    return { db, events, tasks: db.collection('tasks') };
  };

  it('sees every call to the driver, with where it came from', async () => {
    const { db, events, tasks } = await logged();
    expect(events.length).toBeGreaterThan(0);
    expect(events.every((event) => event.source === 'open')).toBe(true);
    events.length = 0;

    await tasks.bulkUpsert(docs.slice(0, 3));
    await tasks.find({ selector: { project_id: 1 } });
    const live = tasks.live({ selector: { project_id: 2 } });
    const stop = live.subscribe(() => undefined);
    await new Promise((resolve) => setTimeout(resolve, 20));
    await db.driver.execute([{ sql: 'SELECT 1 AS one' }]);
    stop();

    const write = events.find((event) => event.transaction)!;
    expect(write.source).toBe('write');
    expect(write.statements.length).toBeGreaterThan(0);
    expect(events.find((event) => event.source === 'read')?.rows).toEqual([2]);
    expect(events.some((event) => event.source === 'live')).toBe(true);
    const raw = events.find((event) => event.source === 'driver')!;
    expect(raw.statements).toEqual([{ sql: 'SELECT 1 AS one' }]);
    expect(raw.rows).toEqual([1]);
    expect(events.every((event) => event.ms >= 0 && event.at > 0)).toBe(true);
    await db.close();
  });

  it('sees a call that fails, and the caller still gets the error', async () => {
    const { db, events } = await logged();
    await expect(db.driver.execute([{ sql: 'SELECT * FROM nowhere' }])).rejects.toThrow();
    expect(events.at(-1)!.source).toBe('driver');
    expect(events.at(-1)!.rows).toBeUndefined();
    expect(String(events.at(-1)!.error)).toMatch(/nowhere/);
    await db.close();
  });

  it('ignores a hook that throws', async () => {
    const db = await createDatabase({
      driver: new NodeSqliteDriver(),
      collections: { tasks: v1 },
      plugins: [
        {
          name: 'broken',
          onStatement: () => {
            throw new Error('nope');
          },
        },
      ],
    });
    await db.collection('tasks').bulkUpsert(docs.slice(0, 2));
    expect(await db.collection('tasks').count()).toBe(2);
    await db.close();
  });
});

/** A driver with a `channel`, as the multi-tab web driver has. */
class ChannelDriver extends NodeSqliteDriver {
  constructor(readonly channel: string) {
    super();
  }
}

describe('devtools plugin', () => {
  it('answers the devtools page with the counters, reads and writes included', async () => {
    const name = `test:${Math.random()}`;
    const db = await createDatabase({
      driver: new ChannelDriver(name),
      collections: { tasks: v1 },
      plugins: [devtools({ onWarning: () => undefined })],
    });
    const tasks = db.collection('tasks');
    await tasks.bulkUpsert(docs);
    await tasks.find({ selector: { project_id: 1 }, sort: [{ updated_at: 'desc' }], limit: 5 });
    await tasks.count();
    const live = tasks.live({ selector: { project_id: 2 } });
    const stop = live.subscribe(() => undefined);
    await new Promise((resolve) => setTimeout(resolve, 20));

    const page = new BroadcastChannel(statsChannelName(name));
    const answer = new Promise<StatsMessage>((resolve) => {
      page.onmessage = (event) => resolve(event.data);
    });
    page.postMessage({ type: 'ask' } satisfies StatsMessage);
    const message = await answer;
    expect(message.type).toBe('stats');
    if (message.type !== 'stats') return;
    expect(message.stats).toMatchObject({ liveQueries: 1, writeOps: 1, transactions: 1 });
    expect(message.stats.reads).toBeGreaterThanOrEqual(3);
    expect(message.stats.readTotalMs).toBeGreaterThan(0);
    expect(message.at).toBeGreaterThanOrEqual(message.openedAt);

    const bye = new Promise<StatsMessage>((resolve) => {
      page.onmessage = (event) => resolve(event.data);
    });
    stop();
    await db.close();
    expect(await bye).toEqual({ type: 'bye', tab: message.tab });
    page.close();
  });

  it('hands the devtools page the calls it does not have yet', async () => {
    const name = `test:${Math.random()}`;
    const db = await createDatabase({
      driver: new ChannelDriver(name),
      collections: { tasks: v1 },
      plugins: [devtools({ onWarning: () => undefined, logSize: 5 })],
    });
    const tasks = db.collection('tasks');
    await tasks.bulkUpsert([{ ...docs[0], title: 'x'.repeat(1000) }]);
    await tasks.find({ selector: { project_id: 1 } });
    await new Promise((resolve) => setTimeout(resolve, 20));

    const page = new BroadcastChannel(statsChannelName(name));
    const next = () =>
      new Promise<Extract<StatsMessage, { type: 'logEntries' }>>((resolve) => {
        page.onmessage = (event) => event.data.type === 'logEntries' && resolve(event.data);
      });
    let answer = next();
    page.postMessage({ type: 'log', after: {} } satisfies StatsMessage);
    const first = await answer;
    // At most `logSize`, the latest, with the plugin's own EXPLAINs left out.
    expect(first.entries.length).toBeLessThanOrEqual(5);
    expect(first.entries.some((entry) => /^EXPLAIN/.test(entry.statements[0].sql))).toBe(false);
    const write = first.entries.find((entry) => entry.source === 'write' && entry.transaction)!;
    expect(write.statements[0].runs).toBe(1);
    const title = write.statements
      .flatMap((s) => s.batchParams?.flat() || [])
      .find((p) => typeof p === 'string' && p.includes('xxx'));
    expect(String(title)).toMatch(/… \(\d[\d,.]* chars\)$/);
    expect(first.entries.at(-1)!.source).toBe('read');

    const last = first.entries.at(-1)!.seq;
    await tasks.count();
    answer = next();
    page.postMessage({ type: 'log', after: { [first.tab]: last } } satisfies StatsMessage);
    const more: StatementLogEntry[] = (await answer).entries;
    expect(more.map((entry) => entry.seq)).toEqual([last + 1]);
    expect(more[0].rows).toEqual([1]);

    page.close();
    await db.close();
  });

  it('answers on a port it is given, with a driver that has no channel', async () => {
    // Two ends of one link: each hears only what the other posts, as a bridge to a debugger would.
    const ends = [new Set<(message: StatsMessage) => void>(), new Set<(message: StatsMessage) => void>()];
    const end = (mine: number): StatsPort => ({
      post: (message) => queueMicrotask(() => ends[1 - mine].forEach((listener) => listener(message))),
      subscribe(listener) {
        ends[mine].add(listener);
        return () => void ends[mine].delete(listener);
      },
    });
    const db = await createDatabase({
      driver: new NodeSqliteDriver(),
      collections: { tasks: v1 },
      plugins: [devtools({ onWarning: () => undefined, statsPort: end(0) })],
    });
    await db.collection('tasks').bulkUpsert(docs.slice(0, 3));

    const page = end(1);
    const heard: StatsMessage[] = [];
    page.subscribe((message) => heard.push(message));
    const wait = async (type: StatsMessage['type']) => {
      for (let i = 0; i < 50 && !heard.some((message) => message.type === type); i++) await Promise.resolve();
      return heard.find((message) => message.type === type)!;
    };
    page.post({ type: 'ask' });
    const stats = await wait('stats');
    expect(stats).toMatchObject({ type: 'stats', stats: { writeOps: 1, transactions: 1 } });
    page.post({ type: 'log', after: {} });
    const log = await wait('logEntries');
    expect(log.type === 'logEntries' && log.entries.some((entry) => entry.source === 'write')).toBe(true);

    await db.close();
    expect(await wait('bye')).toEqual({ type: 'bye', tab: stats.type === 'stats' && stats.tab });
    // The port is the caller's: the plugin only stopped listening.
    expect(ends[0].size).toBe(0);
  });

  it('writes for the devtools page through the database, only with allowWrites', async () => {
    const ends = [new Set<(message: StatsMessage) => void>(), new Set<(message: StatsMessage) => void>()];
    const end = (mine: number): StatsPort => ({
      post: (message) => queueMicrotask(() => ends[1 - mine].forEach((listener) => listener(message))),
      subscribe(listener) {
        ends[mine].add(listener);
        return () => void ends[mine].delete(listener);
      },
    });
    const open = (allowWrites?: boolean) =>
      createDatabase({
        driver: new NodeSqliteDriver(),
        collections: { tasks: v1 },
        plugins: [devtools({ onWarning: () => undefined, statsPort: end(0), allowWrites })],
      });
    const page = end(1);
    const heard: StatsMessage[] = [];
    page.subscribe((message) => heard.push(message));
    const answer = async <T extends StatsMessage['type']>(type: T, id?: string) => {
      const match = (m: StatsMessage) => m.type === type && (id === undefined || (m as { id?: string }).id === id);
      for (let i = 0; i < 200 && !heard.some(match); i++) await new Promise((resolve) => setTimeout(resolve, 1));
      return heard.find(match) as Extract<StatsMessage, { type: T }>;
    };

    // Off by default: the tab says so, and refuses.
    let db = await open();
    page.post({ type: 'ask' });
    let stats = await answer('stats');
    expect(stats.writes).toBe(false);
    page.post({ type: 'write', tab: stats.tab, id: 'w0', op: 'remove', collection: 'tasks', key: 1 });
    expect((await answer('written', 'w0')).error).toMatch(/allowWrites/);
    await db.close();
    heard.length = 0;

    db = await open(true);
    const tasks = db.collection('tasks');
    await tasks.bulkUpsert(docs.slice(0, 3));
    const seen: unknown[][] = [];
    const stop = tasks.live({ selector: {}, sort: [{ id: 'asc' }] }).subscribe((list) => seen.push(list));
    page.post({ type: 'ask' });
    stats = await answer('stats');
    expect(stats.writes).toBe(true);

    // A write addressed to another tab is not this one's.
    page.post({ type: 'write', tab: 'other', id: 'w1', op: 'remove', collection: 'tasks', key: 1 });
    page.post({
      type: 'write',
      tab: stats.tab,
      id: 'w2',
      op: 'upsert',
      collection: 'tasks',
      doc: { ...docs[0], title: 'Edited' },
    });
    expect(await answer('written', 'w2')).toEqual({ type: 'written', tab: stats.tab, id: 'w2' });
    page.post({ type: 'write', tab: stats.tab, id: 'w3', op: 'remove', collection: 'tasks', key: 2 });
    await answer('written', 'w3');
    expect(heard.some((m) => m.type === 'written' && m.id === 'w1')).toBe(false);
    expect((await tasks.find()).map((doc) => [doc.id, doc.title])).toEqual([
      [1, 'Edited'],
      [3, 'Task 3'],
    ]);
    // The app's live queries follow the page's writes.
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect((seen.at(-1) as { id: number }[]).map((doc) => doc.id)).toEqual([1, 3]);

    page.post({ type: 'write', tab: stats.tab, id: 'w4', op: 'upsert', collection: 'nope', doc: { id: 9 } });
    expect((await answer('written', 'w4')).error).toMatch(/unknown collection nope/);
    page.post({ type: 'write', tab: stats.tab, id: 'w5', op: 'upsert', collection: 'tasks', doc: { id: 'x' } });
    expect((await answer('written', 'w5')).error).toBeTruthy();

    stop();
    await db.close();
  });
});
