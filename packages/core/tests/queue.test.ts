import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createDatabase } from '../src';
import type { PendingWrite, Plugin } from '../src';
import { NodeSqliteDriver } from '../src/node';
import { collections } from './fixtures';
import { WasmMemoryDriver } from './wasmDriver';

const dirs: string[] = [];
const tempFile = () => {
  const dir = mkdtempSync(join(tmpdir(), 'sqlive-queue-'));
  dirs.push(dir);
  return join(dir, 'queue.sqlite');
};
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

const open = (driver = new NodeSqliteDriver(), plugins: Plugin[] = []) =>
  createDatabase({ driver, collections, queues: true, plugins });

const items = (count: number) => Array.from({ length: count }, (_, i) => ({ payload: `{"i":${i}}` }));

describe('queue', () => {
  it('hands out increasing seqs and reads the oldest first', async () => {
    const db = await open();
    const q = db.queue('events');
    const first = await q.append(items(3));
    const second = await q.append([{ payload: 'd' }]);
    expect(first).toEqual([1, 2, 3]);
    expect(second).toEqual([4]);

    expect(await q.peek(2)).toEqual([
      { seq: 1, payload: '{"i":0}' },
      { seq: 2, payload: '{"i":1}' },
    ]);
    // Past the records a consumer still holds.
    expect((await q.peek(10, { after: 2 })).map((r) => r.seq)).toEqual([3, 4]);
    expect((await q.peek(1, { after: 3 }))[0]).toEqual({ seq: 4, payload: 'd' });
    expect(await q.append([])).toEqual([]);
  });

  it('keeps bytes as bytes', async () => {
    const db = await open();
    const q = db.queue<Uint8Array>('bytes');
    const bytes = new Uint8Array([0, 1, 2, 255]);
    await q.append([{ payload: bytes }]);
    const [a] = await q.peek(1);
    expect(a.payload).toBeInstanceOf(Uint8Array);
    expect(new Uint8Array(a.payload)).toEqual(bytes);
    await expect(db.queue('bad').append([{ payload: { not: 'text' } as any }])).rejects.toThrow(
      /string or a Uint8Array/
    );
  });

  it('acks scattered seqs, and only of its own queue', async () => {
    const db = await open();
    const a = db.queue('a');
    const b = db.queue('b');
    const seqsA = await a.append(items(6));
    const seqsB = await b.append(items(2));
    // One seq for the database: unique across queues.
    expect(new Set([...seqsA, ...seqsB]).size).toBe(8);

    await a.ack([seqsA[0], seqsA[2], seqsA[4], ...seqsB, 999]);
    expect((await a.peek(10)).map((r) => r.seq)).toEqual([seqsA[1], seqsA[3], seqsA[5]]);
    expect(await b.size()).toBe(2);
    await a.ack([]);
  });

  it('acks more seqs than SQLite binds in one statement', async () => {
    const db = await open();
    const q = db.queue('big');
    const seqs = await q.append(items(40_000));
    await q.ack(seqs.slice(0, 39_999));
    expect(await q.size()).toBe(1);
  });

  it('never hands a seq out twice: not after acking everything, clearing, or reopening', async () => {
    const file = tempFile();
    let db = await open(new NodeSqliteDriver({ filename: file }));
    let q = db.queue('events');
    const seqs = await q.append(items(5));
    await q.ack(seqs);
    expect(await q.append(items(1))).toEqual([6]);
    await q.clear();
    expect(await q.size()).toBe(0);
    expect(await q.append(items(1))).toEqual([7]);
    await q.clear();
    await db.compact();
    await db.close();

    db = await open(new NodeSqliteDriver({ filename: file }));
    q = db.queue('events');
    expect(await q.size()).toBe(0);
    expect(await q.append(items(1))).toEqual([8]);
    await db.close();
  });

  it('gives two connections on one file seqs of their own', async () => {
    const file = tempFile();
    const one = await open(new NodeSqliteDriver({ filename: file }));
    const two = await open(new NodeSqliteDriver({ filename: file }));
    const seqs: number[] = [];
    for (let i = 0; i < 5; i++) {
      seqs.push(...(await one.queue('events').append(items(3))));
      seqs.push(...(await two.queue('events').append(items(2))));
    }
    expect(new Set(seqs).size).toBe(25);
    expect(await one.queue('events').size()).toBe(25);
    await one.close();
    await two.close();
  });

  it('sizes and measures payloads', async () => {
    const db = await open();
    const q = db.queue('events');
    await q.append([...items(9), { payload: 'chào' }]);
    await db.queue('other').append(items(5));
    expect(await q.size()).toBe(10);
    // UTF-8 bytes: "chào" is five.
    expect(await q.bytes()).toBe(9 * '{"i":0}'.length + 5);
    expect(await db.queue('empty').size()).toBe(0);
    expect(await db.queue('empty').bytes()).toBe(0);
  });

  it('lists the queues that hold records, with their stats', async () => {
    const db = await open();
    expect(await db.queueNames()).toEqual([]);
    expect(await db.queueStats()).toEqual({});

    await db.queue('rsm:2').append(items(3)); // 1-3
    await db.queue('rltsm:10').append(items(2)); // 4-5
    await db.queue('rsm:2').append(items(1)); // 6
    const gone = await db.queue('rsm:7').append(items(2)); // 7-8
    await db.queue('rsm:7').ack(gone);
    await db.queue('rsm:10').append(items(1)); // 9

    // A queue whose records were all acked is not listed.
    expect(await db.queueNames()).toEqual(['rltsm:10', 'rsm:10', 'rsm:2']);
    expect(await db.queueStats()).toEqual({
      'rltsm:10': { size: 2, oldestSeq: 4, newestSeq: 5 },
      'rsm:10': { size: 1, oldestSeq: 9, newestSeq: 9 },
      'rsm:2': { size: 4, oldestSeq: 1, newestSeq: 6 },
    });

    await db.queue('rsm:2').ack([1]);
    expect((await db.queueStats())['rsm:2']).toEqual({ size: 3, oldestSeq: 2, newestSeq: 6 });
    await db.queue('rsm:2').clear();
    expect(await db.queueNames()).toEqual(['rltsm:10', 'rsm:10']);
  });

  it('lists queues by jumping from name to name, not by reading every record', async () => {
    const db = await open();
    for (const name of ['a', 'b', 'c']) await db.queue(name).append(items(500));
    const plan = async (statement: { sql: string }) =>
      (await db.driver.execute([{ sql: `EXPLAIN QUERY PLAN ${statement.sql}` }]))[0]
        .map((row) => String(row.detail))
        .join('\n');
    const { queueNamesStatement } = await import('../src/queue');
    const names = await plan(queueNamesStatement());
    // Each step is a search of the index, never a scan of it.
    expect(names).toMatch(/SEARCH _sqlive_queue USING COVERING INDEX _sqlive_queue__queue \(queue>\?\)/);
    expect(names).not.toMatch(/SCAN _sqlive_queue/);
  });

  it('acks in the same transaction as the writes that apply the records', async () => {
    const driver = new NodeSqliteDriver();
    const db = await open(driver);
    const q = db.queue('events');
    const records = (await q.append(items(3))).map((seq) => ({ seq }));

    await db.batch((tx) => {
      tx.collection('comments').upsert({ id: 'c1', task_id: 1, created_at: 1, body: 'applied' });
      tx.queue('events').ack(records.map((r) => r.seq).slice(0, 1));
    });
    expect(await q.size()).toBe(2);
    expect(await db.collection('comments').get('c1')).toMatchObject({ body: 'applied' });

    // The ack fails, so the write that applied the record does not land either.
    driver.failOn = 'DELETE FROM "_sqlive_queue"';
    await expect(
      db.batch((tx) => {
        tx.collection('comments').upsert({ id: 'c2', task_id: 1, created_at: 2, body: 'applied' });
        tx.queue('events').ack([records[1].seq]);
      })
    ).rejects.toThrow(/forced failure/);
    driver.failOn = undefined;
    expect(await db.collection('comments').get('c2')).toBeNull();
    expect(await q.size()).toBe(2);

    // Append and clear go into a batch as well.
    await db.batch((tx) => {
      tx.queue('events').clear();
      tx.queue('events').append(items(1));
    });
    expect((await q.peek(10)).map((r) => r.seq)).toEqual([4]);
  });

  it('wakes no live query and shows no document write to plugins', async () => {
    const seen: PendingWrite[] = [];
    const db = await open(new NodeSqliteDriver(), [{ name: 'spy', beforeCommit: (writes) => seen.push(...writes) }]);
    const live = db.collection('comments').live({ selector: { task_id: 1 } });
    const unsubscribe = live.subscribe(() => undefined);
    await new Promise((resolve) => setTimeout(resolve, 10));
    const emissions = db.stats.emissions;
    const requery = db.stats.requery;

    const q = db.queue('events');
    const seqs = await q.append(items(20));
    await q.ack(seqs);
    expect(db.stats.emissions).toBe(emissions);
    expect(db.stats.requery).toBe(requery);
    expect(seen).toEqual([]);
    unsubscribe();
  });

  it('group commits appends issued together', async () => {
    const driver = new NodeSqliteDriver();
    const db = await open(driver);
    const q = db.queue('events');
    const before = db.stats.transactions;
    const results = await Promise.all(Array.from({ length: 50 }, () => q.append(items(2))));
    expect(db.stats.transactions - before).toBe(1);
    expect(results.flat()).toEqual(Array.from({ length: 100 }, (_, i) => i + 1));
  });

  it('reads through indexes: no scan, no sort', async () => {
    const db = await open();
    await db.queue('events').append(items(100));
    const plan = async (sql: string, ...params: (string | number)[]) =>
      (await db.driver.execute([{ sql: `EXPLAIN QUERY PLAN ${sql}`, params }]))[0].map((row) => String(row.detail));

    const peek = await plan(
      'SELECT seq, payload FROM "_sqlive_queue" WHERE queue = ? ORDER BY seq LIMIT ?',
      'events',
      10
    );
    expect(peek.join('\n')).toMatch(/USING INDEX/);
    expect(peek.join('\n')).not.toMatch(/TEMP B-TREE|SCAN/);

    const size = await plan('SELECT COUNT(*) AS c FROM "_sqlive_queue" WHERE queue = ?', 'events');
    expect(size.join('\n')).toMatch(/COVERING INDEX/);
  });

  it('holds queues alone, without collections', async () => {
    const db = await createDatabase({ driver: new NodeSqliteDriver(), collections: {}, queues: true });
    await db.queue('events').append(items(2));
    expect(await db.queue('events').size()).toBe(2);
  });

  it('is off unless asked for', async () => {
    const db = await createDatabase({ driver: new NodeSqliteDriver(), collections });
    expect(() => db.queue('events')).toThrow(/queues: true/);
    await expect(db.queueNames()).rejects.toThrow(/queues: true/);
    const [tables] = await db.driver.execute([
      { sql: "SELECT name FROM sqlite_master WHERE name LIKE '_sqlive_queue%'" },
    ]);
    expect(tables).toEqual([]);
  });
});

