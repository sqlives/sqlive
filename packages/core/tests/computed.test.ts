import { describe, expect, expectTypeOf, it } from 'vitest';
import { createDatabase, defineCollection, t, TableDef } from '../src';
import type { DocOf, ExecuteOptions, SqlRow, SqlStatement } from '../src';
import { NodeSqliteDriver } from '../src/node';

/** Records every statement, so a test can tell whether a write read the document first. */
class RecordingDriver extends NodeSqliteDriver {
  sql: string[] = [];
  override execute(statements: SqlStatement[], options?: ExecuteOptions): Promise<SqlRow[][]> {
    this.sql.push(...statements.map((s) => s.sql));
    return super.execute(statements, options);
  }
}

const seen: string[][] = [];

/** Times as the server sends them, and the numbers lists sort and compare on. */
const threads = defineCollection({
  fields: {
    id: t.int(),
    title: t.string(),
    unread: t.int(),
    last_time: t.string().optional(),
    read_time: t.string().optional(),
    labels: t.array(t.string()),
    last_ms: t.computed(
      t.int(),
      (doc: { last_time?: string }) => {
        seen.push(Object.keys(doc));
        return doc.last_time ? Date.parse(doc.last_time) : 0;
      },
      { deps: ['last_time'], inResult: true }
    ),
    // Two deps, so a write can give one without the other.
    span_ms: t.computed(
      t.int(),
      (doc: { last_time?: string; read_time?: string }) =>
        doc.last_time && doc.read_time ? Date.parse(doc.last_time) - Date.parse(doc.read_time) : 0,
      { deps: ['last_time', 'read_time'] }
    ),
    label_keys: t.computed(t.array(t.string()), (doc: { labels: string[] }) => doc.labels.map((l) => l.toLowerCase()), {
      deps: ['labels'],
    }),
  },
  primaryKey: 'id',
  indexes: [['last_ms'], { path: 'label_keys', multi: true, orderBy: ['last_ms'] }],
  search: { title: 1 },
  searchSync: 'column',
});
type Thread = DocOf<typeof threads>;

const T1 = '2026-01-01T10:00:00Z';
const T2 = '2026-01-01T10:00:00.250000Z';
const T3 = '2026-01-02T08:30:00+07:00';

const open = async () => {
  const driver = new RecordingDriver();
  const db = await createDatabase({ driver, collections: { threads } });
  const threadsCol = db.collection('threads');
  await threadsCol.bulkUpsert([
    { id: 1, title: 'Alpha', unread: 0, last_time: T1, labels: ['A'] },
    { id: 2, title: 'Beta', unread: 2, last_time: T2, read_time: T1, labels: ['B'] },
    { id: 3, title: 'Gamma', unread: 0, labels: [] },
  ]);
  driver.sql = [];
  seen.length = 0;
  return { db, driver, threads: threadsCol };
};

/** What the table holds for a thread: its stored JSON and its computed columns. */
const row = async (driver: NodeSqliteDriver, id: number) => {
  const [[found]] = await driver.execute([
    { sql: 'SELECT _data AS d, last_ms, span_ms, "label_keys[]" AS labels FROM threads WHERE id = ?', params: [id] },
  ]);
  return { doc: JSON.parse(found.d), last_ms: found.last_ms, span_ms: found.span_ms, labels: found.labels };
};

/** Whether the statements since the last reset read a document before writing it. */
const readFirst = (driver: RecordingDriver) =>
  driver.sql.some((sql) => /^SELECT .*"_data" AS d\b.* FROM "threads"/.test(sql));

/** Runs a write and tells whether it read the document first. */
const readsFirst = async (driver: RecordingDriver, write: () => Promise<unknown>) => {
  driver.sql = [];
  await write();
  return readFirst(driver);
};

