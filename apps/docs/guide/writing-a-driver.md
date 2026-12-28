# Writing a driver

A driver connects SQLive to one SQLite: a native module, a remote database, a test double. It
implements `SqlDriver`:

```ts
import type { ExecuteOptions, SqlDriver, SqlRow, SqlStatement } from '@sqlive/core';

class MyDriver implements SqlDriver {
  readonly name = 'my-sqlite';

  async execute(statements: SqlStatement[], options?: ExecuteOptions): Promise<SqlRow[][]> {
    // ...
  }

  async close() {}
  async destroy() {}
}
```

| Member                | Does                                                        |
| --------------------- | ----------------------------------------------------------- |
| [`name`](#name)       | A short name for logs and stats                             |
| [`execute`](#execute) | Runs statements and returns their rows                      |
| [`close`](#close)     | Closes the connection                                       |
| [`destroy`](#destroy) | Closes it and deletes the database                          |
| [`shared`](#shared)   | Optional: tells other connections to the file about commits |

Pass an instance, or a function that opens one, to `createDatabase`:

```ts
createDatabase({ driver: new MyDriver(), collections });
createDatabase({ driver: () => MyDriver.open('app.db'), collections }); // opened by the database
```

## name

A short name, such as `wasm:opfs-sahpool`, shown in logs and in the bench.

## execute

Runs `statements` in order and returns the rows of each one, in the same order: one array per
statement, empty for a statement that returns nothing.

```ts
async execute(statements: SqlStatement[], options?: ExecuteOptions): Promise<SqlRow[][]> {
  const run = () =>
    statements.map(({ sql, params, batchParams }) => {
      const stmt = this.db.prepare(sql);
      // batchParams: the same statement once per parameter set, rows concatenated.
      if (batchParams) return batchParams.flatMap((p) => stmt.all(...p));
      return stmt.all(...(params || []));
    });
  if (!options?.transaction) return run();
  this.db.exec('BEGIN IMMEDIATE');
  try {
    const rows = run();
    this.db.exec('COMMIT');
    return rows;
  } catch (err) {
    this.db.exec('ROLLBACK');
    throw err;
  }
}
```

The contract:

- **One call at a time, in call order, on one connection.** The database relies on a read issued
  after a write seeing that write. A `BEGIN` sent in one call holds until a `COMMIT` or `ROLLBACK`
  in a later one: the migration plugin rewrites a collection that way.
- **`transaction: true`** wraps the statements in `BEGIN IMMEDIATE` / `COMMIT` and rolls back on the
  first error: all of them commit, or none.
- **`batchParams`** runs one statement once per parameter set. Prepare it once and reuse it: this is
  what makes bulk writes fast, and why it exists instead of one statement per row.
- **Values** are `string`, `number`, `null` or `Uint8Array`. Return integers as numbers.

One call per round trip is deliberate: a Worker or a native bridge costs far more than a
statement, so the database sends a whole transaction in one `execute`.

## close

Closes the connection. The database waits for queued writes before it calls this.

## destroy

Closes the connection and deletes the database file. `db.destroy()` calls it.

## shared

When other connections write to the same file (another tab, another process), set `shared` so live
queries in every connection see every write:

```ts
readonly shared = {
  publish: (changes: TableChange[]) => channel.postMessage(changes),
  subscribe: (listener: (changes: TableChange[]) => void) => {
    const onMessage = (event: MessageEvent) => listener(event.data);
    channel.addEventListener('message', onMessage);
    return () => channel.removeEventListener('message', onMessage);
  },
};
```

After each commit, the database publishes which primary keys changed in which table:
`{ table: 'tasks', keys: ['1', '2'] }`, or `keys: null` for "too many to list". On the other side,
it re-reads those rows and feeds them to its live queries, which handle them like local writes. The
browser's [multi-tab driver](../drivers/web#several-tabs) works this way.

## Checking a driver

`@sqlive/core/testing` holds checks of the contract, usable with or without a test runner:

```ts
import { checkDriver, driverChecks } from '@sqlive/core/testing';

// with vitest or jest: one test per check
for (const check of driverChecks) it(check.name, () => check.run(() => openMyDriver()));

// anywhere, for example on a device: every check, with its result
const results = await checkDriver(() => openMyDriver());
```

## Naming

A driver with dependencies of its own is published as `@sqlive/driver-<name>` inside the SQLive
scope, or `sqlive-driver-<name>` outside it.
