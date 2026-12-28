import { describe, expect, it } from 'vitest';
import { createDatabase, defineCollection, highlight, snippet, t } from '../src';
import type { CollectionSchema, DocOf, SearchSync, SqlDriver, SqlStatement } from '../src';
import { migration } from '../src/plugins';
import { NodeSqliteDriver } from '../src/node';
import { WasmMemoryDriver } from './wasmDriver';
import { wordsValue } from '../src/search';

const inboxFields = {
  id: t.int(),
  seller_id: t.int(),
  updated_at: t.int(),
  name: t.string(),
  phone: t.string().nullable(),
  last_message: t.object({ text: t.string() }).nullable(),
};

const inboxesWith = (searchSync: SearchSync) =>
  defineCollection({
    fields: inboxFields,
    primaryKey: 'id',
    indexes: [['seller_id', 'updated_at']],
    search: {
      name: { weight: 10, match: 'both' },
      phone: { weight: 5, digits: true },
      'last_message.text': 1,
    },
    searchSync,
  });
const inboxes = inboxesWith('hash');
type Inbox = DocOf<typeof inboxes>;

const messagesWith = (searchSync: SearchSync) =>
  defineCollection({
    fields: { id: t.int(), inbox_id: t.int(), created_at: t.int(), text: t.string() },
    primaryKey: 'id',
    indexes: [['inbox_id', 'created_at']],
    search: { text: 1 },
    searchSync,
  });

const inbox = (id: number, name: string, extra: Partial<Inbox> = {}): Inbox => ({
  id,
  seller_id: 1,
  updated_at: id,
  name,
  phone: null,
  last_message: null,
  ...extra,
});

const openWith = async (driver: SqlDriver, sync: SearchSync = 'hash') => {
  const collections = { inboxes: inboxesWith(sync), messages: messagesWith(sync) };
  const db = await createDatabase({ driver, collections });
  return { db, driver, collections, inboxes: db.collection('inboxes'), messages: db.collection('messages') };
};

/** FTS5's own check that the index holds exactly what the content columns say. */
const integrity = async (driver: SqlDriver, ...tables: string[]) => {
  for (const table of tables) {
    await driver.execute([{ sql: `INSERT INTO "${table}" ("${table}", rank) VALUES ('integrity-check', 1)` }]);
  }
};
const ALL_TABLES = ['inboxes___sqw', 'inboxes___sqt', 'messages___sqw'];

/** Every term the search tables hold, with the key of its row, the column and the position. */
const entriesOf = async (driver: SqlDriver, collection: string, pk: string): Promise<string[]> => {
  const out: string[] = [];
  for (const suffix of ['___sqw', '___sqt']) {
    const table = collection + suffix;
    const [[found]] = await driver.execute([
      { sql: 'SELECT COUNT(*) AS n FROM sqlite_master WHERE name = ?', params: [table] },
    ]);
    if (!Number(found.n)) continue;
    const vocab = `vocab_${table}`;
    await driver.execute([
      { sql: `CREATE VIRTUAL TABLE IF NOT EXISTS temp."${vocab}" USING fts5vocab('main', '${table}', 'instance')` },
    ]);
    const [rows] = await driver.execute([
      {
        // LEFT JOIN: an entry left behind by a removed row shows with a null key.
        sql: `SELECT t."${pk}" AS k, v.col AS c, v.offset AS o, v.term AS w FROM temp."${vocab}" AS v LEFT JOIN "${collection}" AS t ON t.rowid = v.doc`,
      },
    ]);
    out.push(...rows.map((r) => `${suffix} ${String(r.k)} ${String(r.c)} ${String(r.o)} ${String(r.w)}`));
  }
  return out.sort();
};

/**
 * The search tables hold exactly what indexing the stored documents afresh gives: nothing stale,
 * nothing missing. What FTS5's integrity-check cannot tell of a contentless table.
 */
const expectFreshIndex = async (
  driver: SqlDriver,
  collections: Record<string, CollectionSchema>,
  name: string,
  pk = 'id'
) => {
  const [rows] = await driver.execute([{ sql: `SELECT _data AS d FROM "${name}"` }]);
  const freshDriver = new NodeSqliteDriver();
  const fresh = await createDatabase({ driver: freshDriver, collections: { [name]: collections[name] } });
  await fresh.collection(name).bulkUpsert(rows.map((row) => JSON.parse(row.d)));
  const entries = await entriesOf(driver, name, pk);
  expect(entries.length).toBeGreaterThan(0);
  expect(entries).toEqual(await entriesOf(freshDriver, name, pk));
};

/** The modes that fold text in JavaScript: every one but `sql`. */
const FOLD_SYNCS: SearchSync[] = ['hash', 'js', 'column'];

const keys = (hits: { key: string | number }[]) => hits.map((hit) => hit.key);

// The browser's build too: FTS5 and its tokenizers are compile-time options of each SQLite.
const drivers: [string, () => SqlDriver | Promise<SqlDriver>][] = [
  ['node:sqlite', () => new NodeSqliteDriver()],
  ['sqlite-wasm', () => WasmMemoryDriver.open()],
];

const driverSyncs = drivers.flatMap(([name, make]) => FOLD_SYNCS.map((sync) => [name, sync, make] as const));

