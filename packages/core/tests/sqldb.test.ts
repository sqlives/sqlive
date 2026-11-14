import { describe, expect, it } from 'vitest';
import { compileQuery, SqlDB, TableDef } from '../src';
import { NodeSqliteDriver } from '../src/node';
import { inboxSchema, schemas, sortKey } from './fixtures';

// Deterministic data, so a failure reproduces.
const rng = (seed: number) => () => {
  seed = (seed * 1664525 + 1013904223) % 4294967296;
  return seed / 4294967296;
};

const makeInbox = (id: number, random: () => number) => {
  const sortTimestamp = 1_700_000_000_000 + Math.floor(random() * 1_000_000);
  const hasSeller = random() < 0.7;
  const tags = random() < 0.6 ? [{ id: 1 + Math.floor(random() * 5) }, { id: 6 + Math.floor(random() * 5) }] : [];
  return {
    pk: String(id),
    id,
    company_id: 1 + (id % 2),
    is_block: random() < 0.1,
    sort_timestamp: sortTimestamp,
    sort_key: sortKey(sortTimestamp, id),
    full_name: `Customer ${id}`,
    is_read: random() < 0.5,
    have_phone: random() < 0.3 ? true : undefined,
    seller: hasSeller ? { id: 1 + Math.floor(random() * 4) } : null,
    tags,
    channel_keys: [`fb:${id % 3}`, `zalo:${id % 4}`],
    segment: random() < 0.5 ? { id: 1 + Math.floor(random() * 3) } : undefined,
    sentiment_score: Math.floor(random() * 3),
  };
};

const openDB = async (driver = new NodeSqliteDriver()) => {
  const db = new SqlDB({ driverGetter: async () => driver, schemas });
  await db.init();
  return { db, driver, inboxes: db.getCollection<any>('inboxes'), messages: db.getCollection<any>('messages') };
};

const pks = (docs: any[]) => docs.map((d) => d.pk);

/** The selector shapes a chat inbox list builds from its filters. */
const inboxSelectors: any[] = [
  { company_id: 1, is_block: { $eq: false } },
  { company_id: 1, is_block: { $eq: false }, sort_key: { $gt: sortKey(1_700_000_500_000, 0) } },
  { company_id: 1, is_block: { $eq: false }, channel_keys: { $in: ['fb:1', 'zalo:3'] } },
  { company_id: 1, is_block: { $eq: false }, seller: { $or: [{ 'seller.id': 1 }, { 'seller.id': 3 }] } },
  { company_id: 2, is_block: { $eq: false }, tags: { $or: [{ 'tags.id': 2 }, { 'tags.id': 7 }] } },
  { company_id: 2, segment: { $or: [{ 'segment.id': 1 }] } },
  { company_id: 1, is_block: true },
  { company_id: 1, $or: [{ 'seller.id': { $eq: 2 } }, { 'seller.id': { $eq: null } }] },
  { company_id: 1, 'seller.id': { $eq: null } },
  { company_id: 2, is_read: { $ne: true }, have_phone: true },
  { company_id: 2, sentiment_score: 1 },
  { company_id: 1, 'tags.id': { $nin: [1, 2] } },
  { company_id: 1, tags: { $size: 0 } },
  { company_id: 1, have_phone: { $exists: false } },
  { company_id: 1, sentiment_score: { $not: { $in: [0, 2] } } },
  { $nor: [{ company_id: 1 }, { is_block: true }] },
  { company_id: { $gte: 2 }, sort_timestamp: { $lt: 1_700_000_300_000 } },
];

