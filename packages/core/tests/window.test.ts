import { describe, expect, it } from 'vitest';
import { createDatabase, defineCollection, t } from '../src';
import type { DocOf, WindowQuery, WindowState } from '../src';
import { NodeSqliteDriver } from '../src/node';

const items = defineCollection({
  fields: { id: t.int(), group: t.int(), at: t.int(), title: t.string() },
  primaryKey: 'id',
  indexes: [['group', 'at']],
});
type Item = DocOf<typeof items>;

const SIZE = 10;
const sort = [{ at: 'desc' as const }];
const base = { selector: { group: 1 }, sort };

/** 95 items in group 1, newest first by `at`; some share an `at`, so the key breaks ties. */
const seed = Array.from({ length: 95 }, (_, i) => ({
  id: i + 1,
  group: 1,
  at: 1000 + Math.floor(i / 2),
  title: `#${i + 1}`,
}));

const open = async (driver = new NodeSqliteDriver()) => {
  const db = await createDatabase({ driver, collections: { items } });
  const col = db.collection('items');
  await col.bulkUpsert([...seed, { id: 500, group: 2, at: 5000, title: 'other group' }]);
  return col;
};

const until = async (check: () => boolean, what: string) => {
  for (let i = 0; i < 500; i++) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
  throw new Error(`timed out waiting for ${what}`);
};

const ready = (win: WindowQuery<Item>) => until(() => win.getSnapshot().status === 'ready', 'the window to answer');

const ids = (state: WindowState<Item>) => state.rows.map((row) => row.id);

/** Subscribes, and records every state. */
const watch = (win: WindowQuery<Item>) => {
  const states: WindowState<Item>[] = [];
  const stop = win.subscribe((state) => states.push(state));
  return { states, stop };
};

