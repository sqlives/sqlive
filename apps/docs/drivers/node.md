# Node

`sqlive/node` runs on Node's built-in `node:sqlite` (Node 22.13 or newer). Use it for tests,
scripts, servers that keep a local cache, and Electron's main process.

```ts
import { createDatabase } from 'sqlive';
import { NodeSqliteDriver } from 'sqlive/node';

const db = await createDatabase({
  driver: new NodeSqliteDriver({ filename: 'app.sqlite3' }),
  collections: { tasks },
});
```

| Option     | Default    | What                       |
| ---------- | ---------- | -------------------------- |
| `filename` | `:memory:` | A file path, or `:memory:` |

`node:sqlite` is synchronous. The driver queues each call behind the previous one, so it behaves
like the other drivers: asynchronous, one call at a time, in call order.

## In tests

An in-memory database per test is fast and needs no cleanup:

```ts
import { beforeEach } from 'vitest';

let db: Awaited<ReturnType<typeof open>>;
const open = () => createDatabase({ driver: new NodeSqliteDriver(), collections: { tasks } });

beforeEach(async () => {
  db = await open();
});
```