describe('SqlDB query semantics', () => {
  it('SQL and the JS matcher agree on every selector', async () => {
    const { inboxes } = await openDB();
    const random = rng(42);
    const docs = Array.from({ length: 400 }, (_, i) => makeInbox(i + 1, random));
    await inboxes.addDocs(docs);
    const def = new TableDef('inboxes', inboxSchema);
    for (const selector of inboxSelectors) {
      const query = { selector, sort: [{ sort_key: 'asc' }] };
      const fromSql = pks(await inboxes.findDocs(query));
      const compiled = compileQuery(def, query);
      // JSON round trip: the matcher sees documents as stored, where undefined fields are gone.
      const stored = docs.map((d) => JSON.parse(JSON.stringify(d)));
      const fromJs = pks(stored.filter(compiled.match).sort(compiled.compare));
      expect({ selector, rows: fromJs }).toEqual({ selector, rows: fromSql });
      expect(fromSql.length).toBeGreaterThan(0);
    }
  });

  // The primary key tie-break takes the direction of the last sort term, so an
  // index ending in the primary key can serve a descending sort too.
  it('sorts, limits and skips like the SQL order, primary key breaking ties', async () => {
    const { inboxes } = await openDB();
    await inboxes.addDocs([
      { ...makeInbox(3, rng(1)), sentiment_score: 1 },
      { ...makeInbox(1, rng(2)), sentiment_score: 1 },
      { ...makeInbox(2, rng(3)), sentiment_score: 0 },
    ]);
    const all = await inboxes.findDocs({ sort: [{ sentiment_score: 'desc' }] });
    expect(pks(all)).toEqual(['3', '1', '2']);
    const page = await inboxes.findDocs({ sort: [{ sentiment_score: 'desc' }], limit: 1, skip: 1 });
    expect(pks(page)).toEqual(['1']);
    const asc = await inboxes.findDocs({ sort: [{ sentiment_score: 'asc' }] });
    expect(pks(asc)).toEqual(['2', '1', '3']);
  });

  it('serves the list queries in index order, so LIMIT stops early', async () => {
    const { db, driver, inboxes } = await openDB();
    const random = rng(5);
    await inboxes.addDocs(Array.from({ length: 50 }, (_, i) => makeInbox(i + 1, random)));
    const plan = async (collection: string, query: any) => {
      const table = new TableDef(collection, (db as any).collections.get(collection).def.schema);
      const compiled = compileQuery(table, query);
      const sql = `EXPLAIN QUERY PLAN SELECT pk FROM "${collection}" WHERE ${compiled.where} ORDER BY ${compiled.orderBy}`;
      const [rows] = await driver.execute([{ sql, params: compiled.params }], {});
      return rows.map((r: any) => r.detail).join(' | ');
    };
    const inboxPlan = await plan('inboxes', {
      selector: { company_id: 1, is_block: { $eq: false }, tags: { $or: [{ 'tags.id': 1 }] } },
      sort: [{ sort_key: 'asc' }],
    });
    expect(inboxPlan).toContain('idx_inboxes_company_id_is_block_sort_key_pk');
    expect(inboxPlan).not.toContain('TEMP B-TREE');
    for (const direction of ['asc', 'desc']) {
      const messagePlan = await plan('messages', {
        selector: { inbox_id: 3 },
        sort: [{ sort_timestamp_desc: direction }],
      });
      expect(messagePlan).not.toContain('TEMP B-TREE');
    }
  });

  it('rejects operators it cannot express instead of guessing', async () => {
    const { inboxes } = await openDB();
    await expect(inboxes.findDocs({ selector: { full_name: { $regex: 'a' } } })).rejects.toThrow('not supported');
  });
});

