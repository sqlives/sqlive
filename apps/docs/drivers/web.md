# Browser

`sqlive/web` runs SQLite compiled to WebAssembly (`@sqlite.org/sqlite-wasm`) in a Web Worker and
stores the database in the Origin Private File System (OPFS), through SQLite's `opfs-sahpool` VFS.

```bash
npm install sqlive @sqlite.org/sqlite-wasm
```

```ts
// db.worker.ts
import 'sqlive/web/worker';
```

```ts
import { createDatabase } from 'sqlive';
import { webDriver } from 'sqlive/web';

const db = await createDatabase({
  driver: webDriver({
    worker: () => new Worker(new URL('./db.worker.ts', import.meta.url), { type: 'module' }),
    fileName: 'app.sqlite3',
  }),
  collections: { tasks },
});
```

Every call goes to the worker, so SQLite never runs on the main thread.

## Options

| Option       | Default  | What                                                                                    |
| ------------ | -------- | --------------------------------------------------------------------------------------- |
| `worker`     |          | A function that starts the worker, or a started `Worker` (one tab only, see below)      |
| `fileName`   |          | Name of the database file inside OPFS                                                   |
| `persistent` | `true`   | `false` keeps the database in memory                                                    |
| `vfsName`    | `sqlive` | Name of the OPFS pool. One per app                                                      |
| `lockWaitMs` | `3000`   | How long to keep retrying while another worker still holds the pool, as during a reload |
| `multiTab`   | `true`   | With `worker` as a function: share the database between tabs                            |

## Requirements

- OPFS with sync access handles: Chrome and Edge 108+, Firefox 111+, Safari 16.4+.
- **No cross-origin isolation needed.** `opfs-sahpool` does not use `SharedArrayBuffer`, so the page
  needs no COOP/COEP headers and can be served from any static host, GitHub Pages included.
- Where OPFS is missing (an old browser, some private windows), the database opens in memory.
  `driver.info.fallbackReason` says why.

## Several tabs

The OPFS pool allows one connection per origin. With `worker` given as a function, sqlive shares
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
- `TabsSqlDriver` (from `sqlive/web`) is the driver behind this; its `role` and `onRoleChange` say
  whether a tab is the leader.

To keep the database to one tab, pass a started `Worker` instead of a function, or `multiTab: false`.
A second tab then cannot get the pool and opens in memory.

## Reloads

A reload starts a new worker while the old one may still hold the pool for a moment. The driver
retries for `lockWaitMs`. Terminating the worker on `pagehide` gives the pool back sooner:

```ts
const worker = new Worker(new URL('./db.worker.ts', import.meta.url), { type: 'module' });
addEventListener('pagehide', () => worker.terminate());
```

The multi-tab driver does this for you.
