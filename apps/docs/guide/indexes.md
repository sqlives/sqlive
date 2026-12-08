# Indexes and storage

SQLive stores each collection as a SQLite table: the primary key, the document as JSON, and a
column for each field an index needs. Queries compile to SQL over those columns, so they use real
SQLite indexes. How to declare them is on the [Schema](./schema#indexes) page; this page is about
which ones a list needs, and what they cost.

## A sorted list

A list query is usually "these equalities, sorted by that, first N rows". The index that serves it
starts with the equality fields and ends with the sort field:

```ts
// The query
tasks.live({ selector: { project_id: 1, archived: false }, sort: [{ updated_at: 'desc' }], limit: 50 });

// The index
indexes: [['project_id', 'archived', 'updated_at']];
```

SQLite walks the index from the right place and stops after 50 rows, whatever the size of the
table. Add one such index per list the app shows. The order matters: equalities first, then the
sort. `['updated_at', 'project_id']` would serve neither the filter nor a cheap sort.

## A range

A range on the sort field uses the same index:

```ts
// Tasks of project 1 updated in the last day: the same index serves it.
tasks.find({
  selector: { project_id: 1, archived: false, updated_at: { $gte: Date.now() - 86_400_000 } },
  sort: [{ updated_at: 'desc' }],
});
```

A range on any other field stops the index there: the fields after it can no longer narrow the
walk.

## A field inside an object

A path in an index gets a column of its own, kept current on every write:

```ts
// The query: one person's tasks
tasks.find({ selector: { project_id: 1, archived: false, 'assignee.id': 7 }, sort: [{ updated_at: 'desc' }] });

// The index
indexes: [['project_id', 'archived', 'assignee.id', 'updated_at']];
```

## Several values

`$in` on a field of an index runs one limited branch per value and merges them: "status open or in
review, newest first, 50 rows" reads about 2 × 50 index entries, not every match.

```ts
tasks.find({
  selector: { project_id: 1, status: { $in: ['open', 'review'] } },
  sort: [{ updated_at: 'desc' }],
  limit: 50,
});
// index: ['project_id', 'status', 'updated_at']
```

The `$in` field may also stand in front of the equalities, as in `['status', 'project_id', 'updated_at']`:
each branch fixes it like the others. Such an index can serve a second purpose, a lookup by `status`
alone, which a relation's `onDelete` needs on its `by` field.

Past 16 values, a single walk is cheaper than the branches, and the query uses one.

## Array fields

SQLite has no index over the elements of an array. SQLive builds one: a `multi` index is a side
table with one row per element, kept in the same transaction as the document.

```ts
// The query: label 3, newest first
tasks.find({ selector: { project_id: 1, archived: false, label_ids: 3 }, sort: [{ updated_at: 'desc' }], limit: 50 });

// The index
indexes: [{ path: 'label_ids', multi: true, orderBy: ['project_id', 'archived', 'updated_at'] }];
```

With `orderBy`, the query reads 50 entries of the side table. Several labels
(`{ label_ids: { $in: [3, 4, 5] } }`) run one limited branch per label and merge them, so the cost
is about the number of labels times the limit, not the number of matches.

Without `orderBy`, the side table finds the tasks with that label, and they are sorted afterwards:
fine when a label has few tasks.

## Several conditions

When a query has several conditions that could each drive the page, such as a label and a set of
statuses that each have an index ending in the sort, SQLive picks one to walk in order and checks
the others row by row. By default it takes the one listed first in the selector; the
[`optimizer` plugin](./plugins#optimizer) picks the most selective one from SQLite's statistics.

```ts
indexes: [
  ['project_id', 'archived', 'status', 'updated_at'],
  { path: 'label_ids', multi: true, orderBy: ['project_id', 'archived', 'updated_at'] },
];

// Which one drives?
const { driver, candidates } = await tasks.explain({
  selector: { project_id: 1, archived: false, label_ids: 3, status: { $in: ['open', 'review'] } },
  sort: [{ updated_at: 'desc' }],
  limit: 50,
});
// candidates: label_ids and status; driver: label_ids, the first listed
```

::: warning A limit of indexes
When each condition matches many rows but they rarely match together, the query still walks many
rows before it fills a page. Each of those rows is a few index probes rather than a JSON parse, but
the cost is no longer bounded by the limit.
:::

## Checking a query

`collection.explain(query)` shows the SQL and SQLite's plan, and warns when a query would scan the
whole table or sort every match:

```ts
const { plan, warnings } = await tasks.explain({ selector: { title: 'Hi' } });
// warnings: ['SCAN tasks: reads every row of tasks; an index on the filtered fields avoids it']
```

The [`devtools` plugin](./plugins#devtools) does that for every query the app runs.

## What writes cost

Each index is one more B-tree to update on every write that changes its fields. A `multi` index
with `orderBy` rewrites one entry per element whenever an `orderBy` field changes, for example the
`updated_at` of a task that gets a comment. Keep `orderBy` for arrays that are shown as sorted,
limited lists, and don't index a field no list filters or sorts on.

## Stored or virtual columns

A field an index uses is stored twice by default: in the document JSON and in a column of its
own. [`virtual: true`](./schema#stored-or-virtual-columns) on the index makes it a generated column
that SQLite reads from the JSON instead, so the row stays as small as the document. Measured with
`node:sqlite`:

| Case                                                               | Stored  | Virtual       |
| ------------------------------------------------------------------ | ------- | ------------- |
| 200,000 documents of about 500 bytes, 3 indexed fields: file       | 122 MB  | 116 MB (−5%)  |
| Same: a write, a query on the index                                | Same    | Same          |
| The bench, 100,000 tasks, every index virtual: file                | 88.0 MB | 86.1 MB (−2%) |
| Same: a `patch` (with array indexes sorted by `updated_at`)        | 127 ms  | 494 ms (×3.9) |
| Same: first page of `project + status + labels + assignee`         | 0.53 ms | 1.09 ms (×2)  |
| Same: first page of a filter whose conditions rarely meet together | 11.3 ms | 19.8 ms       |
| 50,000 documents of about 6 KB: updating the sort field            | 37 µs   | 50 µs (+35%)  |

The saving is the size of the indexed values, a few bytes a field, so it is small next to the
document. The cost lands where SQLite reads the field outside the index: a condition the index does
not cover, checked row by row, parses the whole document for every row it checks, and so do the
triggers of an array index whose `orderBy` uses the field. It grows with the size of the document.

Keep the default for lists that filter on several fields at once and for collections that change
often. `virtual` suits an index a query answers on its own, on a collection that is written rarely
and where file size matters, such as a large archive or cache.

## File size

- An integer primary key is the rowid: no separate primary key index.
- Fields only displayed live in the JSON alone.
- The fields of an index are stored a second time in their columns, unless the index is
  [`virtual`](#stored-or-virtual-columns).
- Deleted rows leave free pages behind; `db.compact()` gives them back to the file system.
- `db.size({ collections: true })` gives the size of each index, so the cost of one can be
  measured; see [Storage housekeeping](./writes#storage-housekeeping).
