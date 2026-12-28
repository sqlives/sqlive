# Browser

`@sqlive/core/web` runs SQLite compiled to WebAssembly (`@sqlite.org/sqlite-wasm`) in a Web Worker and
stores the database in the Origin Private File System (OPFS), through SQLite's `opfs-sahpool` VFS.
Every call goes to the worker, so SQLite never runs on the main thread.

```bash
npm install @sqlive/core @sqlite.org/sqlite-wasm
```

```ts
// db.worker.ts: the whole worker
import '@sqlive/core/web/worker';
```

```ts
// db.ts
import { createDatabase } from '@sqlive/core';
import { webDriver } from '@sqlive/core/web';

export const db = await createDatabase({
  driver: webDriver({
    worker: () => new Worker(new URL('./db.worker.ts', import.meta.url), { type: 'module' }),
    fileName: 'app.sqlite3',
  }),
  collections: { tasks },
});
```

## Options

| Option                              | Default  | What                                                         |
| ----------------------------------- | -------- | ------------------------------------------------------------ |
| [`worker`](#worker)                 |          | A function that starts the worker, or a started `Worker`     |
| [`fileName`](#filename)             |          | Name of the database file inside OPFS                        |
| [`persistent`](#persistent)         | `true`   | `false` keeps the database in memory                         |
| [`memoryFallback`](#memoryfallback) | `never`  | When to open in memory if OPFS fails                         |
| [`vfsName`](#vfsname)               | `sqlive` | Name of the OPFS pool. One per app                           |
| [`lockWaitMs`](#lockwaitms)         | `3000`   | How long to retry while another worker still holds the pool  |
| [`pageSize`](#pagesize)             | `8192`   | Page size of a new database file, in bytes                   |
| [`multiTab`](#multitab)             | `true`   | With `worker` as a function: share the database between tabs |

### worker

The worker that runs SQLite: a file whose only line is `import '@sqlive/core/web/worker'`.

```ts
// A function: only the tab that holds the database starts it. Needed for several tabs.
worker: () => new Worker(new URL('./db.worker.ts', import.meta.url), { type: 'module' }),

// A started worker: this tab only (see multiTab).
worker: new Worker(new URL('./db.worker.ts', import.meta.url), { type: 'module' }),
```

`new URL(..., import.meta.url)` is how Vite, webpack 5 and most bundlers find and bundle a worker
file.

### fileName

The name of the database file inside the pool. Two databases of one app are two names:

```ts
webDriver({ worker, fileName: `user-${userId}.sqlite3` });
```

### persistent

`false` keeps the database in memory: gone on reload. For tests in a browser, or a session that
should leave nothing behind.

```ts
webDriver({ worker, fileName: 'scratch.sqlite3', persistent: false });
```

### memoryFallback

When to open in memory because the database cannot be opened in OPFS. In memory every write
succeeds and is gone on the next reload, so SQLive never does it unless asked:

- `'never'`, the default: the open rejects, and the app says why.
- `'unsupported'`: only where the browser has no OPFS to give, an old one or a private window that
  refuses it. A full disk, or a pool another worker holds, still rejects.
- `'always'`: whatever the reason.

```ts
import { createDatabase, isOpfsUnsupported, isStorageFull } from '@sqlive/core';

try {
  db = await createDatabase({ driver: webDriver({ worker, fileName: 'app.sqlite3' }), collections });
} catch (err) {
  if (isOpfsUnsupported(err))
    showUnsupportedBrowser(); // another browser, or not a private window
  else if (isStorageFull(err))
    showDiskFull(); // worth another try once there is room
  else throw err;
}
```

Use one of the others for data that may be lost, a cache that can be filled again, say.

### vfsName

The name of the OPFS pool, a directory in OPFS that holds the database files. Tabs of one origin
share it. Keep the default unless two independent apps share an origin.

### lockWaitMs

A reload starts a new worker while the old one may still hold the pool for a moment. The driver
retries for this long before the open fails.

```ts
webDriver({ worker, fileName: 'app.sqlite3', lockWaitMs: 5000 });
```

### pageSize

The page size a new database file is created with: a power of two from 512 to 65536. The default
is the build's, 8192 in `@sqlite.org/sqlite-wasm`. A file that already exists keeps the size it was
made with, since changing it in WAL mode takes a rewrite of the whole file. The open result, the
web driver's `info`, tells which size the database has:

```ts
import type { TabsSqlDriver, WorkerSqlDriver } from '@sqlive/core/web';

const db = await createDatabase({
  driver: webDriver({ worker, fileName: 'app.sqlite3', pageSize: 16384 }),
  collections,
});
(db.driver as TabsSqlDriver | WorkerSqlDriver).info?.pageSize; // 16384, or the size of the file that was already there
```

On OPFS in Chrome, with 30k documents of ~1 KB and 90k smaller ones, 8192 and 16384 wrote and read
about as fast, and 4096 was 5–15% slower at bulk writes and half as fast at reading rows by key.
64 KB pages made small transactions 30–40% slower. Measure on your own data before changing it.

### multiTab

On by default when `worker` is a function: the tabs of the app share one database, see
[Several tabs](#several-tabs). `false` keeps it to one tab; a second tab then cannot get the pool,
and fails to open.

```ts
webDriver({ worker, fileName: 'app.sqlite3', multiTab: false });
```

## Requirements

- OPFS with sync access handles: Chrome and Edge 108+, Firefox 111+, Safari 16.4+.
- **No cross-origin isolation needed.** `opfs-sahpool` does not use `SharedArrayBuffer`, so the page
  needs no COOP/COEP headers and can be served from any static host, GitHub Pages included.
- Where OPFS is missing (an old browser, some private windows), the open rejects with an error
  `isOpfsUnsupported` knows, or the database opens in memory if [`memoryFallback`](#memoryfallback)
  allows it.

With a fallback allowed, the driver's name tells which happened:

```ts
db.driver.name; // 'wasm:opfs-sahpool', or 'wasm:memory' when it fell back
(db.driver as WorkerSqlDriver | TabsSqlDriver).info?.fallbackReason; // why it fell back
```

## Several tabs

The OPFS pool allows one connection per origin. With `worker` given as a function, SQLive shares
that connection between the tabs of the app:

- One tab, picked with a Web Lock, starts the worker and holds the database: the **leader**.
- The other tabs send their calls to the leader's worker over a BroadcastChannel. The leader's
  worker answers them itself, so a busy main thread in the leader tab does not slow them down.
- After each commit, the changed primary keys are announced to every tab. The others re-read those
  rows and apply them to their live queries like local writes: a live query in one tab follows the
  writes of all of them.
- When the leader tab closes, the next tab in line opens the database and the others move to it.

Measured in Chrome with a million rows: a write from another tab took a median 6.7 ms against
6.2 ms in the leader tab. After the leader tab closed, the next one was serving calls about 155 ms
later.

What to know:

- A write in flight when the leader goes away is **rejected**, since it may or may not have
  committed. Reads in flight are sent again to the next leader.
- Calls made while there is no leader wait for one.
- `db.destroy()` works only in the leader tab.

### Which tab holds the database

`TabsSqlDriver` is the driver behind this. Its `role` and `onRoleChange` say whether this tab is the
leader, for example to run background work in one tab only:

```ts
import { TabsSqlDriver } from '@sqlive/core/web';

const driver = db.driver;
if (driver instanceof TabsSqlDriver) {
  if (driver.role === 'leader') startBackgroundSync();
  driver.onRoleChange = (role) => role === 'leader' && startBackgroundSync();
}
```

## When the disk is full

SQLite only learns of an I/O error (`SQLITE_IOERR`); the driver adds what the browser said as the
error's `cause`, a `QuotaExceededError` for a full disk as for a site over its quota. `isStorageFull`
reads it, and the `SQLITE_FULL` of the other drivers:

```ts
import { isStorageFull } from '@sqlive/core';

try {
  await db.tasks.insert(task);
} catch (err) {
  if (isStorageFull(err)) showDiskFullNotice();
  else throw err;
}
```

- The failed transaction is rolled back, and the database works again once there is room: no need to
  open it again. A small write can succeed right after a larger one failed.
- Opening can fail too, with the same error. With several tabs, a tab that takes
  over and cannot open the database rejects its calls, and each later call tries to open it again.
- Do not rely on `navigator.storage.estimate()` to see it coming. In Chrome it told of 1 GB left on a
  disk with 12 MB free.

## Reloads

A reload starts a new worker while the old one may still hold the pool for a moment; the driver
retries for [`lockWaitMs`](#lockwaitms). Terminating the worker on `pagehide` gives the pool back
sooner. The multi-tab driver does this for you; with a started worker, do it yourself:

```ts
const worker = new Worker(new URL('./db.worker.ts', import.meta.url), { type: 'module' });
addEventListener('pagehide', () => worker.terminate());
```