describe('queue on the browser build of SQLite', () => {
  it('appends, peeks, lists, acks in a batch and keeps bytes', async () => {
    const db = await createDatabase({ driver: await WasmMemoryDriver.open(), collections, queues: true });
    const q = db.queue('events');
    expect(await q.append([...items(3), { payload: 'chào' }])).toEqual([1, 2, 3, 4]);
    expect((await q.peek(2, { after: 1 })).map((r) => r.seq)).toEqual([2, 3]);
    expect(await q.bytes()).toBe(3 * 7 + 5);
    expect(await db.queueStats()).toEqual({ events: { size: 4, oldestSeq: 1, newestSeq: 4 } });
    await db.batch((tx) => {
      tx.collection('comments').upsert({ id: 'c1', task_id: 1, created_at: 1, body: 'applied' });
      tx.queue('events').ack([1, 2, 3]);
    });
    expect(await q.peek(10)).toEqual([{ seq: 4, payload: 'chào' }]);
    const bytes = db.queue<Uint8Array>('bytes');
    await bytes.append([{ payload: new Uint8Array([9, 0, 255]) }]);
    expect(new Uint8Array((await bytes.peek(1))[0].payload)).toEqual(new Uint8Array([9, 0, 255]));
    await q.ack([4]);
    expect(await q.append(items(1))).toEqual([6]);
    expect(await db.queueNames()).toEqual(['bytes', 'events']);
  });
});