describe('computed fields with inResult', () => {
  it('reads back on every read, and is stored only in its column', async () => {
    const { threads, driver } = await open();
    expect(await threads.get(1)).toEqual({
      id: 1,
      title: 'Alpha',
      unread: 0,
      last_time: T1,
      labels: ['A'],
      last_ms: Date.parse(T1),
    });
    expect((await threads.get(3))?.last_ms).toBe(0);
    const list = await threads.find({ sort: [{ last_ms: 'desc' }] });
    expect(list.map((d) => [d.id, d.last_ms])).toEqual([
      [2, Date.parse(T2)],
      [1, Date.parse(T1)],
      [3, 0],
    ]);
    expect((await threads.findByIds([2]))[0].last_ms).toBe(Date.parse(T2));
    expect((await threads.findOne({ selector: { last_ms: { $gt: Date.parse(T1) } } }))?.id).toBe(2);
    expect((await threads.search('beta'))[0].doc.last_ms).toBe(Date.parse(T2));
    // A field that only has a column is not read back.
    expect(await threads.get(2)).not.toHaveProperty('span_ms');

    const stored = await row(driver, 1);
    expect(stored.doc).not.toHaveProperty('last_ms');
    expect(stored.last_ms).toBe(Date.parse(T1));
    // Read from the column, not computed again.
    expect(seen).toEqual([]);
  });

  it('reads back what its column holds, the value queries filter and sort on', async () => {
    const { threads, driver } = await open();
    await driver.execute([{ sql: 'UPDATE threads SET last_ms = 42 WHERE id = 1' }]);
    expect((await threads.get(1))?.last_ms).toBe(42);
    expect((await threads.findOne({ selector: { last_ms: 42 } }))?.last_ms).toBe(42);
    expect((await threads.search('alpha'))[0].doc.last_ms).toBe(42);
    expect((await threads.find({ selector: { label_keys: 'a' } }))[0].last_ms).toBe(42);
    // A patch that leaves its deps alone keeps the column as it is.
    await threads.patch(1, { unread: 3 });
    expect((await threads.get(1))?.last_ms).toBe(42);
  });

  it('ignores a value a write gives for it', async () => {
    const { threads, driver } = await open();
    // A document read back and written again, as an app does after editing it.
    const doc = (await threads.get(1))!;
    await threads.upsert({ ...doc, title: 'Alpha 2', last_ms: 5 } as Thread);
    expect((await row(driver, 1)).doc).not.toHaveProperty('last_ms');
    expect((await threads.get(1))?.last_ms).toBe(Date.parse(T1));

    await threads.patch(1, { last_ms: 7, unread: 1 } as Partial<Thread>);
    expect((await row(driver, 1)).doc).not.toHaveProperty('last_ms');
    expect((await threads.get(1))?.last_ms).toBe(Date.parse(T1));

    await expect(threads.update({ selector: { id: 1 } }, { $set: { last_ms: 1 } as any })).rejects.toThrow(
      'cannot update last_ms'
    );
  });

  it('is part of what writes resolve to and what live queries show', async () => {
    const { threads } = await open();
    const live = threads.live({ sort: [{ last_ms: 'desc' }], limit: 2 });
    const results: number[][] = [];
    const stop = live.subscribe((docs) => results.push(docs.map((d) => d.last_ms ?? -1)));
    await new Promise((resolve) => setTimeout(resolve, 10));
    await threads.patch(3, { last_time: T3 });
    await new Promise((resolve) => setTimeout(resolve, 10));
    stop();
    expect(results[0]).toEqual([Date.parse(T2), Date.parse(T1)]);
    expect(results[results.length - 1]).toEqual([Date.parse(T3), Date.parse(T2)]);

    const updated = await threads.update({ selector: { id: 1 } }, { $set: { last_time: T2 } });
    expect(updated[0].last_ms).toBe(Date.parse(T2));
    const modified = await threads.modify(1, (doc) => doc && { ...doc, last_time: T3 });
    expect(modified?.last_ms).toBe(Date.parse(T3));
  });

  it('types the field as read-only and optional', () => {
    expectTypeOf<Thread['last_ms']>().toEqualTypeOf<number | undefined>();
    expectTypeOf<Thread>().not.toHaveProperty('span_ms');
    expectTypeOf<{ id: 1; title: ''; unread: 0; labels: [] }>().toExtend<Thread>();
  });
});

