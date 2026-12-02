import { describe, expect, it } from 'vitest';
import { createDatabase, defineCollection, highlight, snippet, t } from '../src';
import type { DocOf, SqlDriver } from '../src';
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

const inboxes = defineCollection({
  fields: inboxFields,
  primaryKey: 'id',
  indexes: [['seller_id', 'updated_at']],
  search: {
    name: { weight: 10, match: 'both' },
    phone: { weight: 5, digits: true },
    'last_message.text': 1,
  },
});
type Inbox = DocOf<typeof inboxes>;

const messages = defineCollection({
  fields: { id: t.int(), inbox_id: t.int(), created_at: t.int(), text: t.string() },
  primaryKey: 'id',
  indexes: [['inbox_id', 'created_at']],
  search: { text: 1 },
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

const openWith = async (driver: SqlDriver) => {
  const db = await createDatabase({ driver, collections: { inboxes, messages } });
  return { db, driver, inboxes: db.collection('inboxes'), messages: db.collection('messages') };
};

/** FTS5's own check that the index holds exactly what the content columns say. */
const integrity = async (driver: SqlDriver, ...tables: string[]) => {
  for (const table of tables) {
    await driver.execute([{ sql: `INSERT INTO "${table}" ("${table}", rank) VALUES ('integrity-check', 1)` }]);
  }
};
const ALL_TABLES = ['inboxes___sqw', 'inboxes___sqt', 'messages___sqw'];

const keys = (hits: { key: string | number }[]) => hits.map((hit) => hit.key);

// The browser's build too: FTS5 and its tokenizers are compile-time options of each SQLite.
const drivers: [string, () => SqlDriver | Promise<SqlDriver>][] = [
  ['node:sqlite', () => new NodeSqliteDriver()],
  ['sqlite-wasm', () => WasmMemoryDriver.open()],
];

describe.each(drivers)('search on %s', (_, makeDriver) => {
  const open = async () => openWith(await makeDriver());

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
    const { driver, inboxes: col } = await open();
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

    await col.remove(2);
    expect(await col.search('dao')).toEqual([]);
    await col.removeWhere({ selector: { id: 3 } });
    expect(await col.search('hue')).toEqual([]);
    await integrity(driver, 'inboxes___sqw', 'inboxes___sqt');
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
    const { driver, inboxes: col, messages: msgs } = await open();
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
    await integrity(driver, 'notes___sqw');
  });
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
