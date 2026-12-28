import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createDatabase, defineCollection, t } from '../src';
import type { ExecuteOptions, SharedChanges, SqlDriver, SqlStatement, TableChange } from '../src';
import { NodeSqliteDriver } from '../src/node';

const notes = defineCollection({
  fields: { id: t.int(), folder: t.int(), at: t.int(), text: t.string() },
  primaryKey: 'id',
  indexes: [['folder', 'at']],
});

/** Connections to one file, each told what the others commit: tabs, without a browser. */
class Bus {
  private readonly listeners = new Set<{ from: SharedNode; listener: (changes: TableChange[]) => void }>();
  published: TableChange[][] = [];
  send(from: SharedNode, changes: TableChange[]) {
    this.published.push(changes);
    // Asynchronous, like a BroadcastChannel.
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
      publish: (changes) => bus.send(this, changes),
      subscribe: (listener) => bus.add(this, listener),
    };
  }
  /** Runs before the next transaction: a write from elsewhere, landing between a read and a commit. */
  beforeTransaction?: () => Promise<void>;
  async execute(statements: SqlStatement[], options?: ExecuteOptions) {
    if (options?.transaction && this.beforeTransaction) await this.beforeTransaction();
    return this.inner.execute(statements, options);
  }
  close() {
    return this.inner.close();
  }
  destroy() {
    return this.inner.close();
  }
}

let dir: string | undefined;
afterEach(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = undefined;
});

const open = async () => {
  dir = mkdtempSync(join(tmpdir(), 'sqlive-shared-'));
  const file = join(dir, 'db.sqlite');
  const bus = new Bus();
  const drivers = [new SharedNode(file, bus), new SharedNode(file, bus)];
  const a = await createDatabase({ driver: drivers[0], collections: { notes } });
  const b = await createDatabase({ driver: drivers[1], collections: { notes } });
  return { a, b, bus, drivers };
};

const watch = (live: { subscribe: (fn: (docs: any[]) => void) => () => void }) => {
  const seen: any[][] = [];
  const stop = live.subscribe((docs) => seen.push(docs));
  return { seen, stop, last: () => seen.at(-1) };
};

