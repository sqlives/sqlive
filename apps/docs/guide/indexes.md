# Indexes and storage

sqlive stores each collection as a SQLite table: the primary key, the document as JSON, and a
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

Past 16 values, a single walk is cheaper than the branches, and the query uses one.

## Array fields

SQLite has no index over the elements of an array. sqlive builds one: a `multi` index is a side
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
statuses that each have an index ending in the sort, sqlive picks one to walk in order and checks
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

## File size

- An integer primary key is the rowid: no separate primary key index.
- Fields only displayed live in the JSON alone.
- Deleted rows leave free pages behind; `db.compact()` gives them back to the file system.
- `db.size({ collections: true })` gives the size of each index, so the cost of one can be
  measured; see [Storage housekeeping](./writes#storage-housekeeping).
