# Full-text search

A collection lists the fields to search in its schema, and `collection.search` finds documents by
the words in them. It runs on SQLite's FTS5, with the text normalised so that accents and case do
not matter: `nguyen` finds "Nguyễn", `don` finds "Đơn".

```ts
const contacts = defineCollection({
  fields: {
    id: t.int(),
    owner_id: t.int(),
    name: t.string(),
    phone: t.string().nullable(),
    last_message: t.object({ text: t.string() }).nullable(),
    updated_at: t.int(),
  },
  primaryKey: 'id',
  indexes: [['owner_id', 'updated_at']],
  search: {
    name: { weight: 10, match: 'both' },
    phone: { weight: 5, digits: true },
    'last_message.text': 1,
  },
});

const hits = await db.collection('contacts').search('cuong');
// [{ key: 1, doc: {...}, score: 4.2, by: 'words', fields: ['name', 'last_message.text'], ranges: { name: [[11, 16]], ... } }]
```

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
  name: 10,                                 // words, weight 10
  phone: { digits: true },                  // any 3 digits or more
  'last_message.text': { weight: 1 },
}
```

| Option   | Default                             | What                                                   |
| -------- | ----------------------------------- | ------------------------------------------------------ |
| `weight` | `1`                                 | How much a match in this field counts in the ranking   |
| `match`  | `words`, or `substring` with digits | [`words`, `substring` or `both`](#how-a-query-matches) |
| `digits` | `false`                             | Keep only the digits: for phone numbers                |

Changing a weight takes effect at once. Adding a field, removing one, or changing its `match` or
`digits` changes how the collection is stored: with the [`migration` plugin](./plugins#migration)
the collection is rewritten and its documents indexed; without it, it starts empty.

## How a query matches

The query and the stored text go through the same normalising: lowercase, accents removed, `đ` as
`d`. Then each field matches the way it was declared.

### words

Each word of the query must start a word of the document, in any field listed as `words`, in any
order. The last word may be half typed, so results follow the user's typing.

```ts
await contacts.search('nguyen'); // Nguyễn Văn Cường
await contacts.search('cuo'); // Nguyễn Văn Cường, Cường Đô La
await contacts.search('cuong nguyen'); // Nguyễn Văn Cường
await contacts.search('448'); // myname_448: `_` separates words
```

A word in the middle of another (`guyen`) does not match.

### substring

Any run of 3 characters or more, with spaces and punctuation ignored on both sides. For short
fields where users type part of a word: names, handles, codes. It is stored in a trigram index,
which is several times the size of the text, so leave it off long text such as message bodies.

```ts
// name: { match: 'both' }
await contacts.search('guyen'); // Nguyễn Văn Cường
await contacts.search('vancuong'); // Nguyễn Văn Cường
await contacts.search('myname448'); // myname_448
await contacts.search('am'); // nothing: under 3 characters, and not the start of a word
```

`both` matches either way. A word match ranks above a document found only by substring.

### digits

Only the digits of the field and of the query are compared, so a number matches however it was
written: `037 744 358`, `037-744-358` and `037744358` are the same. With `digits`, `match` defaults
to `substring`: any 3 digits or more.

```ts
// phone: { digits: true }, phone '037 744 358'
await contacts.search('744'); // found
await contacts.search('0377-44'); // found
await contacts.search('77'); // nothing: under 3 digits
```

## search

```ts
const hits = await contacts.search(text, { selector, limit, skip, order, groupBy });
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
| `by`     | `words`, or `substring` when only a substring matched: those come after every word match                     |
| `fields` | The search fields the query was found in, in schema order                                                    |
| `ranges` | For each of those fields, where: `[start, end)` offsets into its text                                        |
| `group`  | With `groupBy`: the group's value                                                                            |
| `count`  | With `groupBy`: how many documents of the group match                                                        |

`fields` tells a result row what to show: the name when the name matched, the phone, or the last
message.