describe('SqlDB writes', () => {
  it('upserts replace the whole document; updateDoc merges shallowly', async () => {
    const { inboxes } = await openDB();
    await inboxes.addDoc({ ...makeInbox(1, rng(1)), seller: { id: 1, name: 'A' } });
    await inboxes.addDoc({ ...makeInbox(1, rng(1)), full_name: 'Replaced' });
    let doc = await inboxes.findDoc('1');
    expect(doc.full_name).toBe('Replaced');
    expect(await inboxes.updateDoc('1', { is_read: true, seller: { id: 2 } })).toBe(true);
    doc = await inboxes.findDoc('1');
    expect(doc.is_read).toBe(true);
    expect(doc.seller).toEqual({ id: 2 });
    expect(doc.full_name).toBe('Replaced');
    // The column copy is kept in step with the JSON: a filter on is_read uses the column.
    expect(await inboxes.countDocs({ selector: { is_read: true } })).toBe(1);
    expect(await inboxes.updateDoc('missing', { is_read: true })).toBe(false);
  });

  it('updateDocs supports $set, $inc and $unset over a query', async () => {
    const { db } = await openDB();
    const tasks = db.getCollection<any>('tasks');
    await tasks.addDocs([
      {
        id: 't1',
        name: 'send',
        status: 'pending',
        next_attempt_timestamp: 100,
        kwargs: { recipient: { inbox_id: 5 } },
      },
      {
        id: 't2',
        name: 'send',
        status: 'pending',
        next_attempt_timestamp: 200,
        kwargs: { recipient: { inbox_id: 5 } },
      },
      {
        id: 't3',
        name: 'send',
        status: 'pending',
        next_attempt_timestamp: 300,
        kwargs: { recipient: { inbox_id: 6 } },
      },
    ]);
    const updated = await tasks.updateDocs(
      { selector: { $and: [{ name: 'send' }, { 'kwargs.recipient.inbox_id': 5 }, { id: { $ne: 't1' } }] } },
      { $inc: { next_attempt_timestamp: 50 }, $set: { status: 'waiting' }, $unset: { kwargs: '' } } as any
    );
    expect(updated.map((t: any) => [t.id, t.next_attempt_timestamp, t.status, t.kwargs])).toEqual([
      ['t2', 250, 'waiting', undefined],
    ]);
    expect(await tasks.countDocs({ selector: { next_attempt_timestamp: 250 } })).toBe(1);
  });

  it('removes by id and by query', async () => {
    const { inboxes } = await openDB();
    const random = rng(7);
    await inboxes.addDocs(Array.from({ length: 20 }, (_, i) => makeInbox(i + 1, random)));
    await inboxes.removeDoc('1');
    await inboxes.removeDocsByIds(['2', '3']);
    await inboxes.removeDocs({ selector: { company_id: 2 } });
    // Odd ids are company 2 (gone with the query), so what is left is the even ids but 2.
    const left = await inboxes.findDocs({ sort: [{ id: 'asc' }] });
    expect(left.map((d: any) => d.id)).toEqual([4, 6, 8, 10, 12, 14, 16, 18, 20]);
  });

  it('groups concurrent writes into one transaction and isolates a failing one', async () => {
    const { inboxes, driver } = await openDB();
    driver.calls = [];
    const random = rng(9);
    await Promise.all(Array.from({ length: 50 }, (_, i) => inboxes.addDoc(makeInbox(i + 1, random))));
    expect(driver.calls.filter((c) => c.transaction)).toEqual([{ statements: 50, transaction: true }]);

    driver.calls = [];
    driver.failOn = 'json_set';
    const results = await Promise.allSettled([
      inboxes.addDoc(makeInbox(100, random)),
      inboxes.updateDoc('1', { is_read: true }),
      inboxes.addDoc(makeInbox(101, random)),
    ]);
    driver.failOn = undefined;
    expect(results.map((r) => r.status)).toEqual(['fulfilled', 'rejected', 'fulfilled']);
    expect(await inboxes.findDocsByIds(['100', '101'])).toHaveLength(2);
  });

  it('recreates a table whose schema changed', async () => {
    const driver = new NodeSqliteDriver();
    const first = new SqlDB({ driverGetter: async () => driver, schemas: { inboxes: inboxSchema } });
    await first.init();
    await first.getCollection<any>('inboxes').addDoc(makeInbox(1, rng(1)));
    const changed = { ...inboxSchema, version: 1 };
    const second = new SqlDB({ driverGetter: async () => driver, schemas: { inboxes: changed } });
    await second.init();
    expect(await second.getCollection<any>('inboxes').countDocs({})).toBe(0);
  });
});

