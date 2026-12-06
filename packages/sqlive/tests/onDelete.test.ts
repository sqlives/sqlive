import { describe, expect, it } from 'vitest';
import { createDatabase, defineCollection, t } from '../src';
import type { CollectionSchema } from '../src';
import { NodeSqliteDriver } from '../src/node';

const projects = defineCollection({ fields: { id: t.int(), name: t.string() }, primaryKey: 'id' });
const users = defineCollection({ fields: { id: t.int(), name: t.string() }, primaryKey: 'id', cache: 'memory' });
const labels = defineCollection({ fields: { id: t.int(), name: t.string() }, primaryKey: 'id' });

const tasks = defineCollection({
  fields: {
    id: t.int(),
    project_id: t.int(),
    title: t.string(),
    assignee_id: t.int().nullable(),
    label_ids: t.array(t.int()),
  },
  primaryKey: 'id',
  indexes: [['project_id'], ['assignee_id'], { path: 'label_ids', multi: true }],
  relations: {
    project: { from: 'projects', by: 'project_id', onDelete: 'cascade' },
    assignee: { from: 'users', by: 'assignee_id', onDelete: 'setNull' },
    labels: { from: 'labels', by: 'label_ids', many: true, onDelete: 'setNull' },
  },
});

const comments = defineCollection({
  fields: { id: t.int(), task_id: t.int(), author_id: t.int(), body: t.string() },
  primaryKey: 'id',
  indexes: [['task_id']],
  relations: {
    task: { from: 'tasks', by: 'task_id', onDelete: 'cascade' },
    // No onDelete: a removed author leaves the comment as it is.
    author: { from: 'users', by: 'author_id' },
  },
});

const collections = { projects, users, labels, tasks, comments };

const open = async () => {
  const db = await createDatabase({ driver: new NodeSqliteDriver(), collections });
  await db.batch((tx) => {
    tx.collection('projects').bulkUpsert([
      { id: 1, name: 'Atlas' },
      { id: 2, name: 'Beacon' },
    ]);
    tx.collection('users').bulkUpsert([
      { id: 1, name: 'Ann' },
      { id: 2, name: 'Bo' },
    ]);
    tx.collection('labels').bulkUpsert([
      { id: 1, name: 'bug' },
      { id: 2, name: 'docs' },
      { id: 3, name: 'perf' },
    ]);
    tx.collection('tasks').bulkUpsert([
      { id: 1, project_id: 1, title: 'a', assignee_id: 1, label_ids: [1, 2, 1] },
      { id: 2, project_id: 1, title: 'b', assignee_id: 2, label_ids: [2, 3] },
      { id: 3, project_id: 2, title: 'c', assignee_id: 1, label_ids: [] },
    ]);
    tx.collection('comments').bulkUpsert([
      { id: 1, task_id: 1, author_id: 1, body: 'x' },
      { id: 2, task_id: 2, author_id: 2, body: 'y' },
      { id: 3, task_id: 3, author_id: 1, body: 'z' },
    ]);
  });
  return db;
};

const ids = (docs: { id: number }[]) => docs.map((d) => d.id).sort((a, b) => a - b);
const settle = () => new Promise((resolve) => setTimeout(resolve, 10));