```ts
const [hit] = await contacts.search('0912');
hit.fields; // ['phone']
highlight(hit.doc.phone, hit.ranges.phone); // '<mark>0912</mark> 345 678'
```

### selector

The selector filters the matches, as in a query. Fields with an index or a column are cheapest to
filter on.

```ts
await contacts.search('lan', { selector: { owner_id: 7 } });
```

### order

- `relevance` (the default): best first. bm25 ranks the matches, with each field's weight, and a
  word match always ranks above a substring-only one.
- a sort, as a [query](./queries#sort) takes it: newest first, say. The ranking is skipped.
- `matches`: with `groupBy` only, the groups with the most matching documents first.

```ts
await messages.search('invoice', { order: [{ created_at: 'desc' }], limit: 20 });
```

### groupBy

Groups the matches by a field and returns one result per group: its best match (or, under a
sort, its first), with `group` and `count`. For "which conversations mention this", from a
collection of messages:

```ts
const messages = defineCollection({
  fields: { id: t.int(), chat_id: t.int(), created_at: t.int(), text: t.string() },
  primaryKey: 'id',
  indexes: [['chat_id', 'created_at']],
  search: { text: 1 },
});

const chats = await db.collection('messages').search('invoice', { groupBy: 'chat_id', order: 'matches', limit: 50 });
// [{ group: 12, count: 31, doc: <its best matching message>, ranges: { text: [...] } }, ...]
```

The grouping runs in SQLite. Every match is read to count it, so the cost follows the number of
matching documents, not `limit`. Group by a field with a column (one in an index, or marked
`.column()`), so that reading it does not parse the document. Documents with no value in the field
are left out.

To show the groups as conversations, read them by key:

```ts
const found = await db.collection('chats').findByIds(chats.map((hit) => hit.group as number));
```

### Several collections

`search` covers one collection. Results from several, such as chats matched by name and chats
matched through their messages, are merged by the app, which decides their order:

```ts
const [byName, byMessage] = await Promise.all([
  chats.search(text, { limit: 50 }),
  messages.search(text, { groupBy: 'chat_id', order: 'matches', limit: 50 }),
]);
const seen = new Set(byName.map((hit) => hit.key));
const rest = byMessage.filter((hit) => !seen.has(hit.group as number));
```

## highlight

Wraps each range of a field's text in marks. `escape` applies to the text and not to the marks:
pass an HTML escaper when the result goes into `innerHTML`.

```ts
import { highlight } from 'sqlive';

highlight('Nguyễn Văn Cường', [[11, 16]]); // 'Nguyễn Văn <mark>Cường</mark>'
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
was left out. For a long field such as a message.

```ts
import { snippet } from 'sqlive';

snippet(hit.doc.text, hit.ranges.text, { length: 60 });
// '…hôm qua em đã đặt một <mark>đơn</mark> hàng gồm ba món nhưng…'
```

Takes the options of `highlight`, plus `length` (default 60) and `ellipsis` (default `…`).

## Cost

Measured with `node:sqlite` on 300,000 messages of about 600 bytes:

| What                                              | Time            |
| ------------------------------------------------- | --------------- |
| Writing, with search on the message text          | about 2× slower |
| File size                                         | +16%            |
| A word in 180,000 messages: best 50, or newest 50 | 80–100 ms       |
| The same, grouped into conversations              | 210 ms          |
| Three words together (19 conversations)           | 40 ms           |
| 20,000 contacts by name or by phone               | 1–4 ms          |

The work follows the number of matching documents. A word found in most of the collection is the
slow case: wait for two or three characters before searching, as a search box usually does.

Each search field adds a column of normalised text to the table, and an FTS5 index over it; the
index reads its text from that column instead of keeping its own copy.

## Platforms

FTS5 and its trigram tokenizer are compiled into `node:sqlite` and the sqlite-wasm build the
[browser driver](../drivers/web) uses. op-sqlite leaves FTS5 out unless the app asks for it; see
[React Native](../drivers/react-native#full-text-search). Without FTS5, a database with search
fields fails to open with `no such module: fts5`.
