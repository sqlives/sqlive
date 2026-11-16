# sqlive

Live queries for SQLite: a document store on top of SQLite whose query results stay current as
writes commit. Runs on sqlite-wasm (OPFS) in the browser, on Node, and on React Native.

> Work in progress. Nothing is published yet and the API will change.

## Why

- **Live queries that mostly do not touch the database.** A committed write is applied to each
  live result in memory; SQL runs again only when a row from outside the page has to move in.
- **Rows that did not change keep their object identity**, so memoised UI rows skip rendering.
- **Group commit.** Writes issued while a transaction is in flight share the next one.
- **Real SQLite indexes**, so a sorted, limited list costs the same on a thousand rows or a million.

## Packages

| Path                    | Package                | What                                                         |
| ----------------------- | ---------------------- | ------------------------------------------------------------ |
| `packages/core`         | `@sqlive/core`         | Database, collections, schema, live queries. No dependencies |
|                         | `@sqlive/core/node`    | Driver for `node:sqlite`                                     |
| `packages/web`          | `@sqlive/web`          | Browser driver: sqlite-wasm on OPFS, in a Worker             |
| `packages/reactjs`      | `@sqlive/reactjs`      | React hooks for the web (planned)                            |
| `packages/react-native` | `@sqlive/react-native` | React Native driver on op-sqlite, and hooks (planned)        |
| `apps/bench`            |                        | Browser playground and headless benchmark                    |

Each platform's native dependency lives in that platform's package only.

## Usage

```ts
import { createDatabase, defineCollection, t } from '@sqlive/core';
import { webDriver } from '@sqlive/web';

const tasks = defineCollection({
  fields: {
    id: t.int(),
    project_id: t.int(),
    updated_at: t.int(),
    title: t.string(),
    label_ids: t.array(t.int()),
  },
  primaryKey: 'id',
  indexes: [['project_id', 'updated_at']],
});

const db = await createDatabase({
  driver: webDriver({ worker: new Worker(new URL('./db.worker.ts', import.meta.url), { type: 'module' }) }),
  collections: { tasks },
});

const live = db.collection('tasks').live({
  selector: { project_id: 1 },
  sort: [{ updated_at: 'desc' }],
  limit: 50,
});
const stop = live.subscribe((docs) => render(docs));

await db.collection('tasks').upsert({ id: 1, project_id: 1, updated_at: Date.now(), title: 'Hi', label_ids: [] });
```

`db.worker.ts` is one line: `import '@sqlive/web/worker';`.

A document is stored whole, as JSON. Only the fields an index needs (and those marked `.column()`)
also get a column, so a field that is merely displayed costs nothing extra.

## Development

```bash
pnpm install
pnpm typecheck
pnpm test
```

Needs Node 22.13 or newer (the tests run on `node:sqlite`).

## License

MIT