describe.each(driverSyncs)('search on %s, searchSync %s', (_, sync, makeDriver) => {
  const open = async () => openWith(await makeDriver(), sync);

  it('ignores accents and case, matches word starts in any order', async () => {
    const { inboxes: col } = await open();
    await col.bulkUpsert([
      inbox(1, 'Nguyễn Văn Cường'),
      inbox(2, 'Trần Thị Đơn'),
      inbox(3, 'Cường Đô La'),
      inbox(4, 'myname_448'),
    ]);
    expect(keys(await col.search('nguyen'))).toEqual([1]);
    expect(keys(await col.search('NGUYỄN'))).toEqual([1]);
    expect(keys(await col.search('cuo')).sort()).toEqual([1, 3]);
    expect(keys(await col.search('cuong nguyen'))).toEqual([1]);
    expect(keys(await col.search('don'))).toEqual([2]);
    // Accents are ignored both ways, so `đô` is also the start of `Đơn`.
    expect(keys(await col.search('đô')).sort()).toEqual([2, 3]);
    expect(keys(await col.search('448'))).toEqual([4]);
    expect(await col.search('xyz')).toEqual([]);
    expect(await col.search('  ')).toEqual([]);
  });

  it('finds substrings of a substring field, ignoring separators', async () => {
    const { inboxes: col } = await open();
    await col.bulkUpsert([inbox(1, 'Nguyễn Văn Cường'), inbox(4, 'myname_448')]);
    expect(keys(await col.search('guyen'))).toEqual([1]);
    expect(keys(await col.search('vancuong'))).toEqual([1]);
    expect(keys(await col.search('name'))).toEqual([4]);
    expect(keys(await col.search('myname448'))).toEqual([4]);
    // Too short for a substring, and not the start of a word.
    expect(await col.search('am')).toEqual([]);
  });

  it('matches any 3 digits of a phone number, however it was written', async () => {
    const { inboxes: col } = await open();
    await col.bulkUpsert([inbox(1, 'An', { phone: '037 744 358' }), inbox(2, 'Binh', { phone: '+84 912 345 678' })]);
    for (const q of ['037', '744', '358', '4435', '0377-44']) expect(keys(await col.search(q))).toEqual([1]);
    expect(keys(await col.search('912 345'))).toEqual([2]);
    expect(await col.search('77')).toEqual([]);
  });

  it('reports the fields that matched, with ranges in the original text', async () => {
    const { inboxes: col } = await open();
    await col.upsert(inbox(1, 'Cường 0912', { phone: '0912 345', last_message: { text: 'gọi cường nhé' } }));
    const [hit] = await col.search('cuong');
    expect(hit.fields).toEqual(['name', 'last_message.text']);
    expect(hit.ranges.name).toEqual([[0, 5]]);
    expect(highlight(hit.doc.name, hit.ranges.name)).toBe('<mark>Cường</mark> 0912');
    expect(highlight(hit.doc.last_message!.text, hit.ranges['last_message.text'])).toBe('gọi <mark>cường</mark> nhé');

    const [byPhone] = await col.search('0912');
    expect(byPhone.fields).toEqual(['name', 'phone']);
    expect(highlight(byPhone.doc.phone!, byPhone.ranges.phone)).toBe('<mark>0912</mark> 345');
    const [middle] = await col.search('135');
    expect(middle).toBeUndefined();
    const [inside] = await col.search('1234');
    expect(highlight(inside.doc.phone!, inside.ranges.phone)).toBe('09<mark>12 34</mark>5');
  });

  it('ranks by weight, and word matches above substring matches', async () => {
    const { inboxes: col } = await open();
    await col.bulkUpsert([
      inbox(1, 'Lan', { last_message: { text: 'chi minh dau roi' } }),
      inbox(2, 'Minh'),
      inbox(3, 'Huyminh'),
    ]);
    // 2: the name (weight 10). 1: the last message (weight 1). 3: only a substring of the name.
    expect(keys(await col.search('minh'))).toEqual([2, 1, 3]);
    const hits = await col.search('minh');
    expect(hits[0].score).toBeGreaterThan(hits[1].score);
    expect(hits.map((hit) => hit.by)).toEqual(['words', 'words', 'substring']);
    expect(hits[2].score).toBeGreaterThan(-1000);
    // Under a sort the ranking is skipped, but how each hit matched is still known.
    const sorted = await col.search('minh', { order: [{ updated_at: 'asc' }] });
    expect(sorted.map((hit) => [hit.key, hit.by, hit.score])).toEqual([
      [1, 'words', 0],
      [2, 'words', 0],
      [3, 'substring', 0],
    ]);
  });

  it('filters with a selector, sorts, and pages', async () => {
    const { inboxes: col } = await open();
    await col.bulkUpsert(
      Array.from({ length: 30 }, (_, i) =>
        inbox(i + 1, `Khách ${i + 1}`, { seller_id: 1 + (i % 3), updated_at: 100 - i })
      )
    );
    const mine = await col.search('khach', { selector: { seller_id: 2 } });
    expect(mine.every((hit) => hit.doc.seller_id === 2)).toBe(true);
    expect(mine).toHaveLength(10);
    const newest = await col.search('khach', { order: [{ updated_at: 'desc' }], limit: 5 });
    expect(keys(newest)).toEqual([1, 2, 3, 4, 5]);
    const next = await col.search('khach', { order: [{ updated_at: 'desc' }], limit: 5, skip: 5 });
    expect(keys(next)).toEqual([6, 7, 8, 9, 10]);
  });

  it('groups matching messages by inbox', async () => {
    const { messages: col } = await open();
    const docs = [
      // inbox 1: three matches; inbox 2: one, the newest; inbox 3: two.
      [1, 1, 10, 'đơn hàng số 1'],
      [2, 1, 11, 'giao đơn chưa'],
      [3, 1, 12, 'đơn này hủy'],
      [4, 2, 50, 'xem đơn giúp'],
      [5, 3, 20, 'don gap'],
      [6, 3, 21, 'đơn nữa'],
      [7, 3, 22, 'không liên quan'],
      [8, 4, 30, 'chào bạn'],
    ].map(([id, inbox_id, created_at, text]) => ({ id, inbox_id, created_at, text }) as any);
    await col.bulkUpsert(docs);

    const byCount = await col.search('don', { groupBy: 'inbox_id', order: 'matches' });
    expect(byCount.map((hit) => [hit.group, hit.count])).toEqual([
      [1, 3],
      [3, 2],
      [2, 1],
    ]);
    expect(byCount[0].fields).toEqual(['text']);

    const byLatest = await col.search('don', { groupBy: 'inbox_id', order: [{ created_at: 'desc' }] });
    expect(byLatest.map((hit) => [hit.group, hit.key])).toEqual([
      [2, 4],
      [3, 6],
      [1, 3],
    ]);
    // A sort on two fields takes another path through SQLite: the same answer.
    const byLatestThenId = await col.search('don', {
      groupBy: 'inbox_id',
      order: [{ created_at: 'desc' }, { id: 'desc' }],
    });
    expect(byLatestThenId.map((hit) => [hit.group, hit.key])).toEqual([
      [2, 4],
      [3, 6],
      [1, 3],
    ]);
    const oldest = await col.search('don', { groupBy: 'inbox_id', order: [{ created_at: 'asc' }] });
    expect(oldest.map((hit) => [hit.group, hit.key])).toEqual([
      [1, 1],
      [3, 5],
      [2, 4],
    ]);
    const firstTwo = await col.search('don', { groupBy: 'inbox_id', order: 'matches', limit: 2 });
    expect(firstTwo.map((hit) => hit.group)).toEqual([1, 3]);
    const page2 = await col.search('don', { groupBy: 'inbox_id', order: 'matches', limit: 2, skip: 2 });
    expect(page2.map((hit) => hit.group)).toEqual([2]);
    const relevance = await col.search('don', { groupBy: 'inbox_id', selector: { inbox_id: { $in: [2, 3] } } });
    expect(relevance.map((hit) => hit.group).sort()).toEqual([2, 3]);
  });

  it('looks only in the fields asked for, each result with its own limit and skip', async () => {
    const { inboxes: col } = await open();
    await col.bulkUpsert([
      inbox(1, 'Anna Smith', { phone: '0905 123 456' }),
      inbox(2, 'Agent 0905', { phone: '0911 222 333' }),
      inbox(3, 'Anna Lee', { phone: '0905 999 000' }),
      inbox(4, 'Carl', { last_message: { text: 'anna called' } }),
    ]);

    // Without the option, every search field
    expect(keys(await col.search('anna')).sort()).toEqual([1, 3, 4]);
    expect(keys(await col.search('0905')).sort()).toEqual([1, 2, 3]);
    // With it, only those: the name of 2 holds the digits, the phones of 1 and 3 are the same digits
    expect(keys(await col.search('anna', { fields: ['name'] })).sort()).toEqual([1, 3]);
    expect(keys(await col.search('anna', { fields: ['last_message.text'] }))).toEqual([4]);
    expect(keys(await col.search('0905', { fields: ['phone'] })).sort()).toEqual([1, 3]);
    expect(keys(await col.search('0905', { fields: ['name'] }))).toEqual([2]);
    expect(keys(await col.search('anna', { fields: ['name', 'last_message.text'] })).sort()).toEqual([1, 3, 4]);
    // Text with no digits has nothing to look for in a phone
    expect(await col.search('anna', { fields: ['phone'] })).toEqual([]);

    // The hits tell the fields asked for only, and where in them
    const [byPhone] = await col.search('0905', { fields: ['phone'], selector: { id: 1 } });
    expect(byPhone.fields).toEqual(['phone']);
    expect(Object.keys(byPhone.ranges)).toEqual(['phone']);
    const [byAnyField] = await col.search('0905', { selector: { id: 2 } });
    expect(byAnyField.fields).toEqual(['name']);

    // A page of a field is a page of that field alone
    const first = await col.search('anna', { fields: ['name'], limit: 1 });
    const second = await col.search('anna', { fields: ['name'], limit: 1, skip: 1 });
    expect([...keys(first), ...keys(second)].sort()).toEqual([1, 3]);
    expect(await col.search('anna', { fields: ['name'], limit: 1, skip: 2 })).toEqual([]);

    // Not a search field, or none at all: an error, not an empty result
    await expect(col.search('anna', { fields: ['id'] })).rejects.toThrow(/not a search field/);
    await expect(col.search('anna', { fields: ['nope'] })).rejects.toThrow(/not a search field/);
    await expect(col.search('anna', { fields: [] })).rejects.toThrow(/name at least one/);
  });

  it('ranks words in a row above words anywhere, and groups by their best match, then count', async () => {
    const { messages: col } = await open();
    const docs = [
      // inbox 1: one message with the words in a row; inbox 2: three with them apart; inbox 3: two
      // in a row; inbox 4: not every word, so no match.
      [1, 1, 10, 'toi la nguyen van an'],
      [2, 2, 11, 'van anh nguyen'],
      [3, 2, 12, 'nguyen thi van anh'],
      [4, 2, 13, 'anh van nguyen oi'],
      [5, 3, 14, 'nguyen van anh day'],
      [6, 3, 15, 'gap Nguyễn Văn An'],
      [7, 4, 16, 'nguyen a'],
    ].map(([id, inbox_id, created_at, text]) => ({ id, inbox_id, created_at, text }) as any);
    await col.bulkUpsert(docs);

    const hits = await col.search('nguyen van a');
    expect(hits.map((hit) => hit.by)).toEqual(['phrase', 'phrase', 'phrase', 'words', 'words', 'words']);
    expect(keys(hits.slice(3)).sort()).toEqual([2, 3, 4]);

    const grouped = await col.search('nguyen van a', { groupBy: 'inbox_id' });
    expect(grouped.map((hit) => [hit.group, hit.by, hit.count])).toEqual([
      [3, 'phrase', 2],
      [1, 'phrase', 1],
      [2, 'words', 3],
    ]);
    const byCount = await col.search('nguyen van a', { groupBy: 'inbox_id', order: 'matches' });
    expect(byCount.map((hit) => hit.group)).toEqual([2, 3, 1]);
    // Filtered, and paged, the same order.
    const page = await col.search('nguyen van a', {
      groupBy: 'inbox_id',
      selector: { inbox_id: { $gt: 0 } },
      limit: 1,
      skip: 1,
    });
    expect(page.map((hit) => hit.group)).toEqual([1]);
    // One word: no phrase to find.
    expect((await col.search('nguyen')).every((hit) => hit.by === 'words')).toBe(true);
  });

  it('searches scripts written without spaces, and keeps the marks that make their letters', async () => {
    const { db } = await open();
    const notes = db.collection('messages');
    const rows = [
      [1, '修复登录错误'],
      [2, '北京 上海 东京'],
      [3, 'ログインのエラーを修正'],
      [4, 'が 東京都'],
      [5, 'แก้ไขระบบเข้าสู่ระบบล้มเหลว'],
      [6, 'ไก่ทอด'],
      [7, 'ແກ້ໄຂການເຂົ້າສູ່ລະບົບ'],
      [8, 'កែប្រែការចូលប្រព័ន្ធ'],
      [9, '로그인 오류 수정, 서울에서 만나요'],
    ].map(([id, text]) => ({ id, inbox_id: 1, created_at: id, text }) as any);
    await notes.bulkUpsert(rows);
    const found = async (q: string) => keys(await notes.search(q));
    const marked = async (q: string) => {
      const [hit] = await notes.search(q);
      return hit && highlight(hit.doc.text, hit.ranges.text);
    };
    // A word of two characters inside a sentence, one character, the end of a run.
    expect(await found('登录')).toEqual([1]);
    expect(await found('京')).toEqual([2, 4]);
    expect(await found('错误')).toEqual([1]);
    expect(await marked('登录错误')).toBe('修复<mark>登录错误</mark>');
    expect((await notes.search('登录错误'))[0].by).toBe('phrase');
    // The characters must be in a row: these pairs are all there, but not together.
    expect(await found('错误登录')).toEqual([]);
    expect(await found('エラ')).toEqual([3]);
    // Marks that change the letter are kept: が is not か.
    expect(await found('か')).toEqual([]);
    expect(await found('が')).toEqual([4]);
    // Thai, Lao, Khmer: vowels and tones are marks, kept, and a highlight holds them.
    expect(await found('เข้าสู่ระบบ')).toEqual([5]);
    expect(await found('ไก่')).toEqual([6]);
    expect(await found('ไก')).toEqual([6]);
    expect(await found('ไข่')).toEqual([]);
    expect(await marked('ไก่')).toBe('<mark>ไก่</mark>ทอด');
    expect(await found('ເຂົ້າສູ່')).toEqual([7]);
    expect(await marked('ເຂົ້າສູ່')).toBe('ແກ້ໄຂການ<mark>ເຂົ້າສູ່</mark>ລະບົບ');
    expect(await found('ចូល')).toEqual([8]);
    // Korean has spaces: a word is found by its start, as in Latin text.
    expect(await found('서울')).toEqual([9]);
    expect(await marked('서울')).toBe('로그인 오류 수정, <mark>서울</mark>에서 만나요');
  });

  it('stores Latin text as before: only spaceless scripts are indexed as pairs', () => {
    const before = (text: string) => text.toLowerCase().normalize('NFD').replace(/\p{M}/gu, '').replace(/đ/g, 'd');
    for (const text of [
      'Nguyễn Văn Cường',
      'Đơn hàng',
      'Zoë Müller',
      'José Ñúñez',
      'Ελληνικά άέή',
      'Ёлка й',
      'fix_448',
    ]) {
      expect(wordsValue(text, false)).toBe(before(text));
    }
    expect(wordsValue('Fix 登录错误 now', false)).toBe('fix  登录 录错 错误  now 误');
  });

  it('keeps the index current through every kind of write', async () => {
    const { driver, collections, inboxes: col } = await open();
    await col.bulkUpsert([inbox(1, 'Lan'), inbox(2, 'Hoa'), inbox(3, 'Mai')]);
    await col.upsert(inbox(1, 'Cúc'));
    expect(await col.search('lan')).toEqual([]);
    expect(keys(await col.search('cuc'))).toEqual([1]);

    await col.patch(2, { name: 'Đào' });
    expect(await col.search('hoa')).toEqual([]);
    expect(keys(await col.search('dao'))).toEqual([2]);

    await col.patch(2, { last_message: { text: 'xin chào' } });
    expect(keys(await col.search('chao'))).toEqual([2]);

    await col.update({ selector: { id: 3 } }, { $set: { 'last_message.text': 'tạm biệt' } as any });
    expect(keys(await col.search('biet'))).toEqual([3]);
    await col.update({ selector: { id: 3 } }, { $set: { name: 'Huệ' } });
    expect(keys(await col.search('hue'))).toEqual([3]);
    // An update that leaves the searched fields alone still goes through SQL.
    await col.update({ selector: { id: 3 } }, { $inc: { updated_at: 1 } });
    expect(keys(await col.search('hue'))).toEqual([3]);

    await col.modify(1, (doc) => doc && { ...doc, phone: '0909 123 456' });
    expect(keys(await col.search('123'))).toEqual([1]);
    await col.bulkModify([2, 1], (doc, id) => doc && { ...doc, phone: `0909 77${id}` });
    expect(keys(await col.search('123'))).toEqual([]);
    expect(keys(await col.search('0909 771'))).toEqual([1]);

    await col.remove(2);
    expect(await col.search('dao')).toEqual([]);
    await col.removeWhere({ selector: { id: 3 } });
    expect(await col.search('hue')).toEqual([]);
    await integrity(driver, 'inboxes___sqw', 'inboxes___sqt');
    await col.bulkUpsert([inbox(4, 'Lan', { phone: '0912' }), inbox(5, 'Mai')]);
    await expectFreshIndex(driver, collections, 'inboxes');
  });

  it('indexes a key written twice in one call with its last document', async () => {
    const { driver, collections, inboxes: col } = await open();
    await col.bulkUpsert([inbox(1, 'Lan'), inbox(1, 'Cúc'), inbox(2, 'Mai'), inbox(2, 'Hoa')]);
    expect(keys(await col.search('cuc'))).toEqual([1]);
    expect(await col.search('lan')).toEqual([]);
    expect(await col.search('mai')).toEqual([]);
    await expectFreshIndex(driver, collections, 'inboxes');
  });

  it('writes the entries of a call in rising rowid order, whatever the order of the documents', async () => {
    const statements: SqlStatement[] = [];
    const driver = await makeDriver();
    const collections = { inboxes: inboxesWith(sync), messages: messagesWith(sync) };
    const db = await createDatabase({
      driver,
      collections,
      plugins: [{ name: 'log', onStatement: (event) => statements.push(...event.statements) }],
    });
    const col = db.collection('inboxes');
    const ids = [907, 3, 52, 1, 640, 18];
    await col.bulkUpsert(ids.map((id) => inbox(id, `Lan ${id}`)));

    const sorted = [...ids].sort((a, b) => a - b);
    // The rows themselves, which is the order the triggers of `column` index them in.
    const [upsert] = statements.filter((s) => /^INSERT INTO "inboxes"/.test(s.sql));
    expect(upsert.batchParams!.map((p) => p[0])).toEqual(sorted);
    const inserts = statements.filter((s) => /^INSERT INTO "inboxes___sq[wt]"/.test(s.sql));
    if (sync === 'column') expect(inserts).toEqual([]);
    else expect(inserts.length).toBeGreaterThan(0);
    // The rowid is the last parameter with `hash`, the first with `js`.
    const rowids = (s: SqlStatement) => s.batchParams!.map((p) => (sync === 'hash' ? p[p.length - 1] : p[0]));
    for (const insert of inserts) expect(rowids(insert)).toEqual(sorted);
    expect(keys(await col.search('lan')).sort((a, b) => Number(a) - Number(b))).toEqual([1, 3, 18, 52, 640, 907]);
    await expectFreshIndex(driver, collections, 'inboxes');
  });

  it('an upsert ifNewer that is skipped leaves the index alone', async () => {
    const { driver, collections, inboxes: col } = await open();
    await col.upsert(inbox(1, 'Lan', { updated_at: 10 }));
    expect(await col.upsert(inbox(1, 'Cúc', { updated_at: 5 }), { ifNewer: 'updated_at' })).toBe(false);
    expect(keys(await col.search('lan'))).toEqual([1]);
    expect(await col.search('cuc')).toEqual([]);
    expect(await col.upsert(inbox(1, 'Đào', { updated_at: 20 }), { ifNewer: 'updated_at' })).toBe(true);
    expect(keys(await col.search('dao'))).toEqual([1]);
    expect(await col.search('lan')).toEqual([]);
    await expectFreshIndex(driver, collections, 'inboxes');
  });

  it('indexes the writes of a batch', async () => {
    const { db, driver, collections, inboxes: col } = await open();
    await col.upsert(inbox(1, 'Lan'));
    await db.batch((tx) => {
      tx.collection('inboxes').upsert(inbox(2, 'Mai'));
      tx.collection('inboxes').patch(1, { name: 'Cúc' });
      tx.collection('messages').upsert({ id: 1, inbox_id: 2, created_at: 1, text: 'giao hàng' });
    });
    expect(keys(await col.search('cuc'))).toEqual([1]);
    expect(keys(await col.search('mai'))).toEqual([2]);
    expect(keys(await db.collection('messages').search('giao'))).toEqual([1]);
    await expectFreshIndex(driver, collections, 'inboxes');
  });

  it('an update in the same commit as an upsert builds on it', async () => {
    const { inboxes: col } = await open();
    await col.upsert(inbox(1, 'Lan'));
    await Promise.all([
      col.upsert(inbox(1, 'Lan', { phone: '0911' })),
      col.update({ selector: { id: 1 } }, { $set: { name: 'Cúc' } }),
    ]);
    const doc = await col.get(1);
    expect(doc).toMatchObject({ name: 'Cúc', phone: '0911' });
    expect(keys(await col.search('cuc'))).toEqual([1]);
  });

  it('survives a large mixed write load with a consistent index', async () => {
    const { driver, collections, inboxes: col, messages: msgs } = await open();
    const words = ['đơn', 'hàng', 'giao', 'cường', 'lan', 'mai', 'gấp'];
    const word = (i: number) => words[i % words.length];
    await col.bulkUpsert(Array.from({ length: 300 }, (_, i) => inbox(i + 1, `${word(i)} ${word(i * 3)} ${i}`)));
    await msgs.bulkUpsert(
      Array.from({ length: 1000 }, (_, i) => ({ id: i + 1, inbox_id: 1 + (i % 300), created_at: i, text: word(i * 7) }))
    );
    const writes: Promise<unknown>[] = [];
    for (let i = 0; i < 300; i += 3) {
      writes.push(col.patch(i + 1, { name: `${word(i + 1)} mới` }));
      writes.push(col.upsert(inbox(i + 2, word(i + 5), { phone: `09${i}` })));
      writes.push(msgs.remove(i + 1));
    }
    await Promise.all(writes);
    await integrity(driver, ...ALL_TABLES);
    await expectFreshIndex(driver, collections, 'inboxes');
    await expectFreshIndex(driver, collections, 'messages');
    const expected = (await col.find()).filter((doc) => doc.name.includes('mới')).length;
    expect(await col.search('moi', { limit: 1000 })).toHaveLength(expected);
  });

  it('lists search fields only once each, and refuses unusable ones', async () => {
    await expect(
      createDatabase({
        driver: new NodeSqliteDriver(),
        collections: {
          bad: defineCollection({ fields: { id: t.int(), done: t.boolean() }, primaryKey: 'id', search: { done: 1 } }),
        },
      })
    ).rejects.toThrow(/must hold text or a number/);
    const plain = defineCollection({ fields: { id: t.int(), name: t.string() }, primaryKey: 'id' });
    const db = await createDatabase({ driver: new NodeSqliteDriver(), collections: { plain } });
    await expect(db.collection('plain').search('x')).rejects.toThrow(/declares no search fields/);
  });

  it('works with a string primary key', async () => {
    const notes = defineCollection({
      fields: { key: t.string(), body: t.string() },
      primaryKey: 'key',
      search: { body: 1 },
      searchSync: sync,
    });
    const driver = new NodeSqliteDriver();
    const db = await createDatabase({ driver, collections: { notes } });
    const col = db.collection('notes');
    await col.bulkUpsert([
      { key: 'a', body: 'mua sữa' },
      { key: 'b', body: 'mua bánh' },
    ]);
    await col.upsert({ key: 'a', body: 'đi chợ' });
    expect(keys(await col.search('mua'))).toEqual(['b']);
    expect(keys(await col.search('cho'))).toEqual(['a']);
    await col.patch('b', { body: 'mua cá' });
    await col.remove('a');
    expect(keys(await col.search('ca'))).toEqual(['b']);
    await integrity(driver, 'notes___sqw');
    await expectFreshIndex(driver, { notes }, 'notes', 'key');
  });
});

