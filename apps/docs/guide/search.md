# Full-text search

A collection lists the fields to search in its schema, and `collection.search` finds documents by
the words in them. It runs on SQLite's FTS5, with the text normalised so that accents and case do
not matter: `echeance` finds "échéance", `muller` finds "Müller", `dang nhap` finds "đăng nhập".

```ts
const tasks = defineCollection({
  fields: {
    id: t.int(),
    project_id: t.int(),
    updated_at: t.int(),
    title: t.string(),
    reporter: t.object({ name: t.string(), phone: t.string().nullable() }),
    last_comment: t.string(),
  },
  primaryKey: 'id',
  indexes: [['project_id', 'updated_at']],
  search: {
    title: { weight: 10, match: 'both' },
    'reporter.name': 5,
    'reporter.phone': { weight: 5, digits: true },
    last_comment: 1,
  },
});

const hits = await db.collection('tasks').search('echeance');
// [{ key: 1, doc: {...}, score: 2.56, by: 'words', fields: ['title'], ranges: { title: [[11, 19]] } }]
```

The examples on this page search these tasks:

| id  | title                            | reporter.name    | reporter.phone      | last_comment                  |
| --- | -------------------------------- | ---------------- | ------------------- | ----------------------------- |
| 1   | Corriger l’échéance du rapport   | François Lefèvre | `+33 6 12 34 56 78` | Le café est prêt              |
| 2   | Übersetzung im Menü prüfen       | Zoë Müller       |                     | Danke, sieht gut aus          |
| 3   | Sửa lỗi đăng nhập trên Safari    | Nguyễn Văn An    | `037 744 358`       | Đã sửa xong, nhờ kiểm tra lại |
| 4   | Revisar la configuración del año | José Ñúñez       | `0912 345 678`      | La señal del menú falla       |
| 5   | Atualizar a página de opções     | João Gonçalves   |                     | Revisão feita                 |
| 6   | build_448 fails on Windows       | Søren Kjærgaard  |                     |                               |

