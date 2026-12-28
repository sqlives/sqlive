# Getting started

## Install

::: code-group

```bash [Browser]
npm install @sqlive/core @sqlite.org/sqlite-wasm
```

```bash [React Native]
npm install @sqlive/core @sqlive/driver-op-sqlite @op-engineering/op-sqlite
```

```bash [Node]
npm install @sqlive/core
```

:::

The Node driver uses the built-in `node:sqlite`, which needs Node 22.13 or newer.

::: warning Node 25.8 and SQLite 3.52.0
Node 25.8 ships SQLite 3.52.0, a release SQLite later withdrew. It ignores `OFFSET` in a query
that goes through an index and has `EXISTS (SELECT … FROM json_each(…) WHERE value IN (…))`. That
is what SQLive runs for `skip` with `$in` on an array field. ``db.sql`SELECT sqlite_version()` ``
tells which SQLite a driver has. 3.50 (Node 24) and 3.53 (the sqlite-wasm SQLive installs) give
the right rows.
:::

## Describe a collection

```ts
// schema.ts
import { defineCollection, t } from '@sqlive/core';

export const tasks = defineCollection({
  fields: {
    id: t.int(),
    project_id: t.int(),
    updated_at: t.int(),
    title: t.string(),
    status: t.string<'open' | 'done'>(),
    label_ids: t.array(t.int()),
  },
  primaryKey: 'id',
  indexes: [['project_id', 'updated_at']],
});
```

The document type is inferred from `fields`. A document is stored whole, as JSON; only fields an
index needs also get a column. See [Schema](./schema).

## Open a database

::: code-group

```ts [Browser]
import { createDatabase } from '@sqlive/core';
import { webDriver } from '@sqlive/core/web';
import { tasks } from './schema';

export const db = await createDatabase({
  driver: webDriver({
    worker: () => new Worker(new URL('./db.worker.ts', import.meta.url), { type: 'module' }),
    fileName: 'app.sqlite3',
  }),
  collections: { tasks },
});

// db.worker.ts is one line:
// import '@sqlive/core/web/worker';
```

```ts [React Native]
import { open } from '@op-engineering/op-sqlite';
import { createDatabase } from '@sqlive/core';
import { OpSqliteDriver } from '@sqlive/driver-op-sqlite';
import { tasks } from './schema';

export const db = await createDatabase({
  driver: new OpSqliteDriver(open({ name: 'app.db' })),
  collections: { tasks },
});
```

```ts [Node]
import { createDatabase } from '@sqlive/core';
import { NodeSqliteDriver } from '@sqlive/core/node';
import { tasks } from './schema';

export const db = await createDatabase({
  driver: new NodeSqliteDriver({ filename: 'app.sqlite3' }),
  collections: { tasks },
});
```

:::

## Write and query

```ts
const tasksCol = db.collection('tasks');

await tasksCol.upsert({ id: 1, project_id: 1, updated_at: Date.now(), title: 'Hi', status: 'open', label_ids: [] });
await tasksCol.patch(1, { status: 'done' });

const open = await tasksCol.find({
  selector: { project_id: 1, status: 'open' },
  sort: [{ updated_at: 'desc' }],
  limit: 50,
});
```

## Subscribe

```ts
const live = tasksCol.live({
  selector: { project_id: 1 },
  sort: [{ updated_at: 'desc' }],
  limit: 50,
});

const stop = live.subscribe((docs) => render(docs));
// later
stop();
```

The listener is called with the first result, then after every commit that changes it.

## Next

- [Schema](./schema): field types, indexes, computed fields
- [Live queries](./live-queries): what is answered in memory and what is not
- [Long lists](./windows): virtualised lists over millions of rows
- [Browser driver](../drivers/web): OPFS, workers and several tabs
