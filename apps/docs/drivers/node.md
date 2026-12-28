# Node

`@sqlive/core/node` runs on Node's built-in `node:sqlite` (Node 22.13 or newer). Use it for tests,
scripts, servers that keep a local cache, and Electron's main process.

```ts
import { createDatabase } from '@sqlive/core';
import { NodeSqliteDriver } from '@sqlive/core/node';

const db = await createDatabase({
  driver: new NodeSqliteDriver({ filename: 'app.sqlite3' }),
  collections: { tasks },
});
```

`node:sqlite` is synchronous. The driver queues each call behind the previous one, so it behaves
like the other drivers: asynchronous, one call at a time, in call order.

## Options

| Option                  | Default    | What                       |
| ----------------------- | ---------- | -------------------------- |
| [`filename`](#filename) | `:memory:` | A file path, or `:memory:` |

### filename

A path to the database file, created when missing, or `:memory:` for a database that lives only as
long as the driver.

```ts
new NodeSqliteDriver({ filename: path.join(app.getPath('userData'), 'app.sqlite3') }); // Electron
new NodeSqliteDriver(); // in memory
```

## In tests

An in-memory database per test is fast and needs no cleanup:

```ts
import { beforeEach, expect, it } from 'vitest';
import { createDatabase } from '@sqlive/core';
import { NodeSqliteDriver } from '@sqlive/core/node';

const open = () => createDatabase({ driver: new NodeSqliteDriver(), collections: { tasks } });
let db: Awaited<ReturnType<typeof open>>;

beforeEach(async () => {
  db = await open();
});

it('archives a task', async () => {
  await db.collection('tasks').upsert(task);
  await db.collection('tasks').patch(task.id, { archived: true });
  expect(await db.collection('tasks').count({ selector: { archived: true } })).toBe(1);
});
```

The same code runs against the browser and React Native drivers, so logic built on SQLive can be
tested in Node.