const ALL_SYNCS: SearchSync[] = ['hash', 'js', 'sql', 'column'];

const notesFields = { id: t.int(), title: t.string(), body: t.string().nullable(), tag: t.string() };
type Note = { id: number; title: string; body: string | null; tag: string };
const notesWith = (searchSync: SearchSync, normalize: 'none' | 'accents') =>
  defineCollection({
    fields: notesFields,
    primaryKey: 'id',
    indexes: [['tag']],
    search: { title: { weight: 5, normalize }, body: { normalize, match: 'both' } },
    searchSync,
  });

describe.each(ALL_SYNCS)('normalize none and accents, searchSync %s', (sync) => {
  const open = async (normalize: 'none' | 'accents') => {
    const driver = new NodeSqliteDriver();
    const collections = { notes: notesWith(sync, normalize) };
    const db = await createDatabase({ driver, collections });
    return { db, driver, collections, notes: db.collection('notes') };
  };
  const note = (id: number, title: string, body: string | null = null): Note => ({ id, title, body, tag: 'a' });

  it('none: the text as it is, lowercase', async () => {
    const { notes } = await open('none');
    await notes.bulkUpsert([note(1, 'Nguyễn Văn Cường'), note(2, 'Nguyen Van A'), note(3, 'Đơn hàng', 'GIAO gấp')]);
    expect(keys(await notes.search('nguyễn'))).toEqual([1]);
    expect(keys(await notes.search('NGUYỄN cường'))).toEqual([1]);
    expect(keys(await notes.search('nguyen'))).toEqual([2]);
    expect(keys(await notes.search('đơn'))).toEqual([3]);
    expect(await notes.search('don')).toEqual([]);
    // Substring, separators kept: "o gấ" is in "giao gấp".
    expect(keys(await notes.search('o gấ'))).toEqual([3]);
    const [hit] = await notes.search('cườ');
    expect(highlight(hit.doc.title, hit.ranges.title)).toBe('Nguyễn Văn <mark>Cườ</mark>ng');
  });

  it('accents: accents off, đ as d, by the tokenizer', async () => {
    const { notes } = await open('accents');
    await notes.bulkUpsert([note(1, 'Nguyễn Văn Cường'), note(2, 'Đơn hàng', 'Giao gấp cho Zoë')]);
    expect(keys(await notes.search('nguyen'))).toEqual([1]);
    expect(keys(await notes.search('NGUYỄN cuong'))).toEqual([1]);
    expect(keys(await notes.search('don hang'))).toEqual([2]);
    expect(keys(await notes.search('đơn'))).toEqual([2]);
    expect(keys(await notes.search('o gap'))).toEqual([2]);
    expect(keys(await notes.search('zoe'))).toEqual([2]);
    const [hit] = await notes.search('cuo');
    expect(highlight(hit.doc.title, hit.ranges.title)).toBe('Nguyễn Văn <mark>Cườ</mark>ng');
    const [gap] = await notes.search('gap');
    expect(highlight(gap.doc.body!, gap.ranges.body)).toBe('Giao <mark>gấp</mark> cho Zoë');
  });

  it('keeps the index current through every kind of write', async () => {
    const { driver, collections, notes } = await open('accents');
    await notes.bulkUpsert([note(1, 'Lan'), note(2, 'Hoa', 'xin chào'), note(3, 'Mai')]);
    await notes.upsert(note(1, 'Cúc'));
    await notes.patch(2, { body: 'tạm biệt' });
    await notes.patch(3, { tag: 'b' });
    await notes.update({ selector: { id: 3 } }, { $set: { title: 'Huệ' } });
    await notes.modify(2, (doc) => doc && { ...doc, title: 'Đào' });
    await notes.upsert(note(4, 'Mận'), { ifNewer: 'id' });
    expect(keys(await notes.search('cuc'))).toEqual([1]);
    expect(await notes.search('lan')).toEqual([]);
    expect(keys(await notes.search('biet dao'))).toEqual([2]);
    expect(await notes.search('chao')).toEqual([]);
    expect(keys(await notes.search('hue'))).toEqual([3]);
    await expectFreshIndex(driver, collections, 'notes');
    await notes.remove(1);
    await notes.removeWhere({ selector: { tag: 'b' } });
    expect(keys(await notes.search('cuc hue'))).toEqual([]);
    await expectFreshIndex(driver, collections, 'notes');
  });

  it('a document with no text has no entries', async () => {
    const { driver, collections, notes } = await open('none');
    await notes.bulkUpsert([note(1, '', null), note(2, 'Lan')]);
    await notes.upsert(note(2, ''));
    expect(await notes.search('lan')).toEqual([]);
    await notes.upsert(note(1, 'Mai'));
    expect(keys(await notes.search('mai'))).toEqual([1]);
    await expectFreshIndex(driver, collections, 'notes');
  });
});

