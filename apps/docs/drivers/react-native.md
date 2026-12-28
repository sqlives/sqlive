# React Native

`@sqlive/driver-op-sqlite` runs SQLive on [op-sqlite](https://github.com/OP-Engineering/op-sqlite)
(19 or newer).

```bash
npm install @sqlive/core @sqlive/driver-op-sqlite @op-engineering/op-sqlite
```

```ts
import { open } from '@op-engineering/op-sqlite';
import { createDatabase } from '@sqlive/core';
import { OpSqliteDriver } from '@sqlive/driver-op-sqlite';

const db = await createDatabase({
  driver: new OpSqliteDriver(open({ name: 'app.db' })),
  collections: { tasks },
});
```

The app opens the op-sqlite database itself, so where the file lives, the backend (SQLite or
SQLCipher) and the encryption key stay its own choice. The driver takes that database over: give
it a database nothing else writes to.

```ts
// An encrypted database in the app's documents folder, with op-sqlite's SQLCipher build:
const raw = open({ name: 'app.db', location: documentsPath, encryptionKey: key });
const driver = new OpSqliteDriver(raw);
```

## Options

| Option                          | Default | What                                                              |
| ------------------------------- | ------- | ----------------------------------------------------------------- |
| [`sync`](#sync)                 | `false` | Run every call on the JS thread with op-sqlite's synchronous API  |
| [`yieldAfterMs`](#yieldafterms) | `8`     | Sync mode: give the JS thread back after this long of SQLite work |
| [`wal`](#wal)                   | `true`  | Set `journal_mode=WAL` and `synchronous=NORMAL` on open           |

### sync

**Async (default).** Each statement goes to op-sqlite's database thread, and the JS thread stays
free while SQLite works. A write transaction costs one thread hop per statement.

**Sync.** A whole call (a transaction with every statement in it) runs at once on the JS thread,
with no hops, and the statements of a bulk write are prepared once and reused. Writes commit
sooner, but the JS thread waits while SQLite runs.

```ts
new OpSqliteDriver(open({ name: 'app.db' }), { sync: true });
```

### yieldAfterMs

To keep a bulk write from freezing the screen, sync mode gives the JS thread back (one
`setTimeout(0)`) once SQLite has held it for `yieldAfterMs` without a break: between statements,
or every 64 rows of a batch. A transaction stays open across the break and later calls wait for
it, so it still commits as a whole. `false` never gives it back: the fastest, and the screen
freezes for as long as a call runs.

```ts
new OpSqliteDriver(raw, { sync: true, yieldAfterMs: 16 }); // at most a frame at a time
new OpSqliteDriver(raw, { sync: true, yieldAfterMs: false }); // a migration screen, say
```

Measured on an iOS simulator, seeding 100k rows:

|                      | async     | sync       | sync, `yieldAfterMs: false` |
| -------------------- | --------- | ---------- | --------------------------- |
| Throughput           | 7k rows/s | 31k rows/s | 38k rows/s                  |
| Longest freeze of JS | 37 ms     | 48 ms      | 2.6 s                       |

What sync mode cannot split is one statement: a query that scans a large table (a `count()` of
1M rows took 1.4 s) freezes the screen for as long as it runs, where async mode would only deliver
its result late.

So sync suits apps whose queries all use an index and stay small; async is the safe default when
that is not known. Measure both on a device before choosing.

### wal

On open, the driver sets `journal_mode=WAL` and `synchronous=NORMAL`: a commit does not wait for
an fsync, and reads do not wait on writes. If the device loses power, the last commits can be lost,
but the database is never corrupted. `false` leaves the database's journal settings alone, for
an app that sets its own.

```ts
const raw = open({ name: 'app.db' });
raw.executeSync('PRAGMA journal_mode = DELETE');
new OpSqliteDriver(raw, { wal: false });
```

## Full-text search

op-sqlite compiles SQLite without FTS5 unless the app asks for it. [Search fields](../guide/search)
need it: turn it on in the app's `package.json`, then reinstall the pods and rebuild the native app.

```json
{
  "op-sqlite": { "fts5": true }
}
```

```bash
npx pod-install && npx react-native run-ios
```

Without it, a database whose schema has search fields fails to open with `no such module: fts5`.

## Checking on a device

The package is checked against SQLive's driver contract in both modes. To run the same checks on a
device, put them on a screen of the app:

```ts
import { checkDriver } from '@sqlive/core/testing';

const results = await checkDriver(async () => new OpSqliteDriver(open({ name: `check-${Date.now()}.db` })));
```
