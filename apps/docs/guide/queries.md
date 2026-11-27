# Queries

The examples on this page use the `tasks` collection from [Schema](./schema):

```ts
const tasks = db.collection('tasks');
```

| Method                             | Does                                         | Resolves to                    |
| ---------------------------------- | -------------------------------------------- | ------------------------------ |
| [`get(key)`](#get)                 | Reads one document by primary key            | the document, or `null`        |
| [`find(query)`](#find)             | Reads every match, sorted and paged          | the documents                  |
| [`findOne(query)`](#findone)       | `find` with `limit: 1`                       | the first match, or `null`     |
| [`findByIds(keys)`](#findbyids)    | Reads several documents by primary key       | the documents found            |
| [`count(query)`](#count)           | Counts the matches                           | a number                       |
| [`explain(query)`](#explain)       | Shows how SQLite will answer a `find`        | the SQL, its plan and warnings |
| [`cursorOf(doc, sort)`](#cursorof) | The cursor that continues a list after `doc` | an array (not a promise)       |
| [`db.sql`](#db-sql)                | Runs read-only SQL                           | the rows                       |

A query is plain JSON: a Mango-style [`selector`](#selectors), a [`sort`](#sort), and paging
(`limit`, `skip`, [`startAfter` / `startAt`](#paging-with-a-cursor)). The same query compiles to SQL
and to the JavaScript matcher a [live query](./live-queries) runs, which is why it is JSON and not a
builder or a SQL string.

## get

Reads one document by primary key.

```ts
const task = await tasks.get(1); // the task, or null
```

## find

Reads every document that matches, in the order of `sort`, paged by `limit` and `skip` or a cursor.
Without a query, it reads the whole collection.

```ts
// The 50 most recently updated open tasks of project 1 assigned to user 7.
const page = await tasks.find({
  selector: {
    project_id: 1,
    archived: false,
    status: { $in: ['open', 'in_progress'] },
    'assignee.id': 7,
  },
  sort: [{ updated_at: 'desc' }],
  limit: 50,
});

const everything = await tasks.find();
```

## findOne

`find` with `limit: 1`: the first match in the order of `sort`, or `null`.

```ts
const latest = await tasks.findOne({ selector: { project_id: 1 }, sort: [{ updated_at: 'desc' }] });
```

## findByIds

Reads the documents with these primary keys, a few hundred per statement. Keys that are not stored
are skipped. The result follows the storage order of the keys, not the order of `keys`: map them by
key when the order matters.

```ts
const found = await tasks.findByIds([3, 1, 2]);
const byId = new Map(found.map((task) => [task.id, task]));
const ordered = [3, 1, 2].map((id) => byId.get(id)).filter(Boolean);
```

## count

Counts every match of a selector. `limit`, `skip` and cursors are ignored.

```ts
const open = await tasks.count({ selector: { project_id: 1, status: 'open' } });
const all = await tasks.count();
```

A count reads every match, so on a large collection it costs as much as the matches it counts,
even with an index.

## explain

How SQLite will answer `find(query)`, without running it:

```ts
const { sql, params, plan, warnings } = await tasks.explain({
  selector: { project_id: 1, archived: false },
  sort: [{ updated_at: 'desc' }],
  limit: 50,
});
// plan:     ['SEARCH tasks USING INDEX idx_tasks_project_id_archived_updated_at_id (project_id=? AND archived=?)']
// warnings: [] — or, with no index to serve it:
//           ['SCAN tasks: reads every row of tasks; an index on the filtered fields avoids it']
```

| Field        | What                                                                      |
| ------------ | ------------------------------------------------------------------------- |
| `sql`        | The statement `find` would run                                            |
| `params`     | Its bound values                                                          |
| `plan`       | `EXPLAIN QUERY PLAN`, one line per step                                   |
| `driver`     | For a query with several conditions on indexes: the one that drives it    |
| `candidates` | Every condition that could have                                           |
| `warnings`   | Steps whose cost grows with the table: a full scan, a sort of every match |

The [`devtools` plugin](./plugins#devtools) runs this for every query the app makes.

## cursorOf

The cursor of a document under a sort: what [`startAfter`](#paging-with-a-cursor) takes to continue
the list right after it. It is computed from the document, without a read.

```ts
const sort = [{ updated_at: 'desc' as const }];
const cursor = tasks.cursorOf(lastTaskOnScreen, sort); // [updated_at, id]
```

## db.sql

A read-only statement in SQL, for what a selector cannot say (a join, an aggregate). Interpolated
values become bound parameters, never part of the SQL text.

```ts
const rows = await db.sql`SELECT status, COUNT(*) AS n FROM tasks WHERE project_id = ${projectId} GROUP BY status`;
// [{ status: 'open', n: 12 }, { status: 'done', n: 30 }]
```

Fields that have a column can be named directly; anything else lives in the `_data` JSON column
(`json_extract(_data, '$.title')`). A statement run this way is not live. After writing with raw
SQL through `db.driver`, call [`refresh`](./live-queries#refresh) so live queries see it.

## Selectors

A selector is an object whose keys are fields or dotted paths. Several keys must all match.

| Operator  | Matches                                        | Example                                               |
| --------- | ---------------------------------------------- | ----------------------------------------------------- |
| a value   | equal                                          | `{ status: 'open' }`                                  |
| `$eq`     | equal, including `null`                        | `{ assignee: { $eq: null } }`                         |
| `$ne`     | not equal                                      | `{ status: { $ne: 'done' } }`                         |
| `$gt`     | greater than                                   | `{ updated_at: { $gt: since } }`                      |
| `$gte`    | greater than or equal                          | `{ priority: { $gte: 2 } }`                           |
| `$lt`     | less than                                      | `{ updated_at: { $lt: before } }`                     |
| `$lte`    | less than or equal                             | `{ priority: { $lte: 1 } }`                           |
| `$in`     | one of                                         | `{ status: { $in: ['open', 'review'] } }`             |
| `$nin`    | none of                                        | `{ status: { $nin: ['done'] } }`                      |
| `$exists` | the key is there (`true`) or missing (`false`) | `{ meta: { $exists: false } }`                        |
| `$not`    | the condition does not hold                    | `{ priority: { $not: { $in: [0, 2] } } }`             |
| `$and`    | every selector holds                           | `{ $and: [{ project_id: 1 }, { archived: false }] }`  |
| `$or`     | at least one holds                             | `{ $or: [{ status: 'open' }, { 'assignee.id': 7 }] }` |
| `$nor`    | none holds                                     | `{ $nor: [{ archived: true }, { status: 'done' }] }`  |

Operators combine on one field: `{ updated_at: { $gte: from, $lt: to } }` is a range.

### Paths into objects

A dotted path reads inside an object. A missing object, or `null`, matches as a missing value.

```ts
await tasks.find({ selector: { 'assignee.id': 7 } });
await tasks.find({ selector: { 'assignee.id': { $eq: null } } }); // unassigned
```

### Arrays

On an array field, a value or an operator matches when **any element** matches. `$size` matches
the length.

```ts
await tasks.find({ selector: { label_ids: 3 } }); // has label 3
await tasks.find({ selector: { label_ids: { $in: [3, 4] } } }); // has label 3 or 4
await tasks.find({ selector: { label_ids: { $nin: [3] } } }); // does not have label 3
await tasks.find({ selector: { label_ids: { $size: 0 } } }); // has no label
```

For an array of objects, the path names the member: `{ 'labels.id': 3 }`.

### Types and errors

Known fields are type-checked: `{ status: 'closed' }` does not compile when `status` is
`'open' | 'in_progress' | 'done'`. Dotted paths are accepted as they are. A query the compiler cannot
express throws a `SqliveQueryError` instead of guessing a meaning.

## Sort

A list of `{ field: 'asc' | 'desc' }`, most significant first.

```ts
sort: [{ priority: 'desc' }, { updated_at: 'desc' }];
```

The primary key is always the last tie-break, so the order is total and stable from one run to the
next. Without `sort`, documents come in primary key order. `null` sorts before every value in
`asc`, as in SQLite.

## Paging with a cursor

`skip` works, but costs as many rows as it skips: page 500 reads 500 pages. A cursor costs the same
on every page. Pass the [cursor](#cursorof) of the last row of the page before:

```ts
const query = { selector: { project_id: 1 }, sort: [{ updated_at: 'desc' as const }], limit: 50 };

const first = await tasks.find(query);
const second = await tasks.find({ ...query, startAfter: tasks.cursorOf(first.at(-1)!, query.sort) });
```

- `startAfter` starts right after that row; `startAt` includes it.
- A cursor holds one value per sort term, then the primary key. Fewer values compare a prefix:
  `startAfter: [since]` starts after every row whose `updated_at` is `since`.
- Rows whose compared sort value is `null` never match a cursor, as in SQL.

[Windows](./windows) page with cursors for you.
