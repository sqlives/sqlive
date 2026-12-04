# sqlive

Live queries for SQLite: a document store on top of SQLite whose query results stay current as
writes commit. Runs on sqlite-wasm (OPFS) in the browser, on Node, and on React Native.

> Work in progress. Nothing is published yet and the API will change.

## Why

- **Live queries that mostly do not touch the database.** A committed write is applied to each
  live result in memory; SQL runs again only when a row from outside the page has to move in.
- **Rows that did not change keep their object identity**, so memoised UI rows skip rendering.
- **Group commit.** Writes issued while a transaction is in flight share the next one.
- **Real SQLite indexes**, so a sorted, limited list costs the same on a thousand rows or a million.

## Install

```bash
npm install sqlive
# in the browser, also:
npm install @sqlite.org/sqlite-wasm
```

One package, one entry per platform. An entry imports only its own platform's SQLite, which the
app installs itself, so a bundle for one platform never touches another's.

| Import              | What                                                                         |
| ------------------- | ---------------------------------------------------------------------------- |
| `sqlive`            | Database, collections, schema, live queries, windows. No dependencies        |
| `sqlive/plugins`    | `migration`, `optimizer`, `devtools`                                         |
| `sqlive/web`        | Browser driver: sqlite-wasm on OPFS, in a Worker (`@sqlite.org/sqlite-wasm`) |
| `sqlive/web/worker` | The worker side of it                                                        |
| `sqlive/node`       | Driver for `node:sqlite` (Node 22.13+): tests, scripts, Electron             |
| `sqlive/testing`    | Checks of the driver contract, for anyone writing a driver                   |

React Native has a package of its own, [`@sqlive/driver-op-sqlite`](packages/driver-op-sqlite):

```bash
npm install sqlive @sqlive/driver-op-sqlite @op-engineering/op-sqlite
```

Heavier drivers and plugins (ones with dependencies of their own) get packages of their own, named
`@sqlive/driver-<name>` and `@sqlive/plugin-<name>`; outside the `@sqlive` scope, use
`sqlive-driver-<name>` / `sqlive-plugin-<name>`.

`apps/bench` is a browser playground and a headless benchmark, `apps/rn-bench` the same playground
and a driver bench on React Native. What they share (dataset, load simulator, metrics, hooks) is in
`packages/bench`, private.

## Usage

```ts
import { createDatabase, defineCollection, t } from 'sqlive';
import { webDriver } from 'sqlive/web';

const tasks = defineCollection({
  fields: {
    id: t.int(),
    project_id: t.int(),
    updated_at: t.int(),
    title: t.string(),
    label_ids: t.array(t.int()),
  },
  primaryKey: 'id',
  indexes: [['project_id', 'updated_at']],
});

const db = await createDatabase({
  driver: webDriver({
    worker: () => new Worker(new URL('./db.worker.ts', import.meta.url), { type: 'module' }),
    fileName: 'app.sqlite3',
  }),
  collections: { tasks },
});

const live = db.collection('tasks').live({
  selector: { project_id: 1 },
  sort: [{ updated_at: 'desc' }],
  limit: 50,
});
const stop = live.subscribe((docs) => render(docs));

await db.collection('tasks').upsert({ id: 1, project_id: 1, updated_at: Date.now(), title: 'Hi', label_ids: [] });
```

`db.worker.ts` is one line: `import 'sqlive/web/worker';`.

**Several tabs.** The OPFS storage takes one connection per origin, so with `worker` given as a
function, one tab (picked with a Web Lock) holds the database in its worker and the other tabs send
their calls to that worker over a BroadcastChannel. Every commit is announced to the other tabs,
which re-read the rows it changed: a live query in one tab follows the writes of all of them. When
the tab holding the database closes, the next one opens it and the rest move over; a write in
flight at that moment is rejected, since it may or may not have committed. Pass a started `Worker`
instead to keep the database to one tab.

A document is stored whole, as JSON. Only the fields an index needs (and those marked `.column()`)
also get a column, so a field that is merely displayed costs nothing extra.

## Long lists

`collection.window(query, { pageSize, mode })` is the live state under a virtualised list. In
`range` mode (the default) only the pages on screen are live, paged by cursor, so page 500 costs
what page 1 does; new rows at the top do not shift a list scrolled away from it. `grow` is one
live query whose limit grows.

