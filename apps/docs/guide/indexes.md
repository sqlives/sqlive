# Indexes and storage

sqlive stores each collection as a SQLite table: the primary key, the document as JSON, and a
column for each field an index needs. Queries compile to SQL over those columns, so they use real
SQLite indexes.

## Picking indexes for a list

A list query is usually "these equalities, sorted by that, first N rows". The index that serves it
starts with the equality fields and ends with the sort field:

```ts
// selector: { project_id, archived }, sort: updated_at desc
indexes: [['project_id', 'archived', 'updated_at']];
```

SQLite then walks the index from the right place and stops after N rows, whatever the size of the
table. Add the fields of each list you show, in that shape.

`collection.explain(query)` shows the SQL and SQLite's plan, and warns when a query would scan the
whole table or sort every match. The [`devtools` plugin](./plugins#devtools) does that for every
query the app runs.

## Array fields

SQLite has no index over the elements of an array. sqlive builds one: a `multi` index is a side
table with one row per element, kept in the same transaction as the document.

```ts
indexes: [{ path: 'label_ids', multi: true, orderBy: ['project_id', 'archived', 'updated_at'] }];
```

With `orderBy`, "label 3, newest first, 50 rows" reads 50 entries of that table. Several values
(`{ label_ids: { $in: [3, 4, 5] } }`) run one limited branch per value and merge them, so the cost
is about the number of values times the limit, not the number of matches.

When a query has several conditions that could each drive the page, sqlive picks one and checks
the others row by row. By default it takes them in declaration order; the
[`optimizer` plugin](./plugins#optimizer) picks the most selective one from SQLite's statistics.

::: warning A limit of indexes
When each condition matches many rows but they rarely match together, the query still walks many
rows before it fills a page. Each of those rows is a few index probes rather than a JSON parse, but
the cost is no longer bounded by the limit.
:::

## What writes cost

Each index is one more B-tree to update on every write that changes its fields. A `multi` index
with `orderBy` rewrites one entry per element whenever an `orderBy` field changes, for example the
`updated_at` of a task that gets a comment. Keep `orderBy` for arrays that are shown as sorted,
limited lists.

## File size

- An integer primary key is the rowid: no separate primary key index.
- Fields only displayed live in the JSON alone.
- Deleted rows leave free pages behind; `db.compact()` gives them back.