| Member                                        | Does                                                 |
| --------------------------------------------- | ---------------------------------------------------- |
| [`search` in the schema](#declaring-fields)   | Which fields to index, how to match them, and weight |
| [`collection.search(text, options)`](#search) | Finds documents, ranked, filtered, paged or grouped  |
| [`highlight(text, ranges)`](#highlight)       | Marks the matches in a field's text                  |
| [`snippet(text, ranges)`](#snippet)           | A short piece around the first match, marked         |

## Declaring fields

`search` maps a field, or a dotted path into an object, to its weight or to its options. The value
there must be text or a number.

```ts
search: {
  title: 10,                                // words, weight 10
  'reporter.phone': { digits: true },       // any 3 digits or more
  last_comment: { weight: 1 },
}
```

| Option      | Default                             | What                                                                |
| ----------- | ----------------------------------- | ------------------------------------------------------------------- |
| `weight`    | `1`                                 | How much a match in this field counts in the ranking                |
| `match`     | `words`, or `substring` with digits | [`words`, `substring` or `both`](#how-a-query-matches)              |
| `digits`    | `false`                             | Keep only the digits: for phone numbers                             |
| `normalize` | `fold`                              | [`fold`, `accents` or `none`](#normalize): what is done to the text |
| `cleanup`   | off                                 | [What the index leaves out](#cleanup): link paths, long words…      |

Next to `search`, the collection's `searchSync` picks [how the index follows the
documents](#searchsync): `hash` (the default), `js`, `sql` or `column`.

```ts
const comments = defineCollection({
  fields: { id: t.int(), task_id: t.int(), created_at: t.int(), body: t.string() },
  primaryKey: 'id',
  indexes: [['task_id', 'created_at']],
  search: { body: 1 },
  searchSync: 'js', // written once, seldom edited: index without a hash
});
```

Changing a weight takes effect at once. Adding a field, removing one, or changing its `match`,
`digits`, `normalize` or `cleanup`, or the collection's `searchSync`, changes how the collection is stored:
with the [`migration` plugin](./plugins#migration) only the search tables are rebuilt from the
stored documents (which stay as they are); without it, the collection starts empty. The same
happens once when a version of SQLive changes how search text is normalised.

## How a query matches

The query and the stored text go through the same normalising. With the default,
[`normalize: 'fold'`](#normalize): lowercase, and the accents of Latin, Greek and Cyrillic letters
removed (`é`, `ü`, `ñ`, `ç`, `ã`, `å`…), with `đ` as `d`. Then each field matches the way it was
declared.

The marks of other scripts are kept, because there they make a different word: Thai, Lao and
Khmer write vowels and tones as marks (`ไก่` is not `ไข่`), and Japanese turns `か` into `が` with
one.

Letters that are letters of their own, not a letter with a mark, stay as they are: `ø`, `ł`, `ß`,
`æ`. `søren` finds "Søren" but `soren` does not, and `strasse` does not find "Straße".

### words

Each word of the query must start a word of the document, in any field listed as `words`, in any
order. The last word may be half typed, so results follow the user's typing. A document that
misses one of the words is not found.

```ts
await tasks.search('ÉCHÉANCE'); // 1: case and accents do not matter
await tasks.search('menu'); // 2 (Menü in the title), 4 (menú in the last comment)
await tasks.search('mu'); // 2: Müller starts with it, Menü does not
await tasks.search('an nguyen'); // 3: Nguyễn Văn An, the words in any order
await tasks.search('nunez'); // 4: José Ñúñez
await tasks.search('448'); // 6: build_448, `_` separates words
```

A word in the middle of another (`figuracion`) does not match as a word.

When the words also come in a row, in the query's order and inside one field, the hit is a
`phrase` match, and ranks above those that only hold the words somewhere: `dang nhap` finds task 3
as a `phrase`, while `pagina opcoes` finds task 5 by `words`, since "de" sits between them.

### Scripts without spaces

Chinese, Japanese, Thai, Lao, Khmer and Myanmar are written without spaces between words, so a
sentence would be one long word, found only by its start. Their text is also indexed as overlapping
pairs of characters: `修复登录错误` as `修复 复登 登录 录错 错误`. A query is split the same way, so:

```ts
// title: '修复登录错误'
await tasks.search('登录'); // found: a two-character word inside the sentence
await tasks.search('登录错误'); // found, as a phrase: its pairs are in a row
await tasks.search('错误登录'); // nothing: the same characters, not in that order
await tasks.search('误'); // found: one character matches anywhere
```

This applies only to the characters of those scripts. Latin text is stored exactly as before, and
an app with no such text pays nothing for it. Korean puts spaces between words, so it is matched
like Latin text: `서울` finds "서울에서".

### substring

Any run of 3 characters or more, with spaces and punctuation ignored on both sides. For short
fields where users type part of a word: names, titles, codes. It is stored in a trigram index,
which is about three times the size of the text, so leave it off long text such as comment bodies
(see [Cost](#cost)).

```ts
// title: { match: 'both' }
await tasks.search('figuracion'); // 4: inside "configuración"
await tasks.search('dangnhap'); // 3: "đăng nhập", the space ignored
await tasks.search('build448'); // 6: build_448
await tasks.search('am'); // nothing: under 3 characters, and not the start of a word
```

`both` matches either way. A word match ranks above a document found only by substring.

### digits

Only the digits of the field and of the query are compared, so a number matches however it was
written: `037 744 358`, `037-744-358` and `037744358` are the same. With `digits`, `match` defaults
to `substring`: any 3 digits or more.

```ts
// 'reporter.phone': { digits: true }
await tasks.search('744'); // 3: 037 744 358
await tasks.search('0377-44'); // 3
await tasks.search('1234'); // 1 (+33 6 12 34 …), 4 (0912 345 …)
await tasks.search('77'); // nothing: under 3 digits
```

### normalize

What a field's text goes through before it is indexed, and the query before it is looked up.

| `normalize`      | Done by              | Accents | `đ` as `d` | Spaceless scripts      | `substring` ignores separators | `digits` |
| ---------------- | -------------------- | ------- | ---------- | ---------------------- | ------------------------------ | -------- |
| `fold` (default) | JavaScript, on write | removed | yes        | found inside sentences | yes                            | yes      |
| `accents`        | SQLite's tokenizer   | removed | yes        | a sentence is one word | no                             | no       |
| `none`           | nothing (lowercase)  | kept    | no         | a sentence is one word | no                             | no       |

For Latin text, Vietnamese included, `fold` and `accents` find the same documents. They differ
on the rest of the table:

| Document → query                         | `fold` | `accents` | `none` |
| ---------------------------------------- | ------ | --------- | ------ |
| `Đakovo` ← `dakovo`                      | ✓      | ✓         |        |
| `Đakovo` ← `đak`                         | ✓      | ✓         | ✓      |
| `修复登录错误` ← `登录`                  | ✓      |           |        |
| `build_448` ← `build448` (substring)     | ✓      |           |        |
| `0912 345 678` ← `0912345678` (`digits`) | ✓      |           |        |

`accents` exists for [`searchSync: 'sql'`](#searchsync), which cannot run JavaScript; `none` for
text that should be matched as written. With `none` and `accents`, `highlight` and `snippet` mark
what the tokenizer matched: a word that starts with the typed word, ignoring case (and accents,
with `accents`).

The word table of a collection has one tokenizer, and so does its substring table: their fields
cannot mix `none` and `accents` (opening the database says so). `fold` goes with either. `digits`
is a kind of `fold`.

### cleanup

Every distinct word of a field is an entry of its index. In chat text the words of the language
are few and come back again and again; most entries come from what appears once: the path of a
link, ids, tokens, a letter held down. `cleanup` leaves those out of the index. The document keeps
its text, and `highlight` and `snippet` mark it as usual.

```ts
search: {
  text: {
    cleanup: true;
  }
} // the defaults below
search: {
  text: {
    cleanup: {
      maxLength: 2000;
    }
  }
} // and only the first 2000 characters
```

| Option          | Default | What the index gets                                                                            |
| --------------- | ------- | ---------------------------------------------------------------------------------------------- |
| `links`         | `true`  | A link as its host: `https://www.shop.example.com/p/8f3a?ref=x` as `shop.example.com`          |
| `maxWordLength` | `32`    | No word longer than this (hashes, tokens). Text without spaces (Chinese, Thai) is kept. 0: all |
| `repeats`       | `true`  | A letter three times or more as two: `soooo` as `soo`                                          |
| `maxLength`     | `0`     | Only the first this many characters. 0: all of it                                              |

A link is `http://` or `https://` and what follows up to a space, anywhere in the text. Without
the scheme nothing is taken for a link: `shop.com/p/12` or `Paris/Île-de-France` stay words, as a link
typed by hand seldom has more than its host.

The query is cleaned the same way, in each field that has `cleanup`:

| Document → query                                       | Found |
| ------------------------------------------------------ | ----- |
| `see https://shop.example.com/p/8f3a` ← the same link  | ✓     |
| `see https://shop.example.com/p/8f3a` ← any other path | ✓     |
| `see https://shop.example.com/p/8f3a` ← `8f3a`         |       |
| `soooo` ← `so`, `soo`, `sooooooo`                      | ✓     |
| `so` ← `soooo`                                         |       |
| `code <a 40-character hash>` ← `code <the hash>`       | ✓     |
| `code <a 40-character hash>` ← `<the hash>` alone      |       |

A typed word that a cleaned field leaves out is not asked for at all, unless every typed word is.
Cleaning is done in JavaScript, so not with `searchSync: 'sql'`, and not with `digits`. It costs
a couple of microseconds per text on write.

## searchSync

How a collection's search tables follow its documents. The tables are the same FTS5 indexes in
every mode, and every mode removes a document's entries when the document is removed. What
differs is where the text comes from when a document is written:

| `searchSync`     | Indexes a write                               | Same text written again | Extra storage                          |
| ---------------- | --------------------------------------------- | ----------------------- | -------------------------------------- |
| `hash` (default) | JavaScript, when the text's hash changed      | skipped                 | 8 bytes per document, the hash         |
| `js`             | JavaScript, every upsert                      | indexed again           | none                                   |
| `sql`            | triggers, reading the text from `_data`       | skipped                 | none                                   |
| `column`         | triggers, reading a column of normalised text | skipped                 | a copy of each field's normalised text |

- **`hash`** suits most collections: data synced from a server is often written again with its
  text unchanged (a list fetched again, a socket event and a sync for the same row), and that costs
  little more than writing the document.
- **`js`** is the quickest when every document is written once and its text seldom changes, like
  comments: no hash to compute or store. Each upsert of a document that is already there
  indexes its text again, about four times what `hash` pays for it (see [Cost](#cost)).
- **`sql`** needs no JavaScript at all, so it also follows writes made with raw SQL. It cannot
  fold: its fields take `normalize: 'accents'` or `'none'`.
- **`column`** is the layout of earlier versions: the normalised text is stored a second time, in
  columns of the main table, and the index reads it from there.

A `patch` or `update` that changes a search field reads the document first with `hash` and `js`
(as with computed fields), since JavaScript makes the text; one that changes other fields does not
touch the index in any mode.

With `hash` and `js`, the index holds no copy of the text: a write that bypasses SQLive (raw SQL
on the table) leaves it as it was, and the way to put such a row right is to write it again
through SQLive. Its index entries are keyed by rowid; SQLive never runs a full `VACUUM`, which may
renumber the rows of a collection with a string primary key, and neither should the app.

## search

```ts
const hits = await tasks.search(text, { selector, fields, limit, skip, order, groupBy });
```

| Option     | Default     | What                                                                |
| ---------- | ----------- | ------------------------------------------------------------------- |
| `selector` |             | Only documents that also match this [selector](./queries#selectors) |
| `fields`   | all         | [Look only in these search fields](#fields)                         |
| `limit`    | `50`        | Results to return                                                   |
| `skip`     | `0`         | Results to leave out first: the next page                           |
| `order`    | `relevance` | [`relevance`, `matches` or a sort](#order)                          |
| `groupBy`  |             | [One result per value of a field](#groupby)                         |

A text with nothing to search (empty, or only punctuation) resolves to `[]`. A search is not live:
run it again when the text changes, as a search box does on each keystroke.

### Hits

| Field    | What                                                                                                         |
| -------- | ------------------------------------------------------------------------------------------------------------ |
| `key`    | The primary key                                                                                              |
| `doc`    | The document                                                                                                 |
| `score`  | bm25 relevance, higher is better; compare it between hits of one search with the same `by`. `0` under a sort |
| `by`     | `phrase` (the words in a row), `words` (all of them, anywhere) or `substring`: each ranks above the next     |
| `fields` | The search fields the query was found in, in schema order                                                    |
| `ranges` | For each of those fields, where: `[start, end)` offsets into its text                                        |
| `group`  | With `groupBy`: the group's value                                                                            |
| `count`  | With `groupBy`: how many documents of the group match                                                        |

`fields` tells a result row what to show: the title when the title matched, the reporter, or the
last comment.

```ts
const [hit] = await tasks.search('0912');
hit.fields; // ['reporter.phone']
highlight(hit.doc.reporter.phone, hit.ranges['reporter.phone']); // '<mark>0912</mark> 345 678'
```

`populate` attaches [relations](/guide/schema#relations) to each hit's `doc`, as reads do; with
`groupBy`, to the best match of each group:

```ts
const hits = await tasks.search('report', { populate: ['assignee'] });
hits[0].doc.assignee; // the assignee, or null
```

### selector

The selector filters the matches, as in a query. Fields with an index or a column are cheapest to
filter on.

```ts
await tasks.search('revis'); // 4 (Revisar), 5 (Revisão)
await tasks.search('revis', { selector: { project_id: 8 } }); // 4
```

### fields

By default a search looks in every search field. `fields` limits it to some, by the paths the
schema lists, so that each kind of result is a search of its own, with its own `limit` and `skip`:

```ts
// search: { name: { weight: 10, match: 'both' }, phone: { digits: true } }
const byName = await contacts.search(text, { fields: ['name'], limit: 5 });
const byPhone = await contacts.search(text, { fields: ['phone'], limit: 5 });
```

The index is not touched: the match looks in the columns of those fields, and ranks as it always
does, with the weights of the schema. `fields` and `ranges` of the hits name those fields alone.
A text that has nothing to look for in them, such as letters for a `digits` field, resolves to `[]`
without a query. A path that is not a search field, or an empty list, is an error.

### order

- `relevance` (the default): best first. The kind of match decides first: `phrase`, then
  `words`, then `substring`. Within a kind, bm25 ranks the matches, with each field's weight. With
  `groupBy`, see [how groups rank](#how-groups-rank).
- a sort, as a [query](./queries#sort) takes it: newest first, say. The ranking is skipped.
- `matches`: with `groupBy` only, the groups with the most matching documents first.

```ts
await comments.search('version', { order: [{ created_at: 'desc' }], limit: 20 });
```

### groupBy

Groups the matches by a field and returns one result per group: its best match (or, under a
sort, its first), with `group` and `count`. For "which tasks have a comment about this", from the
[`comments` collection above](#declaring-fields):

```ts
const byTask = await db.collection('comments').search('nouvelle version', { groupBy: 'task_id', limit: 50 });
// [{ group: 10, count: 2, by: 'phrase', doc: <its best matching comment>, ranges: { body: [...] } }, ...]
```

Documents with no value in the field are left out.

The whole search is one SQL statement, but SQLite has to go through every matching comment before
it can return the first group: it reads the comment's `task_id` and adds it to that task's group,
counting it and keeping the best match. Only once every match is in can it tell which groups come
first, so the time follows the number of matching comments, not `limit`: a word found in 100,000
comments costs 100,000 of those steps, whether the page holds 10 groups or 50. Group by a field with
a column (one in an index, or marked `.column()`), so that each step reads a column instead of
parsing the document.

#### How groups rank

Under `relevance`, a group ranks by its best match, and the kind of that match decides first.
Between groups whose best matches are of the same kind, the one with more matches comes first;
bm25 decides only after that. Searching `nouvelle version`:

| Task | Matching comments                                        | Best match | Rank |
| ---- | -------------------------------------------------------- | ---------- | ---- |
| 10   | 2, one of them "Nouvelle version: le déploiement passe…" | `phrase`   | 1st  |
| 11   | 1, "La nouvelle version est déployée."                   | `phrase`   | 2nd  |
| 12   | 5 × "Version prête, la nouvelle traduction arrive"       | `words`    | 3rd  |

`order: 'matches'` counts first instead: 12, 10, 11.

To show the groups as tasks, read them by key:

```ts
const found = await db.collection('tasks').findByIds(byTask.map((hit) => hit.group as number));
```

### Several collections

`search` covers one collection. Results from several, such as tasks matched by title and tasks
matched through their comments, are merged by the app, which decides their order:

```ts
const [byTitle, byComment] = await Promise.all([
  tasks.search(text, { limit: 50 }),
  comments.search(text, { groupBy: 'task_id', limit: 50 }),
]);
const seen = new Set(byTitle.map((hit) => hit.key));
const rest = byComment.filter((hit) => !seen.has(hit.group as number));
```

## highlight

Wraps each range of a field's text in marks.

| Option   | Default   | What it does                                                                   |
| -------- | --------- | ------------------------------------------------------------------------------ |
| `open`   | `<mark>`  | Put before each match: any string, `<em>`, `<b class="hit">`, `**`             |
| `close`  | `</mark>` | Put after each match                                                           |
| `escape` | none      | Applied to the text and not to the marks: pass an HTML escaper for `innerHTML` |

```ts
import { highlight } from 'sqlive';

const [hit] = await tasks.search('muller');
highlight(hit.doc.reporter.name, hit.ranges['reporter.name']); // 'Zoë <mark>Müller</mark>'
highlight(text, ranges, { open: '<em>', close: '</em>' }); // 'Zoë <em>Müller</em>'
highlight(text, ranges, { open: '**', close: '**' }); // Markdown
highlight(text, ranges, { escape: escapeHtml });
```

In a UI framework, rendering the ranges as elements avoids HTML altogether:

```tsx
const parts = [];
let at = 0;
for (const [from, to] of ranges) {
  parts.push(text.slice(at, from), <mark key={from}>{text.slice(from, to)}</mark>);
  at = to;
}
parts.push(text.slice(at));
```

## snippet

A piece of about `length` characters around the first match, cut at spaces, with `…` where text
was left out. For a long field such as a comment.

```ts
import { snippet } from 'sqlive';

// body: 'Yesterday I sent the new translation for the French version of the guide, but the old
//        one is still online, so readers keep finding it first.'
const [hit] = await comments.search('french version');
snippet(hit.doc.body, hit.ranges.body, { length: 60 });
// '…translation for the <mark>French</mark> <mark>version</mark> of the guide, but the old…'
snippet(hit.doc.body, hit.ranges.body, { open: '<em>', close: '</em>' });
// '…translation for the <em>French</em> <em>version</em> of the guide, but the old…'
```

Takes the options of `highlight`, plus `length` (default 60) and `ellipsis` (default `…`).

## What search stores

Declaring search fields adds these to the database. None of them is part of the documents.

| What                                    | Name                                        | With `searchSync` | Holds                                       |
| --------------------------------------- | ------------------------------------------- | ----------------- | ------------------------------------------- |
| An FTS5 table per collection, for words | `<collection>___sqw`, such as `tasks___sqw` | all               | The word index of the `words` fields        |
| An FTS5 table, for substrings           | `<collection>___sqt`                        | all               | The trigram index of the `substring` fields |
| A column of the collection's table      | `_sqh`                                      | `hash`            | A hash of the document's search texts       |
| A small table                           | `<collection>___sqp`                        | `hash`            | Rows to index, during a write; else empty   |
| A column per field, for `words`         | `_sqw.<field>`, such as `_sqw.title`        | `column`          | The text normalised                         |
| A column per field, for `substring`     | `_sqt.<field>`, such as `_sqt.title`        | `column`          | The same, with spaces and punctuation gone  |

With `column`, for a task titled "Remove login flow", `_sqw.title` holds `remove login flow` and
`_sqt.title` `removeloginflow`. The FTS5 tables read their text from those columns (external
content), so the text is stored there and once more as the original inside `_data`. In the other
modes the FTS5 tables are contentless (`content=''`): they hold the index alone, and the text is
stored once, in `_data`.

When each is made:

- **The tables and columns** are created when the database opens with a schema that declares the
  field (`createDatabase`), with the triggers of the mode. A field added to a collection that
  already has documents changes how it is stored: the [`migration` plugin](./plugins#migration)
  indexes each stored document without rewriting it; without it, the collection starts empty.
- **The index entries** are written with the document, in the same transaction: by the statements
  SQLive adds after the write (`hash`, `js`) or by triggers (`sql`, `column`).

The columns do not show in documents returned by `find`, `live` or `search`, only to plain SQL,
such as `SELECT *` in the [DevTools](./devtools) Query tab. Names starting with `_sq` are
reserved, so they never clash with a field.

## Cost

### By searchSync

Measured with `node:sqlite`, through SQLive. Writes are the time per document: inserts in batches
of 1,000, upserts of documents already stored in batches of 500, patches one call each.

200,000 comments, `body` searched by words (60% of 20–120 characters, 30% of 120–600, 10% of
600–3,000):

| `searchSync` | File       | Insert    | Patch, other field | Upsert, same text | Upsert, new text | Search |
| ------------ | ---------- | --------- | ------------------ | ----------------- | ---------------- | ------ |
| (no search)  | 136 MB     | 14 µs     | 42 µs              | 56 µs             | 127 µs           |        |
| `column`     | 254 MB     | 72 µs     | 77 µs              | 77 µs             | 261 µs           | 70 ms  |
| `sql`¹       | 178 MB     | 62 µs     | 55 µs              | 51 µs             | 245 µs           | 76 ms  |
| `js`         | **176 MB** | **33 µs** | **45 µs**          | 184 µs            | 228 µs           | 75 ms  |
| `hash`       | 183 MB     | 63 µs     | 54 µs              | 58 µs             | 245 µs           | 69 ms  |

50,000 tasks, a three-word `title` matched by `both` and the reporter's phone number:

| `searchSync` | File    | Insert    | Patch, other field | Upsert, same text | Upsert, new text | Search |
| ------------ | ------- | --------- | ------------------ | ----------------- | ---------------- | ------ |
| `column`     | 32.2 MB | 35 µs     | 34 µs              | 25 µs             | 55 µs            | 4.8 ms |
| `sql`¹       | 33.9 MB | 36 µs     | 35 µs              | 25 µs             | 73 µs            | 4.7 ms |
| `js`         | 33.8 MB | **12 µs** | 33 µs              | 88 µs             | 77 µs            | 4.8 ms |
| `hash`       | 32.3 MB | 38 µs     | 30 µs              | **23 µs**         | 75 µs            | 5.0 ms |

¹ With `normalize: 'accents'`, the others with `fold`.

- **Long text** is where the modes differ in size: `column` stores the normalised text a second
  time, 70 MB more than the others for these comments. For short fields such as names the copy
  is a few bytes and the file is about the same in every mode.
- **`js` writes a new document fastest**, about twice `hash`, but pays for each upsert of a
  document already there, text unchanged or not. With comments written once, or twice when a
  socket event and a sync cross, it comes out ahead: below about one upsert in four of a stored
  comment, `js` costs less than `hash`.
- **`hash` and `sql`** cost about the same; `sql` follows raw SQL writes too, `hash` can fold.
- **Searching** costs the same in every mode: it reads the same FTS5 index.

### By field

Each search field costs on every write and in the file. The table below is measured with
`node:sqlite` and `searchSync: 'column'` on 100,000 documents of about 700 bytes of JSON (a
45-character title, a 600-character body and a phone number), written in batches of 2,000, against
the same documents without search. In the other modes the column is not stored:

| Search field                   | Column, per document | Index, per document | File  | Writes |
| ------------------------------ | -------------------- | ------------------- | ----- | ------ |
| None                           |                      |                     | 82 MB | 10 µs  |
| `title` (45 characters), words | 47 B                 | 44 B                | +30%  | 25 µs  |
| `title`, substring             | 38 B                 | 123 B               | +37%  | 36 µs  |
| `title`, both                  | 85 B                 | 167 B               | +45%  | 53 µs  |
| `phone` (10 digits), `digits`  | 10 B                 | 38 B                | +5%   | 24 µs  |
| `body` (600 characters), words | 602 B                | 333 B               | +191% | 88 µs  |
| `body`, substring              | 475 B                | 1,511 B             | +252% | 252 µs |
| `body`, both                   | 1,078 B              | 1,844 B             | +376% | 334 µs |

"Writes" is the time per document in a batch; a single `upsert` adds its own round trip on top.
As a rule of thumb:

- **The column** is about the length of the text: `words` keeps its spaces, `substring` drops them.
- **A word index** is about half to one times the text: one entry per distinct word of a document.
- **A substring index** is about three times the text: one entry per run of 3 characters. On a
  long field it is the largest part of the file and the slowest part of a write, which is why
  `substring` and `both` are for short fields (names, titles, codes) and `words` for long text.
- **The file can grow more than the column and index add up to.** SQLite stores rows in pages of
  4 KB; a wider row fits fewer rows on a page and leaves more of each page empty. With the body
  column, the documents table went from 821 to 2,053 bytes per document. A document whose text is
  long enough to overflow a page pays this the most.

Reads, measured with `node:sqlite` on 300,000 comments:

| Search                                            | Time      |
| ------------------------------------------------- | --------- |
| A word in 180,000 comments: best 50, or newest 50 | 80–100 ms |
| The same, grouped by task                         | 210 ms    |
| Three words together (19 tasks)                   | 40 ms     |
| 20,000 tasks by reporter name or by phone         | 1–4 ms    |

The work follows the number of matching documents. A word found in most of the collection is the
slow case: wait for two or three characters before searching, as a search box usually does.

## Size

`db.size({ collections: true })` gives the size of each search index of a collection (see
[Storage housekeeping](./writes#storage-housekeeping)):

```ts
const { collections } = await db.size({ collections: true });
collections.comments.search; // { words: 516_096 }
collections.tasks.search; // { words: 1_363_968, substring: 1_273_856 }
```

- `words` is the index of fields with `match: 'words'`, `substring` that of `match: 'substring'`;
  a field with `match: 'both'` counts in both.
- Removing a document removes its words from the index in the same transaction: search stops
  finding it at once, whichever write removed it (`remove`, `removeByIds`, `removeWhere`, or an
  update that changes the text).
- The space comes back later. FTS5 records a removal as a marker and drops the old entries when it
  merges its segments, which it does little by little as more is written. A word leaves the index
  once no document has it and every segment that held it has been merged.
- Right after a large removal, `search` in `db.size()` may therefore barely move. Once the segments
  are merged, their pages turn into free pages, and `db.compact()` gives those back.

### optimizeSearch

```ts
await db.optimizeSearch(); // every search index merged into one segment
await db.compact(); // the pages it freed given back to the file system
```

FTS5 merges its segments as it is written, so an index that only grows needs nothing more. A
document indexed again is another matter: its old entries stay in an older segment until a merge
reaches it, and with [`searchSync: 'js'`](#searchsync) every upsert indexes the text again, changed
or not. Measured on 100k messages each upserted three more times, the index grew 13% and searches
got 30% slower; `optimizeSearch()` brought both back in 0.3 s. Better still is not to index the
same text again: `hash` skips it.

It rewrites the whole index, `stepPages` pages per transaction (default 64, a few milliseconds),
with a turn of the event loop between them so reads and writes go in between. Call it when the
app is idle after a large sync, not after every write.

## Platforms

FTS5 and its trigram tokenizer are compiled into `node:sqlite` and the sqlite-wasm build the
[browser driver](../drivers/web) uses. Contentless tables (every `searchSync` but `column`) need
SQLite 3.43 or later, and `normalize: 'accents'` on a substring field 3.45. `node:sqlite` (from
Node 22.13), sqlite-wasm and op-sqlite 19 (3.53) are newer. An app that has op-sqlite use the
system's SQLite on an older iOS should use `column`. op-sqlite leaves FTS5 out unless the app asks for it; see
[React Native](../drivers/react-native#full-text-search). Without FTS5, a database with search
fields fails to open with `no such module: fts5`.