describe('SqlDB live queries', () => {
  const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

  it.each([1234, 99, 7, 2026, 31337])('stays equal to the query result under random writes (seed %i)', async (seed) => {
    const { db, inboxes } = await openDB();
    const random = rng(seed);
    await inboxes.addDocs(Array.from({ length: 300 }, (_, i) => makeInbox(i + 1, random)));
    const queries = [
      { selector: { company_id: 1, is_block: { $eq: false } }, sort: [{ sort_key: 'asc' }], limit: 20 },
      { selector: { company_id: 2, is_read: { $ne: true } }, sort: [{ sort_timestamp: 'desc' }], limit: 15 },
      { selector: { company_id: 1, tags: { $or: [{ 'tags.id': 3 }] } }, sort: [{ sort_key: 'asc' }] },
      { selector: { company_id: 2 }, sort: [{ sort_key: 'asc' }], limit: 10, skip: 5 },
    ];
    const latest: any[][] = queries.map(() => []);
    const subs = queries.map((q, i) => inboxes.subscribe(q, (docs) => (latest[i] = docs)));
    await flush();

    for (let round = 0; round < 60; round++) {
      const writes: Promise<any>[] = [];
      for (let n = 0; n < 8; n++) {
        const id = 1 + Math.floor(random() * 320);
        const action = random();
        if (action < 0.45) {
          const ts = 1_700_000_000_000 + Math.floor(random() * 2_000_000);
          writes.push(inboxes.updateDoc(String(id), { sort_timestamp: ts, sort_key: sortKey(ts, id), is_read: false }));
        } else if (action < 0.65)
          writes.push(inboxes.updateDoc(String(id), { is_block: random() < 0.5, is_read: true }));
        else if (action < 0.85) writes.push(inboxes.addDoc(makeInbox(id, random)));
        else if (action < 0.95) writes.push(inboxes.removeDoc(String(id)));
        else
          writes.push(
            inboxes.updateDocs({ selector: { company_id: 2, sentiment_score: 1 } }, {
              $set: { is_read: random() < 0.5 },
            } as any)
          );
      }
      await Promise.all(writes);
      await flush();
      await flush();
      for (let i = 0; i < queries.length; i++) {
        expect({ query: i, round, rows: pks(latest[i]) }).toEqual({
          query: i,
          round,
          rows: pks(await inboxes.findDocs(queries[i])),
        });
      }
    }
    subs.forEach((s) => s.unsubscribe());
    // This workload is deliberately heavy on removals, blocks and an offset query, which all need a
    // re-run, so only check the fast path was taken at all. The realistic ratio is in the bench app.
    expect(db.stats.fastPath).toBeGreaterThan(0);
    expect(db.stats.liveQueries).toBe(0);
  });

  it('keeps unchanged rows as the same objects and emits once per transaction', async () => {
    const { inboxes } = await openDB();
    const random = rng(5);
    await inboxes.addDocs(
      Array.from({ length: 30 }, (_, i) => ({ ...makeInbox(i + 1, random), company_id: 1, is_block: false }))
    );
    const emissions: any[][] = [];
    const sub = inboxes.subscribe(
      { selector: { company_id: 1, is_block: { $eq: false } }, sort: [{ sort_key: 'asc' }], limit: 10 },
      (docs) => emissions.push(docs)
    );
    await flush();
    const first = emissions[emissions.length - 1];
    const target = first[5];
    // Ten writes in one tick share one transaction, so the query answers once.
    await Promise.all(
      Array.from({ length: 10 }, (_, i) => inboxes.updateDoc(target.pk, { full_name: `Renamed ${i}` }))
    );
    await flush();
    expect(emissions.length).toBe(2);
    const second = emissions[1];
    expect(second[5].full_name).toBe('Renamed 9');
    expect(second[5]).not.toBe(target);
    second.forEach((doc, i) => {
      if (i !== 5) expect(doc).toBe(first[i]);
    });
    sub.unsubscribe();
  });

  it('throttles emissions without losing the last result', async () => {
    const { inboxes } = await openDB();
    const emissions: any[][] = [];
    const sub = inboxes.subscribe(
      { selector: { company_id: 1 }, sort: [{ sort_key: 'asc' }] },
      (docs) => emissions.push(docs),
      undefined,
      {
        throttleMs: 40,
      }
    );
    await flush();
    const random = rng(11);
    for (let i = 0; i < 10; i++) {
      await inboxes.addDoc({ ...makeInbox(i * 2 + 2, random), company_id: 1 });
    }
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(emissions.length).toBeLessThan(6);
    expect(emissions[emissions.length - 1]).toHaveLength(10);
    sub.unsubscribe();
  });
});
