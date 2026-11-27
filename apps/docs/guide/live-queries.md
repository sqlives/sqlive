# Live queries

A live query is a [query](./queries) whose result stays current as writes commit.

```ts
const tasks = db.collection('tasks');

const live = tasks.live(
  { selector: { project_id: 1, archived: false }, sort: [{ updated_at: 'desc' }], limit: 50 },
  { throttleMs: 16 }
);

const stop = live.subscribe((docs) => render(docs));
```

| Member                                       | Does                                                       |
| -------------------------------------------- | ---------------------------------------------------------- |
| [`collection.live(query, options)`](#live)   | Creates a live query. Nothing runs yet                     |
| [`subscribe(listener, onError)`](#subscribe) | Starts it, and calls `listener` with every result          |
| [`getSnapshot()`](#getsnapshot)              | The current result                                         |
| [`getState()`](#getstate)                    | The current result, with its status and error              |
| [`collection.refresh(keys)`](#refresh)       | Brings live queries up to date after writes made elsewhere |

## live

Creates a live query from a query and [options](#options). It takes every query `find` does
(`selector`, `sort`, `limit`, `skip`, cursors), and does nothing until it is subscribed to.

```ts
// Unread tasks of project 1, newest first, at most 50.
const unread = tasks.live({
  selector: { project_id: 1, unread: true },
  sort: [{ updated_at: 'desc' }],
  limit: 50,
});

// Every comment of one task, oldest first: no limit.
const thread = db.collection('comments').live({ selector: { task_id: 1 }, sort: [{ created_at: 'asc' }] });
```

## subscribe

Starts the query on the first subscriber and calls `listener` with the first result, then with each
new result. Returns the function that unsubscribes; when the last subscriber leaves, the query
stops and forgets its result.

```ts
const stop = unread.subscribe(
  (docs) => render(docs),
  (err) => console.error('unread tasks failed', err)
);

// later
stop();
```

- A later subscriber gets the current result right away, without a new query.
- `listener` is called only when the result changed. A write to another project does not call it.
- The result array is new on each call; treat it, and the documents in it, as read-only.

## getSnapshot

The current result: the same array until the result changes, and an empty array before the first
answer. This is what `useSyncExternalStore` needs, and `subscribe` and `getSnapshot` are bound, so
they can be passed on their own:

```ts
const docs = useSyncExternalStore(unread.subscribe, unread.getSnapshot);
```

See [UI frameworks](./frameworks) for hooks in React, Vue and Svelte.

## getState

The current result with its status, for a screen that shows a spinner or an error.

```ts
const { docs, status, error } = unread.getState();
if (status === 'loading') showSpinner();
else if (status === 'error') showError(error);
else render(docs);
```

| Field    | What                                                       |
| -------- | ---------------------------------------------------------- |
| `docs`   | The result; an empty array while `loading`                 |
| `status` | `loading` until the first answer, then `ready`, or `error` |
| `error`  | What went wrong, with `status: 'error'`                    |

## Options

### throttleMs

Delivers at most one result per this many milliseconds. Under a burst of writes, the listener gets
the latest result once per interval instead of once per commit.

```ts
tasks.live(query, { throttleMs: 100 }); // a list that need not move more than 10 times a second
```

### buffer

How many rows past `limit` the live query keeps, unseen, to refill the page without a query (see
[the fast path](#the-fast-path)). The default is a quarter of the limit, at least 8. Raise it for a
list whose rows leave often, such as an inbox where reading a task removes it from the unread list.

```ts
tasks.live({ selector: { unread: true }, sort: [{ updated_at: 'desc' }], limit: 50 }, { buffer: 50 });
```

### verify

After every result worked out in memory, runs the query anyway and compares. A difference is
logged, counted in `db.stats.verifyMismatches`, and the database's answer wins. For tests and
benchmarks: it costs a query per change.

```ts
const checked = tasks.live(query, { verify: true });
```

## refresh

A live query sees every write made through its own database, and, with a driver that shares the
file, the writes of the other connections: [other tabs](../drivers/web#several-tabs) in the browser.
Anything else, such as raw SQL through `db.driver`, it does not see until told:

```ts
await db.driver.execute([{ sql: 'UPDATE tasks SET ...' }]);

await tasks.refresh([1, 2, 3]); // these primary keys changed: re-read them
await tasks.refresh(); // don't know which: re-run every live query of the collection
```

With keys, the rows are read again and applied like a local write; a key that is gone counts as
removed.

## The fast path

A commit hands each live query the documents it changed. For each one, the live query asks:

- Does it match the selector now? Did it match before?
- Where does it go in the sort order?

It then inserts, moves, replaces or removes it in the result, in memory. No SQL runs.

The query has to run again only when the result lost a row (a document left the page, or was
removed) and the next one is not known. To make that rare, the live query keeps a [`buffer`](#buffer)
of rows past its limit: the next row comes from there.

Rows a commit did not touch keep their object identity, so `React.memo` rows, `===` checks and
similar skip them. `db.stats` counts how often each path was taken (`fastPath`, `requery`).
