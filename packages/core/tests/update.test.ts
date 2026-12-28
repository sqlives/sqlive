import { describe, expect, it } from 'vitest';
import { createDatabase, defineCollection, t } from '../src';
import { NodeSqliteDriver } from '../src/node';

const tasks = defineCollection({
  fields: { id: t.int(), title: t.string(), label_ids: t.array(t.int()) },
  primaryKey: 'id',
  indexes: [{ path: 'label_ids', multi: true }],
});

const open = async () => {
  const db = await createDatabase({ driver: new NodeSqliteDriver(), collections: { tasks } });
  await db.collection('tasks').bulkUpsert([
    { id: 1, title: 'a', label_ids: [1, 2, 1] },
    { id: 2, title: 'b', label_ids: [2, 3] },
    { id: 3, title: 'c', label_ids: [] },
  ]);
  return db;
};

const ids = (docs: { id: number }[]) => docs.map((d) => d.id).sort((a, b) => a - b);

describe('$pull', () => {
  it('takes every copy of a value or of each of { $in } out, keeping the order of the rest', async () => {
    const db = await open();
    const tasks = db.collection('tasks');
    await tasks.update({ selector: { id: 1 } }, { $pull: { label_ids: 1 } });
    expect((await tasks.get(1))!.label_ids).toEqual([2]);
    await tasks.update({}, { $pull: { label_ids: { $in: [2, 9] } } });
    expect((await tasks.find({ sort: [{ id: 'asc' }] })).map((d) => d.label_ids)).toEqual([[], [3], []]);
  });

  it('keeps the multi index current', async () => {
    const db = await open();
    const tasks = db.collection('tasks');
    await tasks.update({}, { $pull: { label_ids: 2 } });
    expect(ids(await tasks.find({ selector: { label_ids: { $in: [2] } } }))).toEqual([]);
    expect(ids(await tasks.find({ selector: { label_ids: { $in: [1, 3] } } }))).toEqual([1, 2]);
  });

  it('leaves a document without the array, or with something else there, as it is', async () => {
    const things = defineCollection({ fields: { id: t.int(), list: t.json().optional() }, primaryKey: 'id' });
    const db = await createDatabase({ driver: new NodeSqliteDriver(), collections: { things } });
    const c = db.collection('things');
    await c.bulkUpsert([
      { id: 1 },
      { id: 2, list: 'text' },
      { id: 3, list: null },
      { id: 4, list: ['a', 1, { k: 1 }, [1], true, 'a'] },
    ]);
    await c.update({}, { $pull: { list: { $in: ['a', 1] } } });
    const docs = await c.find({ sort: [{ id: 'asc' }] });
    expect(docs.map((d) => d.list)).toEqual([undefined, 'text', null, [{ k: 1 }, [1], true]]);
  });

  it('works where the update must read the document, for a computed field', async () => {
    const counted = defineCollection({
      fields: {
        id: t.int(),
        tags: t.array(t.string()),
        count: t.computed(t.int(), (doc: { tags?: string[] }) => doc.tags?.length ?? 0, { inResult: true }),
      },
      primaryKey: 'id',
    });
    const db = await createDatabase({ driver: new NodeSqliteDriver(), collections: { counted } });
    const c = db.collection('counted');
    await c.upsert({ id: 1, tags: ['a', 'b', 'a'] } as any);
    const [doc] = await c.update({ selector: { id: 1 } }, { $pull: { tags: 'a' } });
    expect(doc).toMatchObject({ tags: ['b'], count: 1 });
  });

  it('refuses another operator on the same field, a field that is not an array, and other operands', async () => {
    const db = await open();
    const tasks = db.collection('tasks');
    await expect(tasks.update({}, { $pull: { label_ids: 1 }, $set: { label_ids: [] } })).rejects.toThrow(
      /\$set changes the same field/
    );
    await expect(tasks.update({}, { $pull: { title: 'a' } as any })).rejects.toThrow(/not an array/);
    await expect(tasks.update({}, { $pull: { label_ids: { id: 1 } } as any })).rejects.toThrow(/\{ \$in/);
  });
});