const contactsWith = (searchSync: SearchSync, normalize?: 'none' | 'accents') =>
  defineCollection({
    fields: { id: t.int(), name: t.string(), phones: t.array(t.string()), labels: t.array(t.string()) },
    primaryKey: 'id',
    search: normalize
      ? { name: { normalize }, labels: { normalize, match: 'both' } }
      : { name: 1, phones: { weight: 5, digits: true }, labels: { match: 'both' } },
    searchSync,
  });
type Contact = DocOf<ReturnType<typeof contactsWith>>;

describe.each(driverSyncs)('array search fields on %s, searchSync %s', (_, sync, makeDriver) => {
  const open = async () => {
    const driver = await makeDriver();
    const collections = { contacts: contactsWith(sync) };
    const db = await createDatabase({ driver, collections });
    return { driver, collections, contacts: db.collection('contacts') };
  };
  const contact = (id: number, phones: string[], labels: string[] = []): Contact => ({
    id,
    name: `Contact ${id}`,
    phones,
    labels,
  });

  it('finds a document by any item of an array', async () => {
    const { contacts } = await open();
    await contacts.bulkUpsert([
      contact(1, ['037 744 358', '+84 912 345 678'], ['Khách sỉ']),
      contact(2, ['0988 111 222'], ['vip', 'Đà Nẵng']),
      contact(3, []),
    ]);
    for (const q of ['744', '0377', '912 345', '345678']) expect(keys(await contacts.search(q))).toEqual([1]);
    expect(keys(await contacts.search('111'))).toEqual([2]);
    expect(keys(await contacts.search('khach si'))).toEqual([1]);
    expect(keys(await contacts.search('nang'))).toEqual([2]);
    expect(keys(await contacts.search('danang'))).toEqual([2]);
  });

  it('never matches across two items', async () => {
    const { contacts } = await open();
    await contacts.upsert(contact(1, ['0901', '2345'], ['ab', 'cd']));
    expect(keys(await contacts.search('0901'))).toEqual([1]);
    expect(keys(await contacts.search('234'))).toEqual([1]);
    // "09012345" holds both, the items do not
    expect(await contacts.search('012')).toEqual([]);
    expect(await contacts.search('123')).toEqual([]);
    expect(await contacts.search('abcd')).toEqual([]);
    expect(await contacts.search('bcd')).toEqual([]);
  });

  it('makes a phrase of words in a row inside one item only', async () => {
    const { contacts } = await open();
    await contacts.bulkUpsert([
      contact(1, [], ['hotfix', 'tech debt']),
      contact(2, [], ['needs review', 'hotfix tech']),
    ]);
    const hits = await contacts.search('hotfix tech');
    expect(hits.map((hit) => [hit.key, hit.by])).toEqual([
      [2, 'phrase'],
      [1, 'words'],
    ]);
    const [review] = await contacts.search('needs review');
    expect([review.key, review.by]).toEqual([2, 'phrase']);
    // Words match in any order, wherever they are, as in one text
    expect(keys(await contacts.search('debt hotfix'))).toEqual([1]);
  });

  it('reports the items that matched, by index, with ranges in each', async () => {
    const { contacts } = await open();
    await contacts.upsert(contact(1, ['0377 443 58', '0912 345', '0912 999']));
    const [hit] = await contacts.search('0912');
    expect(hit.fields).toEqual(['phones']);
    expect(Object.keys(hit.ranges)).toEqual(['phones.1', 'phones.2']);
    expect(highlight(hit.doc.phones[1], hit.ranges['phones.1'])).toBe('<mark>0912</mark> 345');
    const [inside] = await contacts.search('4435');
    expect(highlight(inside.doc.phones[0], inside.ranges['phones.0'])).toBe('0377 <mark>443 5</mark>8');
  });

  it('keeps the index current as items are added, changed and removed', async () => {
    const { driver, collections, contacts } = await open();
    await contacts.upsert(contact(1, ['0901 111']));
    await contacts.upsert(contact(1, ['0902 222', '0901 111']));
    expect(keys(await contacts.search('222'))).toEqual([1]);
    await contacts.patch(1, { phones: ['0903 333'] });
    expect(await contacts.search('222')).toEqual([]);
    expect(await contacts.search('111')).toEqual([]);
    expect(keys(await contacts.search('333'))).toEqual([1]);
    await contacts.upsert(contact(2, ['0904 444'], ['x']));
    await contacts.patch(2, { phones: [] });
    expect(await contacts.search('444')).toEqual([]);
    await expectFreshIndex(driver, collections, 'contacts');
  });

  it('skips the items that hold no text', async () => {
    const { contacts } = await open();
    await contacts.upsert({ ...contact(1, []), phones: ['', null, 'không số', '0905 555'] as any });
    const [hit] = await contacts.search('555');
    expect(Object.keys(hit.ranges)).toEqual(['phones.3']);
  });
});

