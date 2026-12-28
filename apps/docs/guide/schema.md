# Schema

A collection is declared with `defineCollection`. The document type comes from `fields`, so
selectors, sorts and writes are type-checked.

```ts
import { defineCollection, t } from '@sqlive/core';
import type { DocOf } from '@sqlive/core';

export const tasks = defineCollection({
  version: 1,
  fields: {
    id: t.int(),
    project_id: t.int(),
    archived: t.boolean(),
    updated_at: t.int(),
    title: t.string(),
    status: t.string<'open' | 'in_progress' | 'done'>(),
    assignee: t.object({ id: t.int(), name: t.string() }).nullable(),
    label_ids: t.array(t.int()),
    meta: t.json<{ source?: string }>().optional(),
  },
  primaryKey: 'id',
  indexes: [
    ['project_id', 'archived', 'updated_at'],
    ['project_id', 'archived', 'assignee.id', 'updated_at'],
    { path: 'label_ids', multi: true, orderBy: ['project_id', 'archived', 'updated_at'] },
  ],
});

export type Task = DocOf<typeof tasks>;
```

The other pages of this guide use this collection.

## defineCollection

| Option       | Default | What                                                                       |
| ------------ | ------- | -------------------------------------------------------------------------- |
| `fields`     |         | The fields of a document, built with [`t`](#field-types)                   |
| `primaryKey` |         | The field that identifies a document: a required `t.int()` or `t.string()` |
| `indexes`    | `[]`    | The [indexes](#indexes) to keep                                            |
| `version`    | `0`     | Bump it when stored data must be rebuilt, see [Versions](#versions)        |
| `search`     |         | Fields for [full-text search](./search#declaring-fields), with weights     |
| `cache`      |         | `'memory'` holds every document [in memory](#collections-held-in-memory)   |

Pass the collections to `createDatabase` under the names they are reached by:

```ts
const db = await createDatabase({ driver, collections: { tasks, comments } });
db.collection('tasks'); // typed as Collection<Task>
```

### primaryKey

An integer primary key is the table's rowid: the cheapest key there is, with no index of its own.
A string key gets a unique index. Either way, it is also the last tie-break of every sort.

```ts
defineCollection({ fields: { id: t.int(), ... }, primaryKey: 'id' }); // rowid
defineCollection({ fields: { key: t.string(), ... }, primaryKey: 'key' }); // TEXT UNIQUE
```

## Field types

### t.string

A string. With a type argument, a union of strings.

```ts
title: t.string(),
status: t.string<'open' | 'in_progress' | 'done'>(),
```

### t.int and t.float

A number. `int` is stored as an integer in its column, `float` as a real; in the document both are
plain JSON numbers.

```ts
updated_at: t.int(),
score: t.float(),
```

### t.boolean

`true` or `false`. In a column it is stored as `1` or `0`; selectors take `true` and `false`.

```ts
archived: t.boolean(),
```

### t.array

An array of one item type. An array field can be queried by element (`{ label_ids: 3 }`) and
indexed with a [`multi` index](#array-indexes).

```ts
label_ids: t.array(t.int()),
labels: t.array(t.object({ id: t.int(), name: t.string() })),
```

### t.object

An object with typed members. Its members can be reached with dotted paths in selectors, sorts and
indexes: `'assignee.id'`.

```ts
assignee: t.object({ id: t.int(), name: t.string() }).nullable(),
```

### t.json

Anything JSON can hold, typed by its argument and not checked further. For data the app reads but
does not query on.

```ts
meta: t.json<{ source?: string; raw?: unknown }>().optional(),
```

### t.computed

A value derived from the document on every write, for indexing on something the document does not
hold as a plain field. See [Computed fields](#computed-fields).

```ts
title_key: t.computed(t.string(), (doc: { title: string }) => doc.title.trim().toLowerCase()),
```

## Modifiers

### .nullable()

The value may be `null`.

```ts
assignee: t.object({ id: t.int() }).nullable(), // { id: 7 } or null
```

### .optional()

The key may be missing from the document.

```ts
meta: t.json<Record<string, string>>().optional(), // the type is `meta?: ...`
```

### .column()

Keeps a real column for a scalar even though no index needs one. For a field that is filtered on
often but is not worth an index: the filter reads the column instead of the JSON.

```ts
priority: t.int().column(),
```

## Where fields are stored

A document is always stored whole, as JSON, and reading it is one column and one `JSON.parse`. A
field also gets a column of its own only when SQL needs one:

| Field                                           | Stored                                             |
| ----------------------------------------------- | -------------------------------------------------- |
| Every field                                     | In the document JSON                               |
| The primary key, and scalars used by an index   | Also a real column                                 |
| A scalar marked `.column()`                     | Also a real column                                 |
| A path into an object used by an index          | A derived column, kept current on each write       |
| A scalar or path used only by `virtual` indexes | A generated column: read from the JSON, not stored |
| An array with a `multi` index                   | A side table, one row per element                  |
| Anything else                                   | The JSON only; still queryable, by a scan          |

So a field that is only displayed costs nothing beyond its bytes in the document.

## Indexes

Each entry of `indexes` is one SQLite index. The primary key is appended to every index when it is
not already last, so an index also serves the tie-break of a sort.

### Fields

A list of fields, in order: the equality fields of a list first, its sort field last.

```ts
indexes: [['project_id', 'archived', 'updated_at']];
// serves: { project_id: 1, archived: false }, sorted by updated_at
```

### Paths

A field of an index can be a path into an object. The value at that path gets a column of its own,
kept current on every write.

```ts
indexes: [['project_id', 'assignee.id', 'updated_at']];
// serves: { project_id: 1, 'assignee.id': 7 }, sorted by updated_at
```

`{ path: 'assignee.id' }` is the same as `['assignee.id']`, and
`{ fields: ['project_id', 'updated_at'] }` the same as `['project_id', 'updated_at']`.

### Stored or virtual columns

By default the fields of an index are copied into columns of their own: each write stores the value
twice, once in the document JSON and once in the column. With `virtual: true`, they are generated
columns instead, which SQLite reads from the JSON (`json_extract`) when it needs them:

```ts
indexes: [
  ['project_id', 'archived', 'updated_at'], // stored (the default)
  { fields: ['project_id', 'status', 'updated_at'], virtual: true },
  { path: 'meta.source.id', virtual: true },
  { path: 'labels.id', multi: true, orderBy: ['project_id', 'updated_at'], virtual: true }, // for orderBy
];
```

The index itself is the same either way: it holds the value and serves the same queries just as
fast. What changes is the row:

|                                                   | Stored (default)            | `virtual: true`                              |
| ------------------------------------------------- | --------------------------- | -------------------------------------------- |
| Bytes in the row                                  | The value, next to the JSON | None                                         |
| A query the index answers on its own              | Same                        | Same                                         |
| A condition checked row by row (not in the index) | Reads the column            | Parses the document, for every row           |
| An update of the document                         | Sets the changed columns    | Every virtual index recomputes from the JSON |
| Adding the index to a collection with data        | Writes every row            | Writes only the index                        |

A field takes no virtual column as soon as one index uses it without `virtual`, or it is marked
`.column()`: some query wanted it fast. Switching an index between stored and virtual changes the
table, so with the [`migration` plugin](./plugins#migration) the collection is rewritten. What it
costs, measured, is on [Indexes and storage](./indexes#stored-or-virtual-columns).

### Array indexes

`multi: true` indexes the elements of an array: a side table with one row per element. For an array
of objects, the path names the member.

```ts
indexes: [
  { path: 'label_ids', multi: true }, // serves { label_ids: 3 }
  { path: 'labels.id', multi: true }, // serves { 'labels.id': 3 }
];
```

`orderBy` also stores those fields in the side table, so "has label 3, newest first, 50 rows"
reads 50 index entries however common the label is:

```ts
indexes: [{ path: 'label_ids', multi: true, orderBy: ['project_id', 'archived', 'updated_at'] }];
// serves: { project_id: 1, archived: false, label_ids: 3 }, sorted by updated_at, limit 50
```

It costs one index entry per element, rewritten whenever an `orderBy` field changes; leave it out
for arrays that are not shown as a sorted, limited list. `orderBy` fields must always hold a value.

See [Indexes and storage](./indexes) for how queries use them.

## Computed fields

A computed field is derived from the document on every write, for indexing on something the
document does not hold as a plain field:

```ts
export const tasks = defineCollection({
  fields: {
    // ...
    tags: t.array(t.object({ id: t.int(), name: t.string() })),
    tag_ids: t.computed(t.array(t.int()), (doc: { tags: { id: number }[] }) => doc.tags.map((tag) => tag.id)),
  },
  primaryKey: 'id',
  indexes: [{ path: 'tag_ids', multi: true }],
});

const col = db.collection('tasks');
await col.upsert({ ...task, tags: [{ id: 3, name: 'bug' }] }); // no tag_ids passed
await col.find({ selector: { tag_ids: 3 } });
```

- The function must be pure and synchronous.
- Its result lives in a column, not in the document, so it does not come back from a read unless
  `inResult` asks for it.
- Changing the function changes what is stored: bump the collection's `version`.

### deps

By default the function gets the whole document, so SQLive cannot tell what it depends on: every
`patch` and `update` of the collection reads the document first and writes it back from JavaScript.
Declare `deps`, the top-level fields the function reads, and it gets only those:

```ts
tag_ids: t.computed(t.array(t.int()), (doc: { tags: { id: number }[] }) => doc.tags.map((tag) => tag.id), {
  deps: ['tags'],
}),
```

| The write                                                                              | What happens                                    |
| -------------------------------------------------------------------------------------- | ----------------------------------------------- |
| Leaves every dep alone                                                                 | SQL alone, the column is not touched            |
| Gives every dep a whole new value (a `patch`, or an `update` with `$set` of the field) | SQL alone, the value is computed from the write |
| Gives some deps and not others, or changes one with `$inc`, `$unset` or a nested path  | Reads the document first, as without `deps`     |

A dep must be a field of the schema, and cannot be computed itself.

### inResult

`inResult: true` makes the value read back as a field of the document: from `get`, `find`, live
queries, search, and the documents writes resolve to. It is still stored once, in its column, and
reads select that column with the document: the value that comes back is the one queries filter and
sort on, and the function does not run again. A value a write passes for it is ignored, and an
`update` of it is refused. In the document type it is read-only and optional. A computed array
cannot have it: its column holds only the distinct elements its index needs.

```ts
// ISO strings do not compare as text ('...00Z' > '...00.250Z'):
// a number to sort and compare on, that the app never has to fill in.
last_seen_ms: t.computed(t.int(), ({ last_seen }: { last_seen?: string }) => (last_seen ? Date.parse(last_seen) : 0), {
  deps: ['last_seen'],
  inResult: true,
}),
```

## Derived fields

`t.derived` is for a value the application reads but no query filters or sorts on. It is derived
from the document each time the document is read, and stored nowhere: no column, nothing in the
JSON.

```ts
// Shown as "5 minutes ago", never queried: no column to keep.
last_seen_ms: t.derived(t.int(), ({ last_seen }: { last_seen?: string }) => (last_seen ? Date.parse(last_seen) : 0)),
```

- It comes back from every read, like `inResult`: `get`, `find`, live queries, search, and the
  documents writes resolve to. A live query derives it again only for the documents that changed.
- Writes cost nothing for it: a value a write gives is ignored, a patch stays in SQL alone, and
  an `update` of it is refused.
- Adding or removing one changes nothing stored, so no table is rebuilt.
- A selector, a sort, an index, search or a computed field's `deps` cannot use it, since SQL has
  nothing to read; each is refused with an error. When one must, make it `t.computed` with
  `inResult`.

The function runs on every read, so keep it pure, synchronous and cheap.

|                              | Stored  | Queried | Read back       |
| ---------------------------- | ------- | ------- | --------------- |
| `t.computed`                 | Column  | Yes     | No              |
| `t.computed` with `inResult` | Column  | Yes     | From the column |
| `t.derived`                  | Nowhere | No      | Derived again   |

## Relations

A field holding the key of a document of another collection, or an array of keys, is a link.
`relations` names it, and reads attach the documents it points to when asked with `populate`:

```ts
const tasks = defineCollection({
  fields: { id: t.int(), project_id: t.int(), assignee_id: t.int().nullable(), label_ids: t.array(t.int()) },
  primaryKey: 'id',
  indexes: [['project_id'], ['assignee_id'], { path: 'label_ids', multi: true }],
  relations: {
    project: { from: 'projects', by: 'project_id', onDelete: 'cascade' },
    assignee: { from: 'users', by: 'assignee_id', onDelete: 'setNull' },
    labels: { from: 'labels', by: 'label_ids', many: true, match: { archived: false }, onDelete: 'setNull' },
  },
});

const docs = await db.collection('tasks').find({ limit: 20 }, { populate: ['assignee', 'labels'] });
```

| Option     | Means                                                                      |
| ---------- | -------------------------------------------------------------------------- |
| `from`     | The collection the documents are looked up in, by primary key              |
| `by`       | The field holding the key, or with `many` the array of keys                |
| `many`     | `by` is an array: the relation reads as an array, in the order of the keys |
| `match`    | Only documents that match are attached                                     |
| `view`     | What is attached in place of each document: see [view](#view)              |
| `onDelete` | What removing a document of `from` does to the documents that point to it  |

A read can narrow a relation further, with `{ path, match }` in place of its name. The schema's
`match` still applies, and as in Mongoose it filters what is attached, not the documents read: a
`many` relation leaves out what does not match, and a single one reads as `null`.

```ts
const docs = await db
  .collection('tasks')
  .find({ limit: 20 }, { populate: ['assignee', { path: 'labels', match: { color: 'red' } }] });
```

### Nested populate

`populate` inside an entry attaches relations of the attached documents in turn, to any depth.
Say a comment points to a task, with a `task` relation into the `tasks` above:

```ts
const comments = await db
  .collection('comments')
  .find({ limit: 20 }, { populate: [{ path: 'task', populate: ['assignee'] }] });
comments[0].task?.assignee?.name;
```

Each level costs one more read per relation that is not held in memory. A relation with a
[view](#view) takes no nested `populate`.

::: warning Live queries do not follow nested documents
A live query follows its rows and the documents attached to them directly, here the comment and
its task. It does **not** update when a nested document, the assignee, changes.

- The assignee is read when its task is, and again when that task is written or the live query
  starts again (the last listener leaves and one comes back).
- An assignee stored after its task was read stays `null` until then.

When a nested value must be current, read it with a live query of its own.
:::

### Links as keys

Keep the link as keys on the document, and the linked records in their own collection: an array of
keys with a multi index is the link table, kept by SQLite in the same write, with the list's sort
order in it. A separate collection of links would cost a second query on every filtered read.

### Live queries

`find`, `findOne`, `get`, `findByIds`, `live`, `window` and `search` take `populate`. A live query
keeps the attached documents current:

- A commit to a document the result refers to delivers new objects for the rows that show it, and
  only those. The query itself does not run again.
- A commit that changes both the rows and the documents they refer to is delivered once, and
  `throttleMs` holds both kinds of change to the same window.
- The live query keeps the documents its result refers to, and reads only keys it does not hold yet.

Relations are never stored: writing a populated document stores it without them. Queries filter and
sort on the stored keys (`label_ids`), not on fields of the related documents. Rows changed with raw
SQL through `db.driver` are not seen until [`refresh`](./live-queries#refresh).

### Collections held in memory

`cache: 'memory'` holds every document of a collection in memory, loaded when the database opens and
kept current by every commit, those of other tabs included. For small collections.

```ts
const labels = defineCollection({
  fields: { id: t.int(), name: t.string(), archived: t.boolean() },
  primaryKey: 'id',
  cache: 'memory',
});
```

Relations into it cost no read, and it can be read synchronously with `cached(key)` and
`cachedAll()`. The objects are shared with every read: treat them as read-only. Rows changed with
raw SQL reach the memory copy only with [`refresh`](./live-queries#refresh).

```ts
db.collection('labels').cached(3); // the document, or null
db.collection('labels').cachedAll(); // every document, in no particular order
```

Without it, a read looks the keys up with one `SELECT ... WHERE pk IN (...)` per relation.

### view

A relation attaches the documents of `from` as they are stored. When the readers expect another
shape, `view` makes it: say members are keyed by `user_id`, and a task's `assignee` must read as
`{ id, name }` with the user's id.

```ts
type Member = DocOf<typeof members>;

const tasks = defineCollection({
  // ...
  relations: {
    assignee: {
      from: 'members',
      by: 'assignee_id',
      view: (member: Member) => ({ id: member.user_id, name: member.name }),
    },
  },
});

const [task] = await db.collection('tasks').find({ limit: 1 }, { populate: ['assignee'] });
task.assignee; // { id: number; name: string } | null
```

- `match`, the schema's and the read's, tests the document, not its view: a view can leave out
  the fields `match` looks at.
- A view is made once per document object. Rows that point to the same document share one view,
  and so do relations that use the same function. A live query keeps it until a commit replaces
  the document, so rows the commit did not reach keep their identity, which is what memoised
  rows need.
- So the function must be pure, and must not change the document it is given.
- Nothing of a view is stored or indexed. Queries filter and sort on `by`, as without one.
- The type of the relation is what the view returns: `V | null`, or `V[]` with `many`.

### Documents from elsewhere

`populate` is an option of reads, `search` included. Documents that did not come from one, such
as documents shown before they are stored, get their relations with `collection.populate`. It
returns copies, and leaves the documents given as they are:

```ts
const found = await searchTasksElsewhere('report');
const shown = await db.collection('tasks').populate(found, { populate: ['assignee', 'labels'] });
```

### onDelete

| Value                      | Removing a document of `from`…                                             |
| -------------------------- | -------------------------------------------------------------------------- |
| `'nothing'` (default)      | leaves the documents that point to it alone: the relation reads as missing |
| `'cascade'`                | removes them too, and in turn whatever cascades from them                  |
| `'setNull'`                | sets `by` to `null`, or with `many` takes the key out of the array         |
| `{ action: 'set', value }` | sets `by` to `value`                                                       |

`set` is for a key that says "none" with a value of its own rather than `null`: `0` for a task
with no owner, say. A filter on that value (`{ owner_id: 0 }`, `{ owner_id: { $in: [me, 0] } }`)
can then walk an index; one on `null` cannot.

```ts
owner: { from: 'users', by: 'owner_id', onDelete: { action: 'set', value: 0 } },
```

It happens in the removal's transaction, from `remove`, `removeByIds` and `removeWhere` alike,
inside `db.batch` too, and live queries of every collection it reaches hear of it.

Each relation is one statement, however many documents point to the removed ones. That statement
still writes each of them: removing a label that a million tasks carry rewrites a million tasks
(around 10 to 20 seconds on a laptop, with Node), and the database answers nothing else meanwhile:
no read, no live query, no other write.

#### Deferred

When a removal can reach that many documents, defer it:

```ts
labels: {
  from: 'labels',
  by: 'label_ids',
  many: true,
  onDelete: { action: 'setNull', deferred: true },
},
```

The removal then commits at once, with a note of each removed key that documents point to. The
database does the rest after the commit, `onDeleteChunkSize` documents per transaction (an option
of `createDatabase`, 1000 by default, about 100 ms in a browser), with reads, live queries and
other writes in between. Live queries see the documents change chunk by chunk. A cascade that runs
deferred still runs what cascades from each chunk in that chunk's transaction.

The notes are in the database (`_sqlive_ondelete`), so work a closed or reloaded page left is picked
up when the database opens again. Each chunk checks again that a document still points to the key
before changing it.

Until the work is done, some documents still hold the removed key: the relation reads as missing,
as with `'nothing'`, and a filter on that key still matches them. `await db.onDeleteSettled()`
waits for every deferred piece of work, those queued meanwhile included.

The database checks when it opens, and throws otherwise:

- `by` has an index to find the documents that point to a removed one: an index that starts with
  it, or with `many` a multi index on it.
- `setNull` needs `by` to be nullable (unless `many`), and not computed.
- `set` needs a value of the field's type, `by` not computed, and no `many`.
- `cascade` makes no cycle, a collection into itself included.

## Versions

`version` says when stored data must be rebuilt for a reason the layout does not show, such as a
changed computed field. Added or removed indexes and columns are detected without it.

```ts
defineCollection({ version: 2, fields, primaryKey: 'id', indexes });
```

Without plugins, a collection whose stored layout or version no longer matches is created again,
empty. The [`migration` plugin](./plugins#migration) keeps the data instead, and runs a step per
version.

## fromJsonSchema

Turns an RxDB-style JSON schema into a collection schema, so an existing schema does not have to be
rewritten by hand. `indexes`, `primaryKey` (including a composite key) and `version` are taken over.

```ts
import { fromJsonSchema } from '@sqlive/core';

export const jobs = fromJsonSchema({
  version: 0,
  primaryKey: 'id',
  type: 'object',
  properties: {
    id: { type: 'string', maxLength: 64 },
    name: { type: 'string' },
    run_at: { type: 'integer' },
    args: { type: 'object' },
  },
  required: ['id', 'name'],
  indexes: [['name', 'run_at']],
});
```

| Option    | Default   | What                                                                                   |
| --------- | --------- | -------------------------------------------------------------------------------------- |
| `columns` | `indexed` | `indexed` keeps a column only for indexed fields; `all` for every top-level scalar too |

```ts
fromJsonSchema(schema, { columns: 'all' });
```

The document type is `any` unless given: `fromJsonSchema<Job>(schema)`.
