# @sqlive/driver-op-sqlite

[SQLive](../../README.md) on React Native, over
[op-sqlite](https://github.com/OP-Engineering/op-sqlite) (19 or newer).

```bash
npm install @sqlive/core @sqlive/driver-op-sqlite @op-engineering/op-sqlite
```

```ts
import { open } from '@op-engineering/op-sqlite';
import { createDatabase } from '@sqlive/core';
import { OpSqliteDriver } from '@sqlive/driver-op-sqlite';

const db = await createDatabase({
  driver: new OpSqliteDriver(open({ name: 'app.db' })),
  collections: { notes },
});
```

The app opens the op-sqlite database itself, so where the file lives, the backend (SQLite or
SQLCipher) and the encryption key stay its own choice. The driver takes that database over: give
it a database nothing else writes to.

## Options

| Option         | Default | What                                                                                                     |
| -------------- | ------- | -------------------------------------------------------------------------------------------------------- |
| `sync`         | `false` | Run every call on the JS thread with op-sqlite's synchronous API (see below)                             |
| `yieldAfterMs` | `8`     | Sync mode: hand the JS thread back after this long of SQLite work in a row; `false` never does           |
| `wal`          | `true`  | Set `journal_mode=WAL` and `synchronous=NORMAL` on open: no fsync per commit, reads don't wait on writes |

**Async (default).** Each statement goes to op-sqlite's database thread, and the JS thread stays
free while SQLite works. A write transaction costs one thread hop per statement.

**Sync.** A whole call (a transaction with every statement in it) runs at once on the JS thread,
with no hops, and the statements of a bulk write are prepared once and reused. Writes commit
sooner, but the JS thread waits while SQLite runs.

To keep a bulk write from freezing the screen, sync mode gives the JS thread back (one
`setTimeout(0)`) once SQLite has held it for `yieldAfterMs` without a break: between statements,
or every 64 rows of a batch. A transaction stays open across the break and later calls wait for
it, so it still commits as a whole. On an iOS simulator, seeding 100k rows held the thread for at
most 48 ms instead of 2.6 s, for about 20% less throughput. What it cannot split is one statement:
a query that scans a large table (a `count()` of 1M rows took 1.4 s) still freezes the screen for
as long as it runs, where async mode would only deliver its result late.

So sync suits apps whose queries all use an index and stay small; async is the safe default when
that is not known. Measure both on a device before choosing.

## Testing

The package is checked against SQLive's driver contract (`@sqlive/core/testing`) in both modes, on an
op-sqlite stand-in built on `node:sqlite`. To run the same checks on a device, put them on a
screen of the app:

```ts
import { checkDriver } from '@sqlive/core/testing';

const results = await checkDriver(async () => new OpSqliteDriver(open({ name: `check-${Date.now()}.db` })));
```