describe('onDelete', () => {
  it("cascades, through every level, in the removal's transaction", async () => {
    const db = await open();
    await db.collection('projects').remove(1);
    expect(ids(await db.collection('tasks').find())).toEqual([3]);
    expect(ids(await db.collection('comments').find())).toEqual([3]);
  });

  it('cascades from removeWhere and removeByIds alike', async () => {
    const db = await open();
    await db.collection('tasks').removeWhere({ selector: { project_id: 1 } });
    expect(ids(await db.collection('comments').find())).toEqual([3]);
    await db.collection('tasks').removeByIds([3]);
    expect(await db.collection('comments').count()).toBe(0);
  });

  it('sets a single key to null, and takes a key out of an array', async () => {
    const db = await open();
    await db.collection('users').remove(1);
    await db.collection('labels').removeByIds([2]);
    const docs = await db.collection('tasks').find({ sort: [{ id: 'asc' }] });
    expect(docs.map((d) => d.assignee_id)).toEqual([null, 2, null]);
    expect(docs.map((d) => d.label_ids)).toEqual([[1, 1], [3], []]);
    expect(ids(await db.collection('tasks').find({ selector: { assignee_id: 1 } }))).toEqual([]);
    expect(ids(await db.collection('tasks').find({ selector: { label_ids: { $in: [2] } } }))).toEqual([]);
    // No onDelete on the author: the comments keep it.
    expect((await db.collection('comments').find()).map((c) => c.author_id).sort()).toEqual([1, 1, 2]);
  });

  it('tells the live queries of the other collections', async () => {
    const db = await open();
    const seen: number[][] = [];
    const stop = db
      .collection('comments')
      .live({ sort: [{ id: 'asc' }] })
      .subscribe((docs) => seen.push(ids(docs)));
    const assigned: (number | null)[][] = [];
    const stop2 = db
      .collection('tasks')
      .live({ sort: [{ id: 'asc' }] })
      .subscribe((docs) => assigned.push(docs.map((d) => d.assignee_id)));
    await settle();
    await db.collection('projects').remove(2);
    await db.collection('users').remove(2);
    await settle();
    expect(seen.at(-1)).toEqual([1, 2]);
    expect(assigned.at(-1)).toEqual([1, null]);
    stop();
    stop2();
  });

  it('runs inside a batch, before the removal', async () => {
    const db = await open();
    await db.batch((tx) => {
      tx.collection('projects').remove(1);
      tx.collection('labels').remove(3);
    });
    expect(ids(await db.collection('tasks').find())).toEqual([3]);
    expect(ids(await db.collection('comments').find())).toEqual([3]);
  });

  it('does nothing to a document whose key is not removed', async () => {
    const db = await open();
    await db.collection('projects').remove(99);
    await db.collection('users').removeWhere({ selector: { name: 'nobody' } });
    expect(await db.collection('tasks').count()).toBe(3);
    expect((await db.collection('tasks').get(1))!.assignee_id).toBe(1);
  });

  describe('is checked when the database opens', () => {
    const parent = defineCollection({ fields: { id: t.int() }, primaryKey: 'id' });
    const openWith = (child: CollectionSchema, more: Record<string, CollectionSchema> = {}) =>
      createDatabase({ driver: new NodeSqliteDriver(), collections: { parent, child, ...more } });

    it('needs an index to find the documents that refer to a removed one', async () => {
      const child = defineCollection({
        fields: { id: t.int(), parent_id: t.int(), tags: t.array(t.int()) },
        primaryKey: 'id',
        relations: { parent: { from: 'parent', by: 'parent_id', onDelete: 'cascade' } },
      });
      await expect(openWith(child)).rejects.toThrow(/needs an index that starts with parent_id/);
      const many = defineCollection({
        fields: { id: t.int(), tags: t.array(t.int()) },
        primaryKey: 'id',
        relations: { tagDocs: { from: 'parent', by: 'tags', many: true, onDelete: 'setNull' } },
      });
      await expect(openWith(many)).rejects.toThrow(/needs a multi index on tags/);
    });

    it('needs a nullable field for setNull', async () => {
      const child = defineCollection({
        fields: { id: t.int(), parent_id: t.int() },
        primaryKey: 'id',
        indexes: [['parent_id']],
        relations: { parent: { from: 'parent', by: 'parent_id', onDelete: 'setNull' } },
      });
      await expect(openWith(child)).rejects.toThrow(/needs parent_id to be nullable/);
    });

    it('refuses a cascade that comes back to where it started', async () => {
      const self = defineCollection({
        fields: { id: t.int(), parent_id: t.int() },
        primaryKey: 'id',
        indexes: [['parent_id']],
        relations: { parent: { from: 'child', by: 'parent_id', onDelete: 'cascade' } },
      });
      await expect(openWith(self)).rejects.toThrow(/makes a cycle: child -> child/);
      const a = defineCollection({
        fields: { id: t.int(), b_id: t.int() },
        primaryKey: 'id',
        indexes: [['b_id']],
        relations: { b: { from: 'b', by: 'b_id', onDelete: 'cascade' } },
      });
      const b = defineCollection({
        fields: { id: t.int(), a_id: t.int() },
        primaryKey: 'id',
        indexes: [['a_id']],
        relations: { a: { from: 'child', by: 'a_id', onDelete: 'cascade' } },
      });
      await expect(openWith(a, { b })).rejects.toThrow(/makes a cycle/);
    });
  });
});
