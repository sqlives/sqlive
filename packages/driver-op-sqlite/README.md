# @sqlive/driver-op-sqlite

[sqlive](../../README.md) on React Native, over
[op-sqlite](https://github.com/OP-Engineering/op-sqlite) (19 or newer).

```bash
npm install sqlive @sqlive/driver-op-sqlite @op-engineering/op-sqlite
```

```ts
import { open } from '@op-engineering/op-sqlite';
import { createDatabase } from 'sqlive';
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

| Option | Default | What                                                                                                     |
| ------ | ------- | -------------------------------------------------------------------------------------------------------- |
| `sync` | `false` | Run every call on the JS thread with op-sqlite's synchronous API (see below)                             |
| `wal`  | `true`  | Set `journal_mode=WAL` and `synchronous=NORMAL` on open: no fsync per commit, reads don't wait on writes |

**Async (default).** Each statement goes to op-sqlite's database thread, and the JS thread stays
free while SQLite works. A write transaction costs one thread hop per statement.

**Sync.** A whole call (a transaction with every statement in it) runs at once on the JS thread,
with no hops, and the statements of a bulk write are prepared once and reused. Writes commit
sooner, but the JS thread waits while SQLite runs: fine for the small, frequent writes of a chat
or an inbox, visible for a bulk import of tens of thousands of rows or a slow query. Measure both
on a device before choosing.

## Testing

The package is checked against sqlive's driver contract (`sqlive/testing`) in both modes, on an
op-sqlite stand-in built on `node:sqlite`. To run the same checks on a device, put them on a
screen of the app:

```ts
import { checkDriver } from 'sqlive/testing';

const results = await checkDriver(async () => new OpSqliteDriver(open({ name: `check-${Date.now()}.db` })));
```
