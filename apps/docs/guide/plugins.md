# Plugins

Plugins are passed per database. A database without them pays nothing for them: no call and no
allocation on the read or write path.

```ts
import { devtools, migration, optimizer } from '@sqlive/core/plugins';

const db = await createDatabase({
  driver,
  collections: { tasks },
  plugins: [migration(), optimizer(), ...(import.meta.env.DEV ? [devtools()] : [])],
});
```

| Plugin                        | Does                                                            |
| ----------------------------- | --------------------------------------------------------------- |
| [`migration()`](#migration)   | Keeps the data when a schema changes                            |
| [`optimizer()`](#optimizer)   | Picks the condition that drives a page from SQLite's statistics |
| [`devtools()`](#devtools)     | Warns about queries that scan a table or sort every match       |
| [Your own](#writing-a-plugin) | Hooks on open, schema changes, queries and commits              |

## migration

Keeps the data when a schema changes. Without it, a collection whose stored layout no longer
matches its schema is dropped and created again, empty: fine for a cache whose data can be loaded
again, not for anything else.

```ts
migration({
  collections: {
    tasks: {
      steps: {
        // version 1 → 2: every task gets `starred`
        2: (doc) => ({ ...doc, starred: false }),
        // version 2 → 3: drop archived tasks, rename `owner` to `assignee`
        3: (doc) => (doc.archived ? null : { ...omit(doc, 'owner'), assignee: doc.owner }),
      },
    },
    search_cache: { onMismatch: 'rebuild' },
  },
  onProgress: ({ collection, done, total }) => setProgress(collection, done / total),
});
```

What happens on a mismatch depends on what changed:

- **Indexes or columns added or removed:** applied with SQL alone, without reading documents into
  JavaScript. A new index is filled from the stored rows.
- **[Full-text search](./search) changed** (a field, its `match`, `digits` or `normalize`, or the
  `searchSync`): only the search tables are dropped and filled again. The documents are read in
  batches to index them, but not written; with `searchSync: 'sql'` SQLite reads the text itself.
- **A new `version`:** the collection is rewritten through the `steps` of each version past the
  stored one, in batches, inside one transaction. If a step throws, nothing changes and the
  database does not open.

### Options

| Option        | Default | What                                                                                   |
| ------------- | ------- | -------------------------------------------------------------------------------------- |
| `collections` | `{}`    | Per collection: `onMismatch` and `steps`. Collections not listed migrate with no steps |
| `batchSize`   | `5000`  | Documents read per round trip while rewriting or reindexing                            |
| `onProgress`  |         | Called as a rewrite or reindex progresses: `{ collection, done, total }`               |
| `dropRemoved` | `false` | Drop the tables of collections the schema no longer declares                           |

### steps

`steps[n]` turns a document of version `n - 1` into one of version `n`. A version without a step
keeps its documents as they are. Return `null` to drop the document. Steps run in order, so a
database three versions behind runs three steps per document.

### onMismatch

| Value       | What                                                                |
| ----------- | ------------------------------------------------------------------- |
| `'migrate'` | Default: apply the change, running `steps` when the version moved   |
| `'rebuild'` | Drop the stored rows and start empty. For data that is only a cache |
| `'error'`   | Refuse to open                                                      |

### dropRemoved

A collection taken out of the schema keeps its table in the file until this is set. It is off by
default, because a collection left out by mistake would lose its data. Only tables SQLive created
are dropped.

```ts
migration({ dropRemoved: true });
```

## optimizer

When several conditions of a query could each drive a sorted page (a label with a `multi` index and
a status with an index of its own, say), the one listed first in the selector does by default.
That is the right choice only when it is also the rarer one. The optimizer picks the condition
whose values cover the fewest rows, from SQLite's statistics.

```ts
const opt = optimizer({ analysisLimit: 1000 });
const db = await createDatabase({ driver, collections, plugins: [opt] });

// After a large import, refresh the statistics now instead of at the next look:
await tasks.bulkUpsert(hugeImport);
await opt.refreshStale();
```

| Option            | Default | What                                                                           |
| ----------------- | ------- | ------------------------------------------------------------------------------ |
| `autoAnalyze`     | `true`  | Keep the statistics current in the background. `false` leaves it to the app    |
| `analysisLimit`   | `1000`  | Rows `ANALYZE` reads per index. Rough statistics are enough; 0 reads every row |
| `optimizeOnClose` | `true`  | Run `PRAGMA optimize` while closing, to refresh statistics that grew stale     |

Opening loads the statistics stored earlier and never waits for new ones. 30 seconds later, and then
every 5 minutes, the plugin asks SQLite which tables have no statistics yet or changed size a lot
(about ten times) since they were taken, and runs `ANALYZE` on those only, one at a time. Until then
a new database runs without statistics: results are the same, a query may just read more rows.

```ts
optimizer({ autoAnalyze: { delayMs: 10_000, intervalMs: 60_000 } }); // intervalMs: 0 looks only once
optimizer({ autoAnalyze: false }); // only when the app calls refreshStale() or refresh()
```

`opt.refreshStale()` does the same look now; `opt.refresh()` analyzes every table. A live query keeps
the condition it was compiled with; queries made afterwards use the new statistics.

`explain(query).driver` shows which condition it picked, and `opt.estimate(candidate)` how many rows
it expects that condition to read.

## devtools

Explains every distinct query the app runs, once, and warns when SQLite would scan a whole table or
sort every match: the two usual reasons a list that was quick with test data gets slow with real
data. The fix is nearly always an index; the warning says which step needs one.

```ts
devtools(); // console.warn

devtools({
  onWarning: (report) =>
    reportSlowQuery({ collection: report.collection, sql: report.statement.sql, warnings: report.warnings }),
});
```

| Option          | Default        | What                                                                                          |
| --------------- | -------------- | --------------------------------------------------------------------------------------------- |
| `onWarning`     | `console.warn` | Called once per distinct statement whose plan has warnings                                    |
| `maxStatements` | `500`          | Distinct statements remembered, so each is explained once                                     |
| `shareStats`    | `true`         | Answer the [devtools page](./devtools#the-app-s-counters) with `db.stats`                     |
| `logStatements` | `true`         | Keep the last calls to the driver for the page's [Log tab](./devtools#log)                    |
| `logSize`       | `1000`         | Calls kept for the Log tab                                                                    |
| `statsPort`     | web channel    | Where the page asks when it is not a tab of the app (a debugger bridge)                       |
| `allowWrites`   | `false`        | Let the page [edit and delete documents](./devtools#editing-documents), through this database |

A report has the query's `collection`, `kind` (`find`, `live`, `count`), `statement`, `plan` and
`warnings`. Meant for development builds: each new statement costs an extra round trip.

To look at the data itself (documents, plans, SQL, sizes) while the app runs, see the
[DevTools page](./devtools).

## Writing a plugin

A plugin is an object with a `name` and any of these hooks:

| Hook               | Called                                                         | For                          |
| ------------------ | -------------------------------------------------------------- | ---------------------------- |
| `onSchemaMismatch` | While opening, per collection whose stored layout differs      | migrations                   |
| `onOpen`           | Once the tables match the schemas                              | setup, cleanup of old tables |
| `beforeCommit`     | With the writes of a transaction, right before it is sent      | validation, permissions      |
| `afterCommit`      | After a commit, with each changed document's final state       | logs, counters, work queues  |
| `chooseDriver`     | While compiling a query that several conditions could drive    | query planning               |
| `onQuery`          | With every query compiled (once per `live()`, once per `find`) | inspection                   |
| `onStatement`      | After every call to the driver, with its statements and time   | SQL logs, timing             |
| `onStop`           | First thing on close or destroy                                | timers, background work      |
| `onClose`          | While closing, after the last write                            | statistics, flushing         |

The types are exported from `@sqlive/core`: `Plugin`, `PendingWrite`, `SchemaMismatch`, `QueryEvent`,
`StatementEvent`.

`onStatement` sees every call the database makes to its driver, the reads that prepare a write and
the SQL sent through `db.driver` included, once the driver answered: its `statements`, `source`
(`open`, `read`, `live`, `queue`, `write`, `compact`, `onDelete`, or `driver` for `db.driver` and
plugins), whether it was a `transaction`, `at`, `ms`, the `rows` of each statement, or the `error`.
A database with no plugin that has it does not time anything.

```ts
const slowLog: Plugin = {
  name: 'slow-log',
  onStatement: ({ ms, source, statements }) => {
    if (ms > 50) console.warn(`[db] ${source} ${ms.toFixed(0)} ms`, statements[0].sql);
  },
};
```

An `error` is the driver's own, and each driver keeps SQLite's result code in a place of its own.
`sqliteErrorCode(error)` reads it from any of them: the primary `code`, the `extendedCode` and its
`name`. The extended code is the one to report: SQLite says "disk I/O error" for every
`SQLITE_IOERR_*`, a failed fsync and a `-shm` file it cannot map alike.

```ts
import { sqliteErrorCode } from '@sqlive/core';

const reportDiskErrors: Plugin = {
  name: 'report-disk-errors',
  onStatement: ({ error, source }) => {
    const sqlite = error ? sqliteErrorCode(error) : undefined;
    // SQLITE_IOERR (10) and SQLITE_FULL (13), whatever the extended code
    if (sqlite?.code === 10 || sqlite?.code === 13) report(error, { source, sqlite: sqlite.name });
  },
};
```

### Example: validation

`beforeCommit` sees what each call asked for. Throwing rejects that call (or that whole
`db.batch`), and nothing of it is written; other writes sharing the commit go ahead.

```ts
import type { Plugin } from '@sqlive/core';

const noEmptyTitles: Plugin = {
  name: 'no-empty-titles',
  beforeCommit(writes) {
    for (const write of writes) {
      if (write.collection !== 'tasks' || write.kind !== 'upsert') continue;
      if (write.docs.some((task) => !task.title.trim())) throw new Error('a task needs a title');
    }
  },
};
```

A `PendingWrite` has a `kind` (`insert`, `upsert`, `patch`, `update`, `remove`, `removeWhere`) and the
arguments of the call. A `modify` or `bulkModify` arrives as an `upsert` of the documents its function returned.

### Example: an outbox

`afterCommit` sees only what was committed, once. Each document is its final state after the
transaction, or `null` when it was removed.

```ts
const outbox: Plugin = {
  name: 'outbox',
  afterCommit(changes) {
    changes.get('tasks')?.forEach((change, key) => {
      queue.push({ key, deleted: change === null, doc: change?.doc });
    });
  },
};
```

Treat the documents as read-only: live queries share them.