describe('computed fields with deps', () => {
  it('gives the function only its deps', async () => {
    const { threads } = await open();
    await threads.upsert({ id: 4, title: 'Delta', unread: 0, last_time: T1, labels: [] });
    expect(seen.length).toBeGreaterThan(0);
    seen.forEach((keys) => expect(keys).toEqual(['last_time']));
  });

  it('patches in SQL alone when the patch leaves the deps alone', async () => {
    const { threads, driver } = await open();
    expect(await readsFirst(driver, () => threads.patch(2, { unread: 5, title: 'Beta 2' }))).toBe(false);
    const stored = await row(driver, 2);
    expect(stored.doc.unread).toBe(5);
    expect(stored.last_ms).toBe(Date.parse(T2));
    expect(stored.span_ms).toBe(250);
    expect((await threads.search('beta'))[0].doc.title).toBe('Beta 2');
  });

  it('computes from the patch when it gives every dep', async () => {
    const { threads, driver } = await open();
    // last_time is also a dep of span_ms, so its other dep comes along.
    const patch = { last_time: T3, read_time: T1, labels: ['X', 'Y'] };
    expect(await readsFirst(driver, () => threads.patch(1, patch))).toBe(false);
    const stored = await row(driver, 1);
    expect(stored.last_ms).toBe(Date.parse(T3));
    expect(stored.span_ms).toBe(Date.parse(T3) - Date.parse(T1));
    expect(JSON.parse(stored.labels)).toEqual(['x', 'y']);
    expect((await threads.find({ selector: { label_keys: 'y' } })).map((d) => d.id)).toEqual([1]);

    // labels alone: only label_keys follows it.
    expect(await readsFirst(driver, () => threads.patch(1, { labels: ['Z'] }))).toBe(false);
    expect((await row(driver, 1)).labels).toBe('["z"]');
  });

  it('reads the document when the patch gives only some deps', async () => {
    const { threads, driver } = await open();
    // read_time alone: span_ms needs last_time too, from the stored document.
    expect(await readsFirst(driver, () => threads.patch(2, { read_time: '2026-01-01T09:59:59Z' }))).toBe(true);
    expect((await row(driver, 2)).span_ms).toBe(1250);
  });

  it('updates in SQL alone unless a dep changes in a way the update does not spell out', async () => {
    const { threads, driver } = await open();
    expect(
      await readsFirst(driver, () => threads.update({ selector: { unread: { $gt: 0 } } }, { $inc: { unread: 1 } }))
    ).toBe(false);
    expect((await row(driver, 2)).doc.unread).toBe(3);

    const setAll = () =>
      threads.update({ selector: { id: 3 } }, { $set: { last_time: T1, read_time: T1, labels: ['Q'] } });
    expect(await readsFirst(driver, setAll)).toBe(false);
    expect(await row(driver, 3)).toMatchObject({ last_ms: Date.parse(T1), span_ms: 0, labels: '["q"]' });

    expect(
      await readsFirst(driver, () => threads.update({ selector: { id: 3 } }, { $unset: { last_time: true } }))
    ).toBe(true);
    expect(await row(driver, 3)).toMatchObject({ last_ms: 0, span_ms: 0 });
  });

  it('keeps reading first for a computed field without deps', async () => {
    const legacy = defineCollection({
      fields: {
        id: t.int(),
        name: t.string(),
        n: t.int(),
        key: t.computed(t.string(), (d: { name: string }) => d.name),
      },
      primaryKey: 'id',
    });
    const driver = new RecordingDriver();
    const db = await createDatabase({ driver, collections: { legacy } });
    await db.collection('legacy').upsert({ id: 1, name: 'a', n: 0 });
    driver.sql = [];
    await db.collection('legacy').patch(1, { n: 1 });
    expect(driver.sql.some((sql) => sql.startsWith('SELECT "_data"'))).toBe(true);
  });

  it('rejects deps it cannot follow', () => {
    const make = (fields: any) => () => new TableDef('x', defineCollection({ fields, primaryKey: 'id' as never }));
    expect(make({ id: t.int(), k: t.computed(t.int(), () => 0, { deps: ['nope'] as any }) })).toThrow(
      'dependency nope is not a field'
    );
    expect(
      make({
        id: t.int(),
        a: t.computed(t.int(), () => 0),
        b: t.computed(t.int(), () => 0, { deps: ['a'] }),
      })
    ).toThrow('dependency a is computed itself');
    expect(make({ id: t.int(), k: t.computed(t.int(), () => 0, { deps: [] }) })).toThrow('deps cannot be empty');
    expect(
      make({
        id: t.int(),
        tags: t.computed(t.array(t.string()), () => [], { inResult: true }),
      })
    ).toThrow('inResult needs a single value');
  });
});
