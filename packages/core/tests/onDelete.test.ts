import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createDatabase, defineCollection, t } from '../src';
import type { CollectionSchema } from '../src';
import { NodeSqliteDriver } from '../src/node';

const projects = defineCollection({ fields: { id: t.int(), name: t.string() }, primaryKey: 'id' });
const users = defineCollection({ fields: { id: t.int(), name: t.string() }, primaryKey: 'id', cache: 'memory' });
const labels = defineCollection({ fields: { id: t.int(), name: t.string() }, primaryKey: 'id' });

const taskShape = () => ({
  fields: {
    id: t.int(),
    project_id: t.int(),
    title: t.string(),
    assignee_id: t.int().nullable(),
    label_ids: t.array(t.int()),
  },
  primaryKey: 'id' as const,
  indexes: [['project_id'], ['assignee_id'], { path: 'label_ids', multi: true }],
});

const tasks = defineCollection({
  ...taskShape(),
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

  describe('set to a value', () => {
    // "No owner" is 0, not null: a filter on it can use an index.
    const owned = (onDelete: any) =>
      defineCollection({
        fields: { id: t.int(), owner_id: t.int() },
        primaryKey: 'id',
        indexes: [['owner_id']],
        relations: { owner: { from: 'users', by: 'owner_id', onDelete } },
      });
    const openOwned = async (onDelete: any) => {
      const db = await createDatabase({
        driver: new NodeSqliteDriver(),
        collections: { users, notes: owned(onDelete) },
        onDeleteChunkSize: 2,
      });
      await db.batch((tx) => {
        tx.collection('users').bulkUpsert([
          { id: 0, name: 'Zero' },
          { id: 1, name: 'Ann' },
          { id: 2, name: 'Bo' },
        ]);
        tx.collection('notes').bulkUpsert([
          { id: 1, owner_id: 1 },
          { id: 2, owner_id: 2 },
          { id: 3, owner_id: 1 },
          { id: 4, owner_id: 0 },
          { id: 5, owner_id: 1 },
        ]);
      });
      return db;
    };
    const owners = async (db: Awaited<ReturnType<typeof openOwned>>) =>
      (await db.collection('notes').find({ sort: [{ id: 'asc' }] })).map((n) => n.owner_id);

    it('writes the value in place of a removed key', async () => {
      const db = await openOwned({ action: 'set', value: 0 });
      await db.collection('users').remove(1);
      expect(await owners(db)).toEqual([0, 2, 0, 0, 0]);
      expect(await db.collection('notes').count({ selector: { owner_id: 0 } })).toBe(4);
      await db.close();
    });

    it('writes it a chunk at a time when deferred', async () => {
      const db = await openOwned({ action: 'set', value: 0, deferred: true });
      await db.collection('users').remove(1);
      await db.onDeleteSettled();
      expect(await owners(db)).toEqual([0, 2, 0, 0, 0]);
      await db.close();
    });

    it('ends when the removed key is the value itself', async () => {
      const db = await openOwned({ action: 'set', value: 0, deferred: true });
      await db.collection('users').remove(0);
      await db.onDeleteSettled();
      expect(await owners(db)).toEqual([1, 2, 1, 0, 1]);
      expect(await db.sql`SELECT * FROM _sqlive_ondelete`).toEqual([]);
      await db.close();
    });

    it('needs a value, and a single key', async () => {
      await expect(openOwned({ action: 'set' })).rejects.toThrow(/onDelete 'set' needs a value/);
      await expect(openOwned({ action: 'set', value: null })).rejects.toThrow(/needs a value/);
      await expect(openOwned({ action: 'set', value: '0' })).rejects.toThrow(/needs a number value for owner_id/);
      const many = defineCollection({
        fields: { id: t.int(), owner_ids: t.array(t.int()) },
        primaryKey: 'id',
        indexes: [{ path: 'owner_ids', multi: true }],
        relations: { owners: { from: 'users', by: 'owner_ids', many: true, onDelete: { action: 'set', value: 0 } } },
      });
      await expect(createDatabase({ driver: new NodeSqliteDriver(), collections: { users, many } })).rejects.toThrow(
        /cannot be used with many/
      );
    });
  });

  describe('deferred', () => {
    const deferredTasks = defineCollection({
      ...taskShape(),
      relations: {
        project: { from: 'projects', by: 'project_id', onDelete: { action: 'cascade', deferred: true } },
        assignee: { from: 'users', by: 'assignee_id', onDelete: { action: 'setNull', deferred: true } },
        labels: { from: 'labels', by: 'label_ids', many: true, onDelete: { action: 'setNull', deferred: true } },
      },
    });
    const deferred = { projects, users, labels, tasks: deferredTasks, comments };
    const jobs = async (db: Awaited<ReturnType<typeof openDeferred>>) =>
      (await db.sql`SELECT child, relation, key FROM _sqlive_ondelete ORDER BY id`).map((r) => [
        r.child,
        r.relation,
        r.key,
      ]);
    const many = Array.from({ length: 40 }, (_, i) => ({
      id: 100 + i,
      project_id: 2,
      title: `t${i}`,
      assignee_id: 2,
      label_ids: [3, 2],
    }));
    const openDeferred = async (filename?: string, chunk = 3) => {
      const db = await createDatabase({
        driver: new NodeSqliteDriver({ filename }),
        collections: deferred,
        onDeleteChunkSize: chunk,
      });
      return db;
    };
    const seed = async (db: Awaited<ReturnType<typeof openDeferred>>) => {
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
          ...many,
        ]);
        tx.collection('comments').bulkUpsert([
          { id: 1, task_id: 1, author_id: 1, body: 'x' },
          { id: 2, task_id: 100, author_id: 2, body: 'y' },
          { id: 3, task_id: 3, author_id: 1, body: 'z' },
        ]);
      });
    };

    it('commits the removal at once and the rest after, a chunk at a time', async () => {
      const db = await openDeferred();
      await seed(db);
      await db.collection('labels').remove(2);
      // Still there right after the removal: a note says what is left.
      expect(await jobs(db)).toEqual([['tasks', 'labels', 2]]);
      await db.onDeleteSettled();
      const docs = await db.collection('tasks').find({ sort: [{ id: 'asc' }] });
      expect(docs.slice(0, 3).map((d) => d.label_ids)).toEqual([[1, 1], [3], []]);
      expect(docs.slice(3).every((d) => d.label_ids.length === 1 && d.label_ids[0] === 3)).toBe(true);
      expect(await db.collection('tasks').count({ selector: { label_ids: { $in: [2] } } })).toBe(0);
      expect(await jobs(db)).toEqual([]);
      expect(db.stats.transactions).toBeGreaterThan(10);
    });

    it('cascades in chunks, with what cascades from each chunk in its transaction', async () => {
      const db = await openDeferred();
      await seed(db);
      await db.collection('projects').remove(2);
      expect(await db.collection('tasks').count()).toBe(43);
      await db.onDeleteSettled();
      expect(ids(await db.collection('tasks').find())).toEqual([1, 2]);
      // Comment 2 was on task 100 and comment 3 on task 3: the comments' cascade is not deferred.
      expect(ids(await db.collection('comments').find())).toEqual([1]);
    });

    it('notes only keys something refers to, from remove, removeWhere and batches', async () => {
      const db = await openDeferred();
      await seed(db);
      await db.collection('labels').insert({ id: 9, name: 'unused' });
      await db.batch((tx) => {
        tx.collection('labels').remove(9);
        tx.collection('users').removeWhere({ selector: { name: 'Ann' } });
      });
      expect(await jobs(db)).toEqual([['tasks', 'assignee', 1]]);
      await db.onDeleteSettled();
      expect(await db.collection('tasks').count({ selector: { assignee_id: 1 } })).toBe(0);
      expect((await db.collection('tasks').get(1))!.assignee_id).toBeNull();
    });

    it('lets other writes and live queries through between chunks', async () => {
      const db = await openDeferred(undefined, 1);
      await seed(db);
      const seen: number[] = [];
      const stop = db
        .collection('tasks')
        .live({ selector: { assignee_id: 2 } })
        .subscribe((docs) => seen.push(docs.length));
      await settle();
      await db.collection('users').remove(2);
      await db.collection('tasks').patch(3, { title: 'meanwhile' });
      // The write went through while most of the work was still left.
      expect(await db.collection('tasks').count({ selector: { assignee_id: 2 } })).toBeGreaterThan(20);
      await db.onDeleteSettled();
      await settle();
      expect(seen[0]).toBe(41);
      expect(seen.at(-1)).toBe(0);
      // The live query saw the work go down in steps, not in one jump.
      expect(seen.length).toBeGreaterThan(5);
      stop();
    });

    it('picks up work left unfinished when the database opens again', async () => {
      const dir = mkdtempSync(join(tmpdir(), 'sqlive-ondelete-'));
      const file = join(dir, 'db.sqlite');
      try {
        const db = await openDeferred(file, 1);
        await seed(db);
        await db.collection('labels').remove(3);
        await db.close();
        const again = await openDeferred(file, 1);
        expect((await jobs(again)).length).toBeLessThanOrEqual(1);
        await again.onDeleteSettled();
        expect(await again.collection('tasks').count({ selector: { label_ids: { $in: [3] } } })).toBe(0);
        expect(await jobs(again)).toEqual([]);
        await again.close();
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it('drops work a newer schema no longer defers', async () => {
      const dir = mkdtempSync(join(tmpdir(), 'sqlive-ondelete-'));
      const file = join(dir, 'db.sqlite');
      try {
        const db = await openDeferred(file, 1);
        await seed(db);
        await db.collection('users').remove(2);
        await db.close();
        // Same layout, the relation without onDelete: the note goes, the keys stay.
        const plain = await createDatabase({
          driver: new NodeSqliteDriver({ filename: file }),
          collections: {
            ...deferred,
            tasks: defineCollection({ ...taskShape(), relations: { assignee: { from: 'users', by: 'assignee_id' } } }),
          },
        });
        await plain.onDeleteSettled();
        expect(await plain.sql`SELECT COUNT(*) AS n FROM _sqlive_ondelete`).toEqual([{ n: 0 }]);
        expect(await plain.collection('tasks').count({ selector: { assignee_id: 2 } })).toBeGreaterThan(0);
        await plain.close();
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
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
