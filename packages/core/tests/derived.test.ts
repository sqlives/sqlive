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

let derivations = 0;

const fields = {
  id: t.int(),
  title: t.string(),
  unread: t.int(),
  last_time: t.string().optional(),
};

/** A time the server sends as text, read as a number by the application and queried by nobody. */
const notes = defineCollection({
  fields: {
    ...fields,
    last_ms: t.derived(t.int(), ({ last_time }: { last_time?: string }) => {
      derivations++;
      return last_time ? Date.parse(last_time) : 0;
    }),
  },
  primaryKey: 'id',
  indexes: [['unread']],
  search: { title: 1 },
});
type Note = DocOf<typeof notes>;

const T1 = '2026-01-01T10:00:00Z';
const T2 = '2026-01-01T10:00:00.250000Z';

const open = async () => {
  const driver = new RecordingDriver();
  const db = await createDatabase({ driver, collections: { notes } });
  const col = db.collection('notes');
  await col.bulkUpsert([
    { id: 1, title: 'Alpha', unread: 0, last_time: T1 },
    { id: 2, title: 'Beta', unread: 2, last_time: T2 },
    { id: 3, title: 'Gamma', unread: 0 },
  ]);
  driver.sql = [];
  derivations = 0;
  return { driver, notes: col };
};

const stored = async (driver: NodeSqliteDriver, id: number) => {
  const [[found]] = await driver.execute([{ sql: 'SELECT * FROM notes WHERE id = ?', params: [id] }]);
  return found;
};

describe('derived fields', () => {
  it('reads back on every read, and is stored nowhere', async () => {
    const { notes, driver } = await open();
    expect(await notes.get(1)).toEqual({ id: 1, title: 'Alpha', unread: 0, last_time: T1, last_ms: Date.parse(T1) });
    expect((await notes.get(3))?.last_ms).toBe(0);
    expect((await notes.find({ selector: { unread: 2 } }))[0].last_ms).toBe(Date.parse(T2));
    expect((await notes.findByIds([2]))[0].last_ms).toBe(Date.parse(T2));
    expect((await notes.search('beta'))[0].doc.last_ms).toBe(Date.parse(T2));

    const row = await stored(driver, 1);
    expect(row).not.toHaveProperty('last_ms');
    expect(JSON.parse(row._data)).not.toHaveProperty('last_ms');
  });

  it('is part of what writes resolve to and what live queries show', async () => {
    const { notes } = await open();
    const updated = await notes.update({ selector: { id: 1 } }, { $set: { last_time: T2 } });
    expect(updated[0].last_ms).toBe(Date.parse(T2));
    const modified = await notes.modify(1, (doc) => doc && { ...doc, last_time: T1 });
    expect(modified?.last_ms).toBe(Date.parse(T1));

    const live = notes.live({ sort: [{ id: 'asc' }] });
    const results: number[][] = [];
    const stop = live.subscribe((docs) => results.push(docs.map((d) => d.last_ms ?? -1)));
    await new Promise((resolve) => setTimeout(resolve, 10));
    derivations = 0;
    await notes.patch(3, { last_time: T2 });
    await new Promise((resolve) => setTimeout(resolve, 10));
    stop();
    expect(results[results.length - 1]).toEqual([Date.parse(T1), Date.parse(T2), Date.parse(T2)]);
    // Only the document that changed is derived again.
    expect(derivations).toBe(1);
  });

  it('ignores a value a write gives for it, and costs writes nothing', async () => {
    const { notes, driver } = await open();
    const doc = (await notes.get(1))!;
    await notes.upsert({ ...doc, title: 'Alpha 2', last_ms: 5 } as Note);
    expect(JSON.parse((await stored(driver, 1))._data)).not.toHaveProperty('last_ms');
    expect((await notes.get(1))?.last_ms).toBe(Date.parse(T1));

    driver.sql = [];
    await notes.patch(1, { last_time: T2, last_ms: 7 } as Partial<Note>);
    // In SQL alone: nothing to compute for it.
    expect(driver.sql.some((sql) => sql.startsWith('SELECT'))).toBe(false);
    expect((await notes.get(1))?.last_ms).toBe(Date.parse(T2));

    await expect(notes.update({ selector: { id: 1 } }, { $set: { last_ms: 1 } as any })).rejects.toThrow(
      'cannot update last_ms: it is derived'
    );
  });

  it('cannot be queried or sorted on', async () => {
    const { notes } = await open();
    await expect(notes.find({ selector: { last_ms: 1 } as any })).rejects.toThrow(
      'cannot query last_ms: it is derived, not stored'
    );
    await expect(notes.find({ sort: [{ last_ms: 'desc' } as any] })).rejects.toThrow('it is derived');
  });

  it('leaves the stored layout as it is', () => {
    const plain = new TableDef('notes', defineCollection({ fields, primaryKey: 'id', indexes: [['unread']] }));
    const derived = new TableDef(
      'notes',
      defineCollection({
        fields: { ...fields, last_ms: t.derived(t.int(), () => 0) },
        primaryKey: 'id',
        indexes: [['unread']],
      })
    );
    expect(derived.signature()).toBe(plain.signature());
  });

  it('types the field as read-only and optional', () => {
    expectTypeOf<Note['last_ms']>().toEqualTypeOf<number | undefined>();
    expectTypeOf<{ id: 1; title: ''; unread: 0 }>().toExtend<Note>();
  });

  it('rejects what would need it stored', () => {
    const make =
      (extra: any, more: any = {}) =>
      () =>
        new TableDef(
          'x',
          defineCollection({
            fields: { id: t.int(), d: t.derived(t.int(), () => 0), ...extra },
            primaryKey: 'id' as never,
            ...more,
          })
        );
    expect(make({}, { indexes: [['d']] })).toThrow('d is derived');
    expect(make({}, { search: { d: 1 } })).toThrow('d is derived');
    expect(make({ e: t.derived(t.int(), () => 0).column() })).toThrow('e is derived');
    expect(make({ tags: t.derived(t.array(t.int()), () => []) }, { indexes: [{ path: 'tags', multi: true }] })).toThrow(
      'multi index tags is derived'
    );
    expect(make({ k: t.computed(t.int(), () => 0, { deps: ['d'] as any }) })).toThrow('dependency d is derived');
  });
});