describe('array search fields', () => {
  it('none and accents index each item too', async () => {
    for (const normalize of ['none', 'accents'] as const) {
      const db = await createDatabase({
        driver: new NodeSqliteDriver(),
        collections: { contacts: contactsWith('js', normalize) },
      });
      const contacts = db.collection('contacts');
      await contacts.upsert({ id: 1, name: 'A', phones: [], labels: ['Hà Nội', 'Sài Gòn'] });
      expect(keys(await contacts.search('sài'))).toEqual([1]);
      // Words match in any order, wherever they are, as in one text
      expect(keys(await contacts.search('gòn hà'))).toEqual([1]);
      // "Hà Nội\nSài Gòn": a substring holds no line break, so none runs across the items
      expect(keys(await contacts.search('ội sà'))).toEqual([]);
      expect(keys(await contacts.search('à nộ'))).toEqual([1]);
    }
  });

  it('refuses an array of what is not text, and arrays with searchSync sql', async () => {
    const make = (fields: Record<string, any>, search: Record<string, any>, searchSync: SearchSync = 'hash') =>
      createDatabase({
        driver: new NodeSqliteDriver(),
        collections: {
          bad: defineCollection({ fields: { id: t.int(), ...fields }, primaryKey: 'id', search, searchSync }),
        },
      });
    await expect(make({ flags: t.array(t.boolean()) }, { flags: 1 })).rejects.toThrow(/or an array of them/);
    await expect(make({ labels: t.array(t.string()) }, { labels: { normalize: 'none' } }, 'sql')).rejects.toThrow(
      /cannot index an array/
    );
  });
});

