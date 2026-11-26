# Writing a driver

A driver connects sqlive to one SQLite. It implements `SqlDriver`:

```ts
import type { ExecuteOptions, SqlDriver, SqlRow, SqlStatement } from 'sqlive';

class MyDriver implements SqlDriver {
  name = 'my-sqlite';

  async execute(statements: SqlStatement[], options?: ExecuteOptions): Promise<SqlRow[][]> {
    // Run the statements in order and return the rows of each.
    // With options.transaction, wrap them in BEGIN IMMEDIATE / COMMIT and roll back on the first error.
  }

  async close() {}
  async destroy() {} // close and delete the file
}
```

The contract:

- Statements run in order, one `execute` call at a time, all on one connection.
- A call with `transaction` commits all its statements or none.

## Several connections to one file

When other connections write to the same file (another tab, another process), set `shared` on the
driver:

```ts
shared = {
  publish(changes) {
    /* send to the other connections */
  },
  subscribe(listener) {
    /* call listener with their changes; return an unsubscribe function */
  },
};
```

After each commit, the database publishes which primary keys changed in which table (or `null` for
"too many to list"). On the other side, it re-reads those rows and feeds them to its live queries,
which handle them like local writes. The browser's [multi-tab driver](../drivers/web#several-tabs)
works this way.

## Checking a driver

`sqlive/testing` holds checks of the contract, usable with or without a test runner:

```ts
import { checkDriver, driverChecks } from 'sqlive/testing';

// with vitest or jest:
for (const check of driverChecks) it(check.name, () => check.run(() => openMyDriver()));

// anywhere, for example on a device:
const results = await checkDriver(() => openMyDriver());
```

## Naming

A driver with dependencies of its own is published as `@sqlive/driver-<name>` inside the sqlive
scope, or `sqlive-driver-<name>` outside it.