describe('a database shared between connections', () => {
  it("keeps live queries current with the other connection's writes", async () => {
    const { a, b } = await open();
    const list = watch(b.collection('notes').live({ selector: { folder: 1 }, sort: [{ at: 'desc' }], limit: 3 }));
    await expect.poll(() => list.seen.length).toBe(1);

    await a.collection('notes').bulkUpsert([1, 2, 3, 4].map((id) => ({ id, folder: 1, at: id, text: `#${id}` })));
    await expect.poll(() => list.last()?.map((d) => d.id)).toEqual([4, 3, 2]);

    // Answered from the rows read back, not by re-running the list.
    const before = b.stats.requery;
    await a.collection('notes').patch(2, { at: 10, text: 'moved up' });
    await expect.poll(() => list.last()?.map((d) => d.id)).toEqual([2, 4, 3]);
    expect(list.last()![0].text).toBe('moved up');
    await a.collection('notes').remove(4);
    await expect.poll(() => list.last()?.map((d) => d.id)).toEqual([2, 3, 1]);
    expect(b.stats.requery).toBe(before);

    list.stop();
    await a.close();
    await b.close();
  });

  it('tells the others which keys changed, and "many" past the limit', async () => {
    const { a, b, bus } = await open();
    const list = watch(b.collection('notes').live({ sort: [{ at: 'asc' }], limit: 2 }));
    await expect.poll(() => list.seen.length).toBe(1);
    await a.collection('notes').upsert({ id: 7, folder: 1, at: 7, text: 'x' });
    expect(bus.published.at(-1)).toEqual([{ table: 'notes', keys: ['7'] }]);

    const many = Array.from({ length: 2500 }, (_, i) => ({ id: 100 + i, folder: 2, at: i, text: '' }));
    await a.collection('notes').bulkUpsert(many);
    expect(bus.published.at(-1)).toEqual([{ table: 'notes', keys: null }]);
    await expect.poll(() => list.last()?.map((d) => d.id)).toEqual([100, 101]);

    list.stop();
    await a.close();
    await b.close();
  });

  it('modify reads again when another connection wrote between its read and its write', async () => {
    const { a, b, drivers } = await open();
    await a.collection('notes').upsert({ id: 1, folder: 1, at: 1, text: 'first' });
    const list = watch(b.collection('notes').live({ selector: { folder: 1 } }));
    // Right before a's next transaction, b changes the row a has just read.
    drivers[0].beforeTransaction = async () => {
      drivers[0].beforeTransaction = undefined;
      await b.collection('notes').patch(1, { at: 7 });
    };
    const seen: number[] = [];
    const doc = await a.collection('notes').modify(1, (note) => {
      seen.push(note!.at);
      return { ...note!, text: `${note!.text} + edit` };
    });
    // The first try saw at = 1 and was not written; the second built on b's write.
    expect(seen).toEqual([1, 7]);
    expect(doc).toMatchObject({ at: 7, text: 'first + edit' });
    expect(await b.collection('notes').get(1)).toMatchObject({ at: 7, text: 'first + edit' });
    await expect.poll(() => list.last()?.[0]?.text).toBe('first + edit');
    list.stop();
    await a.close();
    await b.close();
  });

  it('modify does not bring back a document another connection removed meanwhile', async () => {
    const { a, b, drivers } = await open();
    await a.collection('notes').upsert({ id: 1, folder: 1, at: 1, text: 'first' });
    drivers[0].beforeTransaction = async () => {
      drivers[0].beforeTransaction = undefined;
      await b.collection('notes').remove(1);
    };
    expect(await a.collection('notes').modify(1, (doc) => doc && { ...doc, text: 'edited' })).toBeNull();
    expect(await b.collection('notes').get(1)).toBeNull();
    await a.close();
    await b.close();
  });

  it('bulkModify reads again only what another connection wrote between its read and its write', async () => {
    const { a, b, drivers } = await open();
    const note = (id: number, text: string) => ({ id, folder: 1, at: id, text });
    await a.collection('notes').bulkUpsert([note(1, 'one'), note(2, 'two'), note(3, 'three')]);
    const list = watch(b.collection('notes').live({ selector: { folder: 1 }, sort: [{ at: 'asc' }] }));
    // After a has read the four of them, b changes 2, removes 3 and creates 4.
    drivers[0].beforeTransaction = async () => {
      drivers[0].beforeTransaction = undefined;
      await b.collection('notes').patch(2, { text: 'two by b' });
      await b.collection('notes').remove(3);
      await b.collection('notes').upsert(note(4, 'four by b'));
    };
    const seen: [number, string | undefined][] = [];
    const result = await a.collection('notes').bulkModify([1, 2, 3, 4], (doc, id) => {
      seen.push([id, doc?.text]);
      return { ...note(id, 'new'), ...doc, folder: 1, text: `${doc?.text ?? 'new'} + a` };
    });
    expect(seen).toEqual([
      [1, 'one'],
      [2, 'two'],
      [3, 'three'],
      [4, undefined],
      [2, 'two by b'],
      [3, undefined],
      [4, 'four by b'],
    ]);
    const texts = ['one + a', 'two by b + a', 'new + a', 'four by b + a'];
    expect(result.map((doc) => doc!.text)).toEqual(texts);
    await expect.poll(() => list.last()?.map((doc) => doc.text)).toEqual(texts);
    list.stop();
    await a.close();
    await b.close();
  });

  it('upsert with ifNewer does not undo a newer write from another connection', async () => {
    const { a, b } = await open();
    await a.collection('notes').upsert({ id: 1, folder: 1, at: 10, text: 'new' });
    expect(await b.collection('notes').upsert({ id: 1, folder: 1, at: 5, text: 'late' }, { ifNewer: 'at' })).toBe(
      false
    );
    expect((await a.collection('notes').get(1))!.text).toBe('new');
    await a.close();
    await b.close();
  });

  it('still answers its own live queries, and parses documents only when someone reads them', async () => {
    const { a, b } = await open();
    const col = a.collection('notes');
    // No live query yet: the write is still reported, its documents unparsed.
    await col.upsert({ id: 1, folder: 1, at: 1, text: 'one' });
    const list = watch(col.live({ selector: { folder: 1 }, sort: [{ at: 'asc' }] }));
    await expect.poll(() => list.last()?.length).toBe(1);
    await col.upsert({ id: 2, folder: 1, at: 2, text: 'two' });
    await expect.poll(() => list.last()?.map((d) => d.text)).toEqual(['one', 'two']);
    list.stop();
    await a.close();
    await b.close();
  });
});