describe('search sync', () => {
  /** Rows of a word table's segment data: a write that indexes adds to them, one that does not, not. */
  const segments = async (driver: SqlDriver, table: string) => {
    const [[row]] = await driver.execute([{ sql: `SELECT COUNT(*) AS n FROM "${table}_data"` }]);
    return Number(row.n);
  };

  it.each(ALL_SYNCS)('%s: an upsert of the same text indexes it again only with js', async (sync) => {
    const driver = new NodeSqliteDriver();
    const db = await createDatabase({ driver, collections: { notes: notesWith(sync, 'none') } });
    const notes = db.collection('notes');
    await notes.upsert({ id: 1, title: 'Lan', body: 'xin chào', tag: 'a' });
    const before = await segments(driver, 'notes___sqw');
    await notes.upsert({ id: 1, title: 'Lan', body: 'xin chào', tag: 'b' });
    await notes.patch(1, { tag: 'c' });
    const after = await segments(driver, 'notes___sqw');
    if (sync === 'js') expect(after).toBeGreaterThan(before);
    else expect(after).toBe(before);
  });

  it('stores no copy of the text but with column, and a hash with hash', async () => {
    const columns = async (sync: SearchSync) => {
      const driver = new NodeSqliteDriver();
      await createDatabase({ driver, collections: { notes: notesWith(sync, 'none') } });
      const [rows] = await driver.execute([{ sql: "SELECT name FROM pragma_table_xinfo('notes')" }]);
      return rows.map((row) => row.name);
    };
    expect(await columns('hash')).toEqual(['id', 'tag', '_sqh', '_data']);
    expect(await columns('js')).toEqual(['id', 'tag', '_data']);
    expect(await columns('sql')).toEqual(['id', 'tag', '_data']);
    expect(await columns('column')).toEqual(['id', 'tag', '_sqw.title', '_sqw.body', '_sqt.body', '_data']);
  });

  it('refuses what a mode cannot do', async () => {
    const make = (search: Record<string, any>, searchSync?: SearchSync) =>
      createDatabase({
        driver: new NodeSqliteDriver(),
        collections: {
          notes: defineCollection({ fields: notesFields, primaryKey: 'id', search, searchSync }),
        },
      });
    await expect(make({ title: 1 }, 'sql')).rejects.toThrow(/'sql' cannot fold/);
    await expect(make({ title: { digits: true, normalize: 'none' } })).rejects.toThrow(/digits is a kind of fold/);
    await expect(make({ title: { normalize: 'none' }, body: { normalize: 'accents' } })).rejects.toThrow(
      /cannot mix normalize/
    );
    await expect(make({ title: 1 }, 'later' as any)).rejects.toThrow(/unknown searchSync/);
    // fold goes with either; none and accents in different tables are fine.
    await make({ title: { normalize: 'none' }, body: { normalize: 'fold' } });
    await make({ title: { normalize: 'none' }, body: { normalize: 'accents', match: 'substring' } });
  });

  /** A driver that records the SQL it runs, to tell a reindex from a rewrite. */
  class RecordingDriver extends NodeSqliteDriver {
    sql: string[] = [];
    override execute(...args: Parameters<NodeSqliteDriver['execute']>) {
      this.sql.push(...args[0].map((statement) => statement.sql));
      return super.execute(...args);
    }
  }
  /** Writes of documents, which a migration that only reindexes never makes. */
  const rewrites = (driver: RecordingDriver, table: string) =>
    driver.sql.filter((sql) => sql.includes(`RENAME TO`) || sql.startsWith(`INSERT INTO "${table}" `));

  const PAIRS = ALL_SYNCS.flatMap((from) => ALL_SYNCS.filter((to) => to !== from).map((to) => [from, to] as const));

  it.each(PAIRS)('the migration plugin moves an index from %s to %s without rewriting it', async (from, to) => {
    const driver = new RecordingDriver();
    const first = await createDatabase({ driver, collections: { notes: notesWith(from, 'accents') } });
    await first.collection('notes').bulkUpsert([
      { id: 1, title: 'Đơn hàng', body: null, tag: 'a' },
      { id: 2, title: 'Lan', body: 'giao gấp', tag: 'a' },
      { id: 3, title: '', body: null, tag: 'b' },
    ]);
    driver.sql = [];
    const progress: number[] = [];
    const collections = { notes: notesWith(to, 'accents') };
    const second = await createDatabase({
      driver,
      collections,
      plugins: [migration({ batchSize: 2, onProgress: ({ done }) => progress.push(done) })],
    });
    expect(rewrites(driver, 'notes')).toEqual([]);
    // `sql` reads the text with SQL: no document is read.
    expect(progress).toEqual(to === 'sql' ? [] : [2, 3]);
    const notes = second.collection('notes');
    expect(keys(await notes.search('don'))).toEqual([1]);
    expect(keys(await notes.search('ao ga'))).toEqual([2]);
    await expectFreshIndex(driver, collections, 'notes');
    const [tables] = await driver.execute([
      {
        sql: "SELECT name FROM sqlite_master WHERE name LIKE 'notes\\_\\_%' ESCAPE '\\' AND type = 'table' ORDER BY name",
      },
    ]);
    expect(tables.some((row) => row.name === 'notes___sqp')).toBe(to === 'hash');
    // The triggers the migration created keep the index current.
    await notes.upsert({ id: 4, title: 'Mận', body: 'đi chợ', tag: 'a' });
    await notes.patch(2, { body: 'tạm biệt' });
    await notes.remove(1);
    expect(keys(await notes.search('man biet'))).toEqual([]);
    expect(keys(await notes.search('man'))).toEqual([4]);
    await expectFreshIndex(driver, collections, 'notes');
  });

  it.each(['hash', 'js', 'column'] as const)(
    '%s: a change of normalize or of the fields reindexes without rewriting',
    async (sync) => {
      const driver = new RecordingDriver();
      const make = (search: Record<string, any>) =>
        defineCollection({ fields: notesFields, primaryKey: 'id', indexes: [['tag']], search, searchSync: sync });
      const first = await createDatabase({ driver, collections: { notes: make({ title: 1 }) } });
      await first.collection('notes').bulkUpsert([
        { id: 1, title: 'Đơn hàng', body: 'giao gấp', tag: 'a' },
        { id: 2, title: 'Lan', body: null, tag: 'a' },
      ]);
      driver.sql = [];
      const none = { notes: make({ title: { normalize: 'none' } }) };
      const second = await createDatabase({ driver, collections: none, plugins: [migration()] });
      expect(keys(await second.collection('notes').search('đơn'))).toEqual([1]);
      expect(await second.collection('notes').search('don')).toEqual([]);
      await expectFreshIndex(driver, none, 'notes');

      const more = { notes: make({ title: 1, body: { match: 'both' } }) };
      const third = await createDatabase({ driver, collections: more, plugins: [migration()] });
      expect(keys(await third.collection('notes').search('ao ga'))).toEqual([1]);
      await expectFreshIndex(driver, more, 'notes');
      expect(rewrites(driver, 'notes')).toEqual([]);
      expect(await third.collection('notes').find({ selector: { tag: 'a' } })).toHaveLength(2);
    }
  );
});

