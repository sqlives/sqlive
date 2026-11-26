# Live queries

```ts
const live = db
  .collection('tasks')
  .live(
    { selector: { project_id: 1, archived: false }, sort: [{ updated_at: 'desc' }], limit: 50 },
    { throttleMs: 16 }
  );

const stop = live.subscribe(
  (docs) => render(docs),
  (err) => console.error(err)
);

live.getSnapshot(); // the current result, for useSyncExternalStore and the like
live.getState(); // the result plus status
```

The query runs once when the first listener subscribes. After that, every commit that changes the
collection is checked against the result.

## The fast path

A commit hands each live query the documents it changed. For each one, the live query asks:

- Does it match the selector now? Did it match before?
- Where does it go in the sort order?

and inserts, moves, replaces or removes it in the result, in memory. No SQL runs.

The query has to run again only when the result lost a row (a document left the page, or was
removed) and it does not know which row comes next. To make that rare, a live query keeps a few
rows past its `limit`, unseen: the next row comes from there. By default that is a quarter of the
limit, at least 8 (`buffer` option).

Rows a commit did not touch keep their object identity, so `React.memo` rows, `===` checks and
similar skip them.

## Options

| Option       | What                                                                                                            |
| ------------ | --------------------------------------------------------------------------------------------------------------- |
| `throttleMs` | Deliver at most one result per this many milliseconds                                                           |
| `buffer`     | Rows kept beyond `limit` to refill the page without a query                                                     |
| `verify`     | Also run the query after every in-memory answer and compare. For tests and benchmarks: costs a query per change |

## Changes made elsewhere

A live query sees the writes made through its own database. Writes from other places reach it
when:

- they come from **another tab** with the browser driver: handled for you, see
  [several tabs](../drivers/web#several-tabs);
- they come from another connection to the same file whose driver sets `shared`, see
  [Writing a driver](./writing-a-driver);
- you wrote with **raw SQL**: call `collection.refresh(keys)` with the primary keys you changed, or
  `refresh()` with none to re-run every live query of the collection.
