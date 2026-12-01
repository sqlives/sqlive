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

| Option   | Default                             | What                                                   |
| -------- | ----------------------------------- | ------------------------------------------------------ |
| `weight` | `1`                                 | How much a match in this field counts in the ranking   |
| `match`  | `words`, or `substring` with digits | [`words`, `substring` or `both`](#how-a-query-matches) |
| `digits` | `false`                             | Keep only the digits: for phone numbers                |

Changing a weight takes effect at once. Adding a field, removing one, or changing its `match` or
`digits` changes how the collection is stored: with the [`migration` plugin](./plugins#migration)
the collection is rewritten and its documents indexed; without it, it starts empty. The same
happens once when a version of sqlive changes how search text is normalised.

## How a query matches

The query and the stored text go through the same normalising: lowercase, and the accents of
Latin, Greek and Cyrillic letters removed (`é`, `ü`, `ñ`, `ç`, `ã`, `ư`…), with `đ` as `d`. Then
each field matches the way it was declared.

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
which is several times the size of the text, so leave it off long text such as comment bodies.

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

## search

```ts
const hits = await tasks.search(text, { selector, limit, skip, order, groupBy });
```

| Option     | Default     | What                                                                |
| ---------- | ----------- | ------------------------------------------------------------------- |
| `selector` |             | Only documents that also match this [selector](./queries#selectors) |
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

### selector

The selector filters the matches, as in a query. Fields with an index or a column are cheapest to
filter on.

```ts
await tasks.search('revis'); // 4 (Revisar), 5 (Revisão)
await tasks.search('revis', { selector: { project_id: 8 } }); // 4
```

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
sort, its first), with `group` and `count`. For "which tasks have a comment about this", from a
collection of comments:

```ts
const comments = defineCollection({
  fields: { id: t.int(), task_id: t.int(), created_at: t.int(), body: t.string() },
  primaryKey: 'id',
  indexes: [['task_id', 'created_at']],
  search: { body: 1 },
});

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

Wraps each range of a field's text in marks. `escape` applies to the text and not to the marks:
pass an HTML escaper when the result goes into `innerHTML`.

```ts
import { highlight } from 'sqlive';

const [hit] = await tasks.search('muller');
highlight(hit.doc.reporter.name, hit.ranges['reporter.name']); // 'Zoë <mark>Müller</mark>'
highlight(text, ranges, { open: '**', close: '**' });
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

const [hit] = await comments.search('ban dich');
snippet(hit.doc.body, hit.ranges.body, { length: 60 });
// 'Hôm qua em đã gửi <mark>bản</mark> <mark>dịch</mark> mới cho phiên <mark>bản</mark> tiếng Pháp, nhưng…'
```

Takes the options of `highlight`, plus `length` (default 60) and `ellipsis` (default `…`).

## Cost

Measured with `node:sqlite` on 300,000 comments of about 600 bytes:

| What                                              | Time            |
| ------------------------------------------------- | --------------- |
| Writing, with search on the comment body          | about 2× slower |
| File size                                         | +16%            |
| A word in 180,000 comments: best 50, or newest 50 | 80–100 ms       |
| The same, grouped by task                         | 210 ms          |
| Three words together (19 tasks)                   | 40 ms           |
| 20,000 tasks by reporter name or by phone         | 1–4 ms          |

The work follows the number of matching documents. A word found in most of the collection is the
slow case: wait for two or three characters before searching, as a search box usually does.

Each search field adds a column of normalised text to the table, and an FTS5 index over it; the
index reads its text from that column instead of keeping its own copy.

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

## Platforms

FTS5 and its trigram tokenizer are compiled into `node:sqlite` and the sqlite-wasm build the
[browser driver](../drivers/web) uses. op-sqlite leaves FTS5 out unless the app asks for it; see
[React Native](../drivers/react-native#full-text-search). Without FTS5, a database with search
fields fails to open with `no such module: fts5`.