describe('search and schema changes', () => {
  const plainInboxes = defineCollection({
    fields: inboxFields,
    primaryKey: 'id',
    indexes: [['seller_id', 'updated_at']],
  });

  it('the migration plugin indexes existing documents when search is added, and drops it when removed', async () => {
    const driver = new NodeSqliteDriver();
    const before = await createDatabase({ driver, collections: { inboxes: plainInboxes } });
    await before.collection('inboxes').bulkUpsert([inbox(1, 'Nguyễn Lan'), inbox(2, 'Trần Mai')]);

    const withSearch = await createDatabase({ driver, collections: { inboxes }, plugins: [migration()] });
    expect(keys(await withSearch.collection('inboxes').search('lan'))).toEqual([1]);
    await integrity(driver, 'inboxes___sqw', 'inboxes___sqt');

    const without = await createDatabase({ driver, collections: { inboxes: plainInboxes }, plugins: [migration()] });
    expect(await without.collection('inboxes').count()).toBe(2);
    const [tables] = await driver.execute([
      { sql: "SELECT name FROM sqlite_master WHERE name LIKE 'inboxes\\_\\_%' ESCAPE '\\'" },
    ]);
    expect(tables).toEqual([]);
  });

  it('a weight change keeps the stored index', async () => {
    const driver = new NodeSqliteDriver();
    const db = await createDatabase({ driver, collections: { inboxes } });
    await db.collection('inboxes').upsert(inbox(1, 'Lan'));
    const reweighted = defineCollection({
      fields: inboxFields,
      primaryKey: 'id',
      indexes: [['seller_id', 'updated_at']],
      search: { name: { weight: 1, match: 'both' }, phone: { weight: 5, digits: true }, 'last_message.text': 3 },
    });
    // No migration plugin: a changed layout would start the collection empty.
    const again = await createDatabase({ driver, collections: { inboxes: reweighted } });
    expect(keys(await again.collection('inboxes').search('lan'))).toEqual([1]);
  });

  it('without the migration plugin, a collection that gains search starts empty and searchable', async () => {
    const driver = new NodeSqliteDriver();
    const before = await createDatabase({ driver, collections: { inboxes: plainInboxes } });
    await before.collection('inboxes').upsert(inbox(1, 'Lan'));
    const after = await createDatabase({ driver, collections: { inboxes } });
    const col = after.collection('inboxes');
    expect(await col.count()).toBe(0);
    await col.upsert(inbox(2, 'Mai'));
    expect(keys(await col.search('mai'))).toEqual([2]);
  });

  it('records each weight, and a weight change rewrites nothing', async () => {
    const notes = (weight: number) =>
      defineCollection({
        fields: { id: t.int(), title: t.string(), body: t.string() },
        primaryKey: 'id',
        search: { title: weight, body: 1 },
      });
    const recorded = async (driver: NodeSqliteDriver) => {
      const [[row]] = await driver.execute([{ sql: "SELECT signature FROM _sqlive_meta WHERE name = 'notes'" }]);
      return JSON.parse(String(row.signature)).search.map((f: { weight?: number }) => f.weight);
    };
    const driver = new NodeSqliteDriver();
    const first = await createDatabase({ driver, collections: { notes: notes(3) } });
    await first.collection('notes').bulkUpsert([
      { id: 1, title: 'Weekly report', body: 'draft' },
      { id: 2, title: 'Budget', body: 'see the report' },
    ]);
    expect(await recorded(driver)).toEqual([3, undefined]);

    // No migration plugin: a layout that changed would come back empty.
    const second = await createDatabase({ driver, collections: { notes: notes(1) } });
    expect(await recorded(driver)).toEqual([undefined, undefined]);
    expect(keys(await second.collection('notes').search('report'))).toEqual([1, 2]);

    // A file written before weights were recorded keeps its table too.
    await driver.execute([
      {
        sql: "UPDATE _sqlive_meta SET signature = json_remove(signature, '$.search[0].weight') WHERE name = 'notes'",
      },
    ]);
    const third = await createDatabase({ driver, collections: { notes: notes(5) } });
    expect(await recorded(driver)).toEqual([5, undefined]);
    expect(await third.collection('notes').count()).toBe(2);
  });
});

describe('optimizeSearch', () => {
  const dataBytes = async (driver: SqlDriver, table: string) => {
    const [[row]] = await driver.execute([{ sql: `SELECT SUM(LENGTH(block)) AS n FROM "${table}_data"` }]);
    return Number(row.n);
  };

  it('drops what reindexed documents left in the index, and finds the same', async () => {
    const driver = new NodeSqliteDriver();
    const { db, messages } = await openWith(driver, 'js');
    const docs = Array.from({ length: 3000 }, (_, id) => ({
      id,
      inbox_id: id % 7,
      created_at: id,
      text: `note ${id % 50} shipping order sku${id} ${['great', 'ok', 'in stock'][id % 3]}`,
    }));
    for (let round = 0; round < 4; round++) {
      // Upserted again in small batches, as a socket would: js indexes the same text each time
      for (let i = 0; i < docs.length; i += 25) await messages.bulkUpsert(docs.slice(i, i + 25));
    }
    const before = await dataBytes(driver, 'messages___sqw');
    const found = keys(await messages.search('shipping great', { limit: 1000 })).sort();
    await db.optimizeSearch({ stepPages: 16 });
    expect(await dataBytes(driver, 'messages___sqw')).toBeLessThan(before);
    expect(keys(await messages.search('shipping great', { limit: 1000 })).sort()).toEqual(found);
    await integrity(driver, 'messages___sqw');
    // Nothing left to merge: a second call is quick and changes nothing
    const merged = await dataBytes(driver, 'messages___sqw');
    await db.optimizeSearch();
    expect(await dataBytes(driver, 'messages___sqw')).toBe(merged);
  });

  it('does nothing without search', async () => {
    const db = await createDatabase({
      driver: new NodeSqliteDriver(),
      collections: { plain: defineCollection({ fields: { id: t.int() }, primaryKey: 'id' }) },
    });
    await db.optimizeSearch();
  });
});

