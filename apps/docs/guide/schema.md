# Schema

A collection is declared with `defineCollection`. The document type comes from `fields`, so
selectors, sorts and patches are type-checked.

```ts
import { defineCollection, t } from 'sqlive';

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
```

## Field types

| Builder                  | Type                           |
| ------------------------ | ------------------------------ |
| `t.string()`             | `string`                       |
| `t.string<'a' \| 'b'>()` | a string union                 |
| `t.int()`, `t.float()`   | `number`                       |
| `t.boolean()`            | `boolean`                      |
| `t.array(item)`          | `item[]`                       |
| `t.object({ ... })`      | an object with typed members   |
| `t.json<T>()`            | anything JSON holds, typed `T` |
| `t.computed(type, fn)`   | derived on write, see below    |

Every builder has:

- `.nullable()`: the value may be `null`.
- `.optional()`: the key may be missing.
- `.column()`: keep a real column for this scalar even though no index needs one. Use it for a
  field that is filtered on often but not worth an index.

## Where fields are stored

A document is always stored whole, as JSON, and reading it is one column and one `JSON.parse`.
A field also gets a column of its own only when SQL needs it:

| Field                                         | Stored                                       |
| --------------------------------------------- | -------------------------------------------- |
| Every field                                   | In the document JSON                         |
| The primary key, and scalars used by an index | Also a real column                           |
| A scalar marked `.column()`                   | Also a real column                           |
| A path into an object used by an index        | A derived column, kept current on each write |
| An array with a `multi` index                 | A side table, one row per element            |
| Anything else                                 | The JSON only; still queryable, by a scan    |

So a field that is only displayed costs nothing beyond its bytes in the document. An integer
primary key is the table's rowid, which saves an index.

## Indexes

- `['project_id', 'updated_at']`: an ordinary index over those fields, in order. The primary key is
  appended when it is not already last.
- A field can be a path into an object: `'assignee.id'`. The value at that path gets a column of
  its own.
- `{ path: 'assignee.id' }` is the same as `['assignee.id']`.
- `{ path: 'label_ids', multi: true }` indexes the elements of an array. For an array of objects
  the path names the member: `'labels.id'`.
- `orderBy` on a `multi` index also stores those fields, so "has label 3, newest first, 50 rows"
  reads 50 index entries however common the label is. It costs one index entry per element,
  rewritten whenever an `orderBy` field changes; leave it out for arrays that are not shown as a
  sorted, limited list. `orderBy` fields must always hold a value.

See [Indexes and storage](./indexes) for how queries use them.

## Computed fields

A computed field is derived from the document on every write, for indexing on something the
document does not hold as a plain field:

```ts
fields: {
  // ...
  tags: t.array(t.object({ id: t.int(), name: t.string() })),
  tag_ids: t.computed(t.array(t.int()), (doc) => doc.tags.map((tag) => tag.id)),
},
indexes: [{ path: 'tag_ids', multi: true }],
```

The app writes `tags` once and queries `{ tag_ids: 3 }`. The function must be pure and
synchronous. Its result lives in a column, not in the document, so it never comes back from a
read. Changing the function changes what is stored: bump the collection's `version`.

## Versions

`version` (default 0) says when stored data must be rebuilt for a reason the layout does not show,
such as a changed computed field. Added or removed indexes and columns are detected without it.
Without plugins, a collection whose stored layout or version no longer matches is created again,
empty. The [`migration` plugin](./plugins#migration) keeps the data instead.

## Coming from RxDB

`fromJsonSchema()` turns an RxDB-style JSON schema into a collection schema, so an existing schema
does not have to be rewritten by hand.
