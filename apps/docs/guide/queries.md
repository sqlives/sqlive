# Queries

A query is plain JSON: a Mango-style `selector`, a `sort`, and paging. The same query compiles to
SQL and to the JavaScript matcher a live query runs, which is why it is JSON and not a builder or
a SQL string.

```ts
const page = await db.collection('tasks').find({
  selector: {
    project_id: 1,
    archived: false,
    status: { $in: ['open', 'in_progress'] },
    'assignee.id': 7,
  },
  sort: [{ updated_at: 'desc' }],
  limit: 50,
});
```

## Reading

| Method                | Returns                                       |
| --------------------- | --------------------------------------------- |
| `get(key)`            | one document or `null`                        |
| `find(query)`         | the matching documents                        |
| `findOne(query)`      | the first match or `null`                     |
| `findByIds(keys)`     | documents for those keys, in that order       |
| `count({ selector })` | the number of matches                         |
| `explain(query)`      | the SQL, SQLite's plan, and warnings about it |

## Selectors

| Operator                         | Meaning                                   |
| -------------------------------- | ----------------------------------------- |
| `{ status: 'open' }`             | equals                                    |
| `$eq`, `$ne`                     | equals, not equals                        |
| `$gt`, `$gte`, `$lt`, `$lte`     | ranges                                    |
| `$in`, `$nin`                    | one of, none of                           |
| `$exists`                        | the key is there (`true`) or missing      |
| `$not`                           | negates a condition                       |
| `$and`, `$or`, `$nor`            | combine whole selectors                   |
| `{ label_ids: 3 }`               | on an array field: has that element       |
| `{ label_ids: { $in: [3, 4] } }` | on an array field: has any of them        |
| `{ label_ids: { $size: 0 } }`    | on an array field: has that many elements |

Dotted paths reach into objects: `{ 'assignee.id': 7 }`. Known fields are type-checked; paths are
accepted as they are.

A query the compiler cannot express throws a `SqliveQueryError` instead of guessing a meaning.

## Sorting

```ts
sort: [{ updated_at: 'desc' }, { priority: 'asc' }];
```

The primary key is always the last tie-break, so the order is total and stable between runs.

## Paging without OFFSET

`skip` works, but costs as many rows as it skips. For a list, page with a cursor instead: pass the
sort values of the last row of the page before.

```ts
const col = db.collection('tasks');
const query = { selector: { project_id: 1 }, sort: [{ updated_at: 'desc' as const }], limit: 50 };

const first = await col.find(query);
const next = await col.find({ ...query, startAfter: col.cursorOf(first.at(-1)!, query.sort) });
```

`startAfter` starts right after that row; `startAt` includes it. Rows whose compared sort value is
`null` never match a cursor, as in SQL. [Windows](./windows) do this for you.
