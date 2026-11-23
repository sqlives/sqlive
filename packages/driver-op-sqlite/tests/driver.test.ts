import { describe, expect, it } from 'vitest';
import { createDatabase, defineCollection, t } from 'sqlive';
import { driverChecks } from 'sqlive/testing';
import { OpSqliteDriver } from '../src';
import { FakeOpSqlite } from './fakeOpSqlite';

for (const sync of [false, true]) {
  describe(`op-sqlite driver${sync ? ', sync' : ''} keeps the driver contract`, () => {
    for (const check of driverChecks)
      it(check.name, () => check.run(async () => new OpSqliteDriver(new FakeOpSqlite(), { sync })));
  });
}

const notes = defineCollection({
  fields: { id: t.int(), folder: t.int(), at: t.int(), text: t.string() },
  primaryKey: 'id',
  indexes: [['folder', 'at']],
});

describe('op-sqlite driver', () => {
  it('names itself by mode', () => {
    expect(new OpSqliteDriver(new FakeOpSqlite()).name).toBe('op-sqlite');
    expect(new OpSqliteDriver(new FakeOpSqlite(), { sync: true }).name).toBe('op-sqlite:sync');
  });

  it('turns on WAL first, unless told not to', async () => {
    const fake = new FakeOpSqlite();
    const driver = new OpSqliteDriver(fake);
    const [[mode]] = await driver.execute([{ sql: 'PRAGMA synchronous' }]);
    // An in-memory database keeps journal_mode=memory, but the second pragma shows both ran.
    expect(mode.synchronous).toBe(1);
    const plain = new FakeOpSqlite();
    await new OpSqliteDriver(plain, { wal: false }).execute([{ sql: 'SELECT 1' }]);
    expect(plain.counts.execute).toBe(1);
  });

  it('sync mode crosses to the database thread for nothing and reuses a prepared statement', async () => {
    const fake = new FakeOpSqlite();
    const driver = new OpSqliteDriver(fake, { sync: true, wal: false });
    await driver.execute([{ sql: 'CREATE TABLE t (id INTEGER PRIMARY KEY, v)' }]);
    const insert = { sql: 'INSERT INTO t (v) VALUES (?)', batchParams: [['a'], ['b'], ['c']] };
    await driver.execute([insert], { transaction: true });
    await driver.execute([insert], { transaction: true });
    expect(fake.counts).toEqual({ execute: 0, executeSync: 5, prepared: 6 });
  });

  it('closes and deletes the database once its calls are done', async () => {
    const fake = new FakeOpSqlite();
    const driver = new OpSqliteDriver(fake);
    const pending = driver.execute([{ sql: 'SELECT 1 AS v' }]);
    await driver.destroy();
    expect(await pending).toEqual([[{ v: 1 }]]);
    expect(fake).toMatchObject({ closed: true, deleted: true });
  });

  for (const sync of [false, true]) {
    it(`runs a database with live queries${sync ? ', sync' : ''}`, async () => {
      const db = await createDatabase({
        driver: new OpSqliteDriver(new FakeOpSqlite(), { sync }),
        collections: { notes },
      });
      const col = db.collection('notes');
      await col.bulkUpsert(Array.from({ length: 30 }, (_, i) => ({ id: i + 1, folder: 1, at: i, text: `#${i + 1}` })));
      const seen: number[][] = [];
      const stop = col
        .live({ selector: { folder: 1 }, sort: [{ at: 'desc' }], limit: 3 })
        .subscribe((docs) => seen.push(docs.map((d) => d.id)));
      await expect.poll(() => seen.length).toBe(1);
      await col.upsert({ id: 99, folder: 1, at: 100, text: 'new' });
      await col.patch(29, { text: 'renamed' });
      await expect.poll(() => seen.at(-1)).toEqual([99, 30, 29]);
      expect((await col.findByIds([29]))[0].text).toBe('renamed');
      stop();
      await db.destroy();
    });
  }
});