describe('collection.window', () => {
  it('needs a sort and sets the paging fields itself', async () => {
    const col = await open();
    expect(() => col.window({ selector: { group: 1 } }, { pageSize: SIZE })).toThrow(/needs a sort/);
    expect(() => col.window({ ...base, limit: 5 }, { pageSize: SIZE })).toThrow(/sets limit/);
    expect(() => col.window(base, { pageSize: 0 })).toThrow(/pageSize/);
  });

  it('starts at the top with one page and nothing runs before a subscriber', async () => {
    const col = await open();
    const all = await col.find(base);
    const win = col.window(base, { pageSize: SIZE });
    expect(win.getSnapshot().status).toBe('loading');
    const { stop } = watch(win);
    await ready(win);
    const state = win.getSnapshot();
    expect(ids(state)).toEqual(all.slice(0, SIZE).map((d) => d.id));
    expect(state).toMatchObject({ offset: 0, rowCount: SIZE, hasMore: true });
    expect(state.query.limit).toBe(SIZE + 1);
    stop();
  });

  it('range: jumps to pages never loaded and reads only those pages live', async () => {
    const col = await open();
    const all = await col.find(base);
    const win = col.window(base, { pageSize: SIZE });
    const { stop } = watch(win);
    await ready(win);

    await win.moveTo(40, 59);
    await ready(win);
    let state = win.getSnapshot();
    expect(ids(state)).toEqual(all.slice(40, 60).map((d) => d.id));
    expect(state.offset).toBe(40);
    expect(state.range).toMatchObject({ firstPage: 4, pageCount: 2 });
    expect(state.query.startAfter).toEqual(col.cursorOf(all[39], sort));
    expect(state.query.limit).toBe(2 * SIZE + 1);
    expect(state.rowCount).toBe(60);

    // Back to a page passed over: its start was learned by the jump.
    await win.moveTo(20, 29);
    await ready(win);
    state = win.getSnapshot();
    expect(ids(state)).toEqual(all.slice(20, 30).map((d) => d.id));
    // The scrollbar keeps the length seen so far.
    expect(state.rowCount).toBe(60);
    stop();
  });

  it('range: the end of the list gives its exact length, and past it the window stays', async () => {
    const col = await open();
    const win = col.window(base, { pageSize: SIZE });
    const { stop } = watch(win);
    await ready(win);
    await win.moveTo(90, 99);
    await ready(win);
    let state = win.getSnapshot();
    expect(ids(state)).toHaveLength(5);
    expect(state).toMatchObject({ offset: 90, hasMore: false, rowCount: 95 });

    await win.moveTo(300, 309);
    await ready(win);
    state = win.getSnapshot();
    expect(state.offset).toBe(90);
    stop();
  });

  it('range: new rows at the top do not shift a scrolled window, until it is back at the top', async () => {
    const col = await open();
    const win = col.window(base, { pageSize: SIZE });
    const { stop } = watch(win);
    await ready(win);
    const top = ids(win.getSnapshot());

    await win.moveTo(20, 29);
    await ready(win);
    const scrolled = ids(win.getSnapshot());
    await col.upsert({ id: 900, group: 1, at: 9000, title: 'new' });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(ids(win.getSnapshot())).toEqual(scrolled);

    // Still away from the top, but on the first page: it is counted from the pinned head.
    await win.moveTo(5, 14);
    await ready(win);
    expect(win.getSnapshot().query.startAt).toBeDefined();
    expect(ids(win.getSnapshot()).slice(0, SIZE)).toEqual(top);

    await win.moveTo(0, 9);
    await ready(win);
    expect(ids(win.getSnapshot())[0]).toBe(900);
    stop();
  });

  it('range: rows of the window follow writes, and untouched rows keep their identity', async () => {
    const col = await open();
    const all = await col.find(base);
    const win = col.window(base, { pageSize: SIZE });
    const { stop } = watch(win);
    await ready(win);
    await win.moveTo(30, 39);
    await ready(win);
    const before = win.getSnapshot();

    await col.patch(all[33].id, { title: 'renamed' });
    await until(() => win.getSnapshot().rows[3]?.title === 'renamed', 'the patch to show');
    const after = win.getSnapshot();
    expect(after.rows[0]).toBe(before.rows[0]);
    expect(after.rows[3]).not.toBe(before.rows[3]);

    await col.remove(all[35].id);
    await until(() => !ids(win.getSnapshot()).includes(all[35].id), 'the removal to show');
    const expected = (await col.find({ ...base, startAfter: col.cursorOf(all[29], sort), limit: SIZE })).map(
      (d) => d.id
    );
    expect(ids(win.getSnapshot())).toEqual(expected);
    stop();
  });

  it('grow: one query from the top whose limit only grows', async () => {
    const col = await open();
    const all = await col.find(base);
    const win = col.window(base, { pageSize: SIZE, mode: 'grow' });
    const { stop } = watch(win);
    await ready(win);
    await win.moveTo(15, 25);
    await ready(win);
    let state = win.getSnapshot();
    expect(ids(state)).toEqual(all.slice(0, 30).map((d) => d.id));
    expect(state).toMatchObject({ offset: 0, rowCount: 30, hasMore: true });
    expect(state.query.startAfter).toBeUndefined();

    await win.moveTo(0, 5);
    state = win.getSnapshot();
    expect(state.range.pageCount).toBe(3);
    stop();
  });

  it('tells its listeners when a move starts and when it is answered', async () => {
    const col = await open();
    const win = col.window(base, { pageSize: SIZE });
    const { states, stop } = watch(win);
    await ready(win);
    await win.moveTo(20, 29);
    await ready(win);
    expect(states.map((s) => `${s.status}@${s.range.firstPage}`)).toEqual([
      'loading@0',
      'ready@0',
      'loading@2',
      'ready@2',
    ]);
    // Until the move is answered the rows on show stay.
    expect(states[2].rows).toBe(states[1].rows);
    stop();
  });

  it('drops a move overtaken by a later one', async () => {
    const col = await open();
    const win = col.window(base, { pageSize: SIZE });
    const { stop } = watch(win);
    await ready(win);
    await win.moveTo(20, 29);
    await ready(win);
    // The first move has to read the pages before it; the second is decided at once.
    const slow = win.moveTo(70, 79);
    const quick = win.moveTo(0, 9);
    await Promise.all([slow, quick]);
    await ready(win);
    expect(win.getSnapshot().range).toEqual({ firstPage: 0, pageCount: 1 });
    stop();
  });

  it('stops with its last listener and starts again from the top', async () => {
    const col = await open();
    const win = col.window(base, { pageSize: SIZE });
    const first = watch(win);
    const second = watch(win);
    await ready(win);
    await win.moveTo(40, 49);
    await ready(win);
    first.stop();
    expect(win.getSnapshot().offset).toBe(40);
    second.stop();
    expect(win.getSnapshot().status).toBe('loading');

    const again = watch(win);
    await ready(win);
    expect(win.getSnapshot().offset).toBe(0);
    expect(again.states.at(-1)!.rows).toHaveLength(SIZE);
    again.stop();
  });

  it('reports an error of its query to the error listener and in its state', async () => {
    const driver = new NodeSqliteDriver();
    const col = await open(driver);
    const win = col.window(base, { pageSize: SIZE });
    const errors: unknown[] = [];
    const statuses: string[] = [];
    driver.failOn = 'SELECT';
    const stop = win.subscribe(
      (state) => statuses.push(state.status),
      (err) => errors.push(err)
    );
    await until(() => win.getSnapshot().status === 'error', 'the error');
    expect(String(errors[0])).toContain('forced failure');
    // A store that listens only to states (useSyncExternalStore) sees the error too.
    expect(statuses).toEqual(['loading', 'error']);
    stop();
  });
});