```ts
const win = db
  .collection('tasks')
  .window({ selector: { project_id: 1 }, sort: [{ updated_at: 'desc' }] }, { pageSize: 50 });
const stop = win.subscribe(({ rows, offset, rowCount, hasMore, status }) => render(rows, offset, rowCount));
win.moveTo(firstVisibleIndex, lastVisibleIndex); // when scrolling settles
```

## Queues

`queues: true` adds durable FIFO queues: an outbox of writes to send, events to apply after a
crash. A name is a queue, nothing to declare. Records leave the queue when they are acked, so one
that was being handled when the app died is read again.

```ts
const db = await createDatabase({ driver, collections: { tasks }, queues: true });
const events = db.queue('events');

await events.append([{ payload: JSON.stringify(event) }]); // resolves to the seqs
const records = await events.peek(100); // oldest first: [{ seq, payload }]

// Applying the records and acking them is one transaction.
await db.batch((tx) => {
  tx.collection('tasks').bulkUpsert(records.map((r) => JSON.parse(r.payload)));
  tx.queue('events').ack(records.map((r) => r.seq));
});
```

Every queue of a database lives in one table, with a seq SQLite never hands out twice, whichever
connection or tab appended. Payloads are strings or bytes stored as they are. Records of
different groups go in a queue per group (``db.queue(`events:${accountId}`)``), and
`db.queueNames()` / `db.queueStats()` list the queues that hold records after a restart. A queue
has no live queries, so its writes wake none. A database may hold queues alone
(`collections: {}`): a queue in its own file never waits for a long write to the data. More in
the [queues guide](apps/docs/guide/queues.md).

## Using it from a UI framework

sqlive ships no framework bindings: a live query and a window both have `subscribe` and
`getSnapshot`, which is all a binding needs. In React:

```ts
import { useMemo, useSyncExternalStore } from 'react';
import type { Collection, Query } from 'sqlive';

export function useLiveQuery<T>(collection: Collection<T>, query: Query<T>) {
  const key = JSON.stringify(query);
  const live = useMemo(() => collection.live(JSON.parse(key)), [collection, key]);
  return useSyncExternalStore(live.subscribe, live.getSnapshot);
}

export function useWindow<T>(collection: Collection<T>, query: Query<T>, pageSize: number) {
  const key = JSON.stringify(query);
  const win = useMemo(() => collection.window(JSON.parse(key), { pageSize }), [collection, key, pageSize]);
  return { ...useSyncExternalStore(win.subscribe, win.getSnapshot), moveTo: win.moveTo };
}
```

Rows a write did not touch keep their object identity, so memoised rows skip rendering.

## Plugins

Plugins are passed per database; a database without them pays nothing for them.

```ts
import { devtools, migration, optimizer } from 'sqlive/plugins';

const db = await createDatabase({
  driver,
  collections: { tasks },
  plugins: [
    migration({ collections: { tasks: { steps: { 2: (doc) => ({ ...doc, starred: false }) } } } }),
    optimizer(),
    ...(import.meta.env.DEV ? [devtools()] : []),
  ],
});
```

- `migration()`: keeps data when a schema changes. Added or removed indexes and columns are applied
  with SQL alone; anything else rewrites the collection through the `steps` of each version.
- `optimizer()`: when several conditions could drive a sorted page, picks the most selective one
  from SQLite's statistics (`ANALYZE` on open when missing, `PRAGMA optimize` on close).
- `devtools()`: explains every distinct query once and warns when SQLite would scan a whole table
  or sort every match.

`collection.explain(query)` shows the statement, its plan and those warnings for one query.

## Writing a driver

A driver implements `SqlDriver` (`execute`, `close`, `destroy`): statements run in order, one call
at a time, all on one connection. A driver whose file other connections write to as well sets
`shared` (`publish` / `subscribe`), and the database keeps their live queries in step.
`collection.refresh(keys)` does the same by hand after a write made with raw SQL. `sqlive/testing` checks that, with or without a test runner:

```ts
import { checkDriver, driverChecks } from 'sqlive/testing';

for (const check of driverChecks) it(check.name, () => check.run(() => openMyDriver()));
// or: const results = await checkDriver(() => openMyDriver());
```

## Development

```bash
pnpm install
pnpm typecheck
pnpm test
```

Needs Node 22.13 or newer (the tests run on `node:sqlite`).

## License

MIT