describe('search cleanup', () => {
  const notesClean = (cleanup: any, sync: SearchSync = 'js', match: 'words' | 'both' = 'both') =>
    defineCollection({
      fields: { id: t.int(), text: t.string() },
      primaryKey: 'id',
      search: { text: { match, cleanup } },
      searchSync: sync,
    });
  const open = async (cleanup: any = true, sync: SearchSync = 'js', driver: SqlDriver = new NodeSqliteDriver()) => {
    const db = await createDatabase({ driver, collections: { notes: notesClean(cleanup, sync) } });
    return { driver, notes: db.collection('notes') };
  };
  /** Every term of a word table, from FTS5's own vocabulary. */
  const terms = async (driver: SqlDriver, table: string) => {
    await driver.execute([
      { sql: `CREATE VIRTUAL TABLE IF NOT EXISTS temp.v USING fts5vocab(main, "${table}", 'row')` },
    ]);
    const [rows] = await driver.execute([{ sql: 'SELECT term FROM temp.v ORDER BY term' }]);
    return rows.map((row) => String(row.term));
  };
  const HASH = 'a3f9c2e8b7d14f6a9e0c5b2d8f1a7e3c9b4d6f2a';

  it('indexes a link as its host, and drops long words and held-down letters', async () => {
    const { driver, notes } = await open();
    await notes.upsert({ id: 1, text: `See https://www.shop.example.com/p/8f3a?ref=mail now, goooood ${HASH}` });
    const indexed = await terms(driver, 'notes___sqw');
    expect(indexed).toEqual(['com', 'example', 'good', 'now', 'see', 'shop']);
    // The document keeps its text
    expect((await notes.get(1))?.text).toContain(HASH);
  });

  it('finds a cleaned text by a pasted link, its host, or a held-down letter', async () => {
    const { notes } = await open();
    await notes.bulkUpsert([
      { id: 1, text: 'See https://www.shop.example.com/p/8f3a?ref=mail now' },
      { id: 2, text: 'Crèèèème brûlée' },
      { id: 3, text: 'Crème brûlée' },
      { id: 4, text: `code ${HASH}` },
    ]);
    expect(keys(await notes.search('https://shop.example.com/p/other?x=1'))).toEqual([1]);
    expect(keys(await notes.search('shop.example'))).toEqual([1]);
    expect(keys(await notes.search('example.com'))).toEqual([1]);
    // Without its scheme, a path is words: the ones of the link are not in the index
    expect(keys(await notes.search('xem shop.example.com/p/8f3a'))).toEqual([]);
    // Two letters or more of a held-down one find it, and only it
    expect(keys(await notes.search('crèèèèèèèème')).sort()).toEqual([2]);
    expect(keys(await notes.search('creeme brulee'))).toEqual([2]);
    expect(keys(await notes.search('crè')).sort()).toEqual([2, 3]);
    // A hash is not in the index: alone it finds nothing, beside a word it is not asked for
    expect(keys(await notes.search(HASH))).toEqual([]);
    expect(keys(await notes.search(`code ${HASH}`))).toEqual([4]);
  });

  it('cleans a link inside a message, and only one with a scheme', async () => {
    const { notes } = await open();
    await notes.bulkUpsert([
      { id: 1, text: 'Have a look at https://shop.example.com/products/tee-123?ref=mail and tell me' },
      { id: 2, text: 'voilàhttps://x.com/p/1 here' },
      { id: 3, text: 'Ship to Paris/Île-de-France please' },
      { id: 4, text: 'fb.com/jane.doe.shop.5555 message me' },
      { id: 5, text: 'see www.abc-shop.com/sp/99 there' },
    ]);
    // The words around a link, its host, the link pasted again
    expect(keys(await notes.search('have a look tell'))).toEqual([1]);
    expect(keys(await notes.search('at shop.example.com and'))).toEqual([1]);
    expect(keys(await notes.search('tee-123'))).toEqual([]);
    // A scheme right after a word: the word stays whole
    expect(keys(await notes.search('voilà'))).toEqual([2]);
    // Without a scheme, nothing is a link: all of it stays words
    expect(keys(await notes.search('île de france'))).toEqual([3]);
    expect(keys(await notes.search('jane.doe.shop'))).toEqual([4]);
    expect(keys(await notes.search('sp 99'))).toEqual([5]);
  });

  it('cleans the substring index and its query the same way', async () => {
    const { notes } = await open();
    await notes.bulkUpsert([
      { id: 1, text: 'it is sooooo late' },
      { id: 2, text: 'link https://www.abc-shop.vn/sp/123456' },
    ]);
    expect(keys(await notes.search('isssooooooooo'))).toEqual([1]);
    expect(keys(await notes.search('soola'))).toEqual([1]);
    expect(keys(await notes.search('bc-shop'))).toEqual([2]);
    expect(keys(await notes.search('3456'))).toEqual([]);
  });

  it('keeps spaceless text, which is one long word, and cuts at maxLength', async () => {
    const { driver, notes } = await open({ maxLength: 20, maxWordLength: 8 });
    const thai = 'สวัสดีครับยินดีต้อนรับ';
    await notes.upsert({ id: 1, text: thai });
    await notes.upsert({ id: 2, text: 'hello there friend. The rest is not indexed' });
    expect(keys(await notes.search('ยินดี'))).toEqual([1]);
    expect(keys(await notes.search('friend'))).toEqual([2]);
    expect(keys(await notes.search('indexed'))).toEqual([]);
    expect((await terms(driver, 'notes___sqw')).includes('indexed')).toBe(false);
  });

  it.each(['js', 'hash', 'column'] as const)('%s: cleans the same with every JavaScript sync', async (sync) => {
    const { notes } = await open(true, sync);
    await notes.upsert({ id: 1, text: 'See https://shop.example.com/p/8f3a now' });
    expect(keys(await notes.search('https://shop.example.com/p/9'))).toEqual([1]);
    expect(keys(await notes.search('8f3a'))).toEqual([]);
  });

  it('options turn each part off', async () => {
    const { notes } = await open({ links: false, repeats: false, maxWordLength: 0 });
    await notes.upsert({ id: 1, text: `https://shop.example.com/p/8f3a goooood ${HASH}` });
    expect(keys(await notes.search('8f3a'))).toEqual([1]);
    expect(keys(await notes.search('goooood'))).toEqual([1]);
    expect(keys(await notes.search(HASH))).toEqual([1]);
  });

  it('highlights what a cleaned field matched', async () => {
    const { notes } = await open();
    await notes.upsert({ id: 1, text: 'goooood one https://shop.example.com/p/8f3a' });
    const [hit] = await notes.search('gooooooood https://shop.example.com/p/1');
    const text = hit.doc.text;
    expect(highlight(text, hit.ranges.text)).toBe(
      '<mark>goooood</mark> one https://<mark>shop</mark>.<mark>example</mark>.<mark>com</mark>/p/8f3a'
    );
  });

  it('refuses cleanup with digits or searchSync sql, and negative lengths', async () => {
    const make = (options: any, searchSync: SearchSync = 'js') =>
      createDatabase({
        driver: new NodeSqliteDriver(),
        collections: {
          bad: defineCollection({
            fields: { id: t.int(), text: t.string() },
            primaryKey: 'id',
            search: { text: options },
            searchSync,
          }),
        },
      });
    await expect(make({ digits: true, cleanup: true })).rejects.toThrow(/cleanup is for text/);
    await expect(make({ normalize: 'none', cleanup: true }, 'sql')).rejects.toThrow(/cannot clean text/);
    await expect(make({ cleanup: { maxWordLength: -1 } })).rejects.toThrow(/0 or more/);
  });

  it('a change of cleanup reindexes the collection', async () => {
    const driver = new NodeSqliteDriver();
    const first = await createDatabase({ driver, collections: { notes: notesClean(false) } });
    await first.collection('notes').upsert({ id: 1, text: 'https://shop.example.com/p/8f3a' });
    expect(keys(await first.collection('notes').search('8f3a'))).toEqual([1]);
    const second = await createDatabase({ driver, collections: { notes: notesClean(true) }, plugins: [migration()] });
    expect(await second.collection('notes').count()).toBe(1);
    expect(keys(await second.collection('notes').search('8f3a'))).toEqual([]);
    expect(keys(await second.collection('notes').search('shop'))).toEqual([1]);
  });
});

describe('highlight and snippet', () => {
  it('escapes text but not the marks', () => {
    const escape = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;');
    expect(highlight('<b> & cường', [[6, 11]], { escape })).toBe('&lt;b> &amp; <mark>cường</mark>');
  });

  it('cuts around the first match at word boundaries', () => {
    const text = 'Xin chào anh, hôm qua em đã đặt một đơn hàng gồm ba món nhưng đến giờ vẫn chưa thấy giao tới nhà';
    const at = text.indexOf('đơn');
    const out = snippet(text, [[at, at + 3]], { length: 40 });
    expect(out).toContain('<mark>đơn</mark>');
    expect(out.startsWith('…')).toBe(true);
    expect(out.endsWith('…')).toBe(true);
    expect(out.replace(/<\/?mark>|…/g, '').length).toBeLessThanOrEqual(64);
    expect(snippet('ngắn', [[0, 4]])).toBe('<mark>ngắn</mark>');
  });

  it('keeps the start of the text whole when the match is near it', () => {
    const text =
      'Yesterday I sent the new translation for the French version of the guide, but the old one is still online.';
    const at = text.indexOf('new');
    expect(snippet(text, [[at, at + 3]], { length: 60, open: '<em>', close: '</em>' })).toBe(
      'Yesterday I sent the <em>new</em> translation for the French version of…'
    );
  });
});
