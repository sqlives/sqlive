<p align="center">
  <img src="apps/docs/public/logo.svg" alt="SQLive logo" width="96" height="96">
</p>

<h1 align="center">SQLive</h1>

<p align="center">
  Live queries for SQLite: a document store whose query results stay current as writes commit.<br>
  For the browser (OPFS), Node and React Native.
</p>

<p align="center">
  <a href="https://github.com/sqlives/sqlive/actions/workflows/ci.yml"><img src="https://github.com/sqlives/sqlive/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue.svg" alt="MIT license"></a>
</p>

<p align="center">
  <a href="https://sqlives.github.io/sqlive/">Documentation</a> ·
  <a href="https://sqlives.github.io/sqlive/guide/getting-started">Getting started</a> ·
  <a href="https://sqlives.github.io/sqlive/example/">Live example</a>
</p>

> [!WARNING]
> Early release (0.0.x): the API will change.

## Features

- **Live queries** applied in memory as writes commit; SQL runs again only when it has to.
- **Stable object identity**, so memoised UI rows that did not change skip rendering.
- **Real SQLite indexes**, including on array fields, for fast sorted and limited lists.
- **Full-text search**, relations, windowed long lists and durable queues.
- **Many tabs, one database** in the browser: live queries follow the writes of every tab.
- **No framework, no dependencies** in the core. Fully typed from the schema.

## Install

```bash
# Browser
npm install @sqlive/core @sqlite.org/sqlite-wasm

# React Native
npm install @sqlive/core @sqlive/driver-op-sqlite @op-engineering/op-sqlite

# Node 22.13+
npm install @sqlive/core
```

## Quick start

```ts
import { createDatabase, defineCollection, t } from '@sqlive/core';
import { webDriver } from '@sqlive/core/web';

const tasks = defineCollection({
  fields: { id: t.int(), project_id: t.int(), updated_at: t.int(), title: t.string() },
  primaryKey: 'id',
  indexes: [['project_id', 'updated_at']],
});

const db = await createDatabase({
  driver: webDriver({
    worker: () => new Worker(new URL('./db.worker.ts', import.meta.url), { type: 'module' }),
    fileName: 'app.sqlite3',
  }),
  collections: { tasks },
});

const live = db.collection('tasks').live({
  selector: { project_id: 1 },
  sort: [{ updated_at: 'desc' }],
  limit: 50,
});
const stop = live.subscribe((docs) => render(docs));

await db.collection('tasks').upsert({ id: 1, project_id: 1, updated_at: Date.now(), title: 'Hi' });
```

`db.worker.ts` is one line: `import '@sqlive/core/web/worker';`. For Node and React Native, see
[Getting started](https://sqlives.github.io/sqlive/guide/getting-started).

## Packages

| Package                                                   | What                                                        |
| --------------------------------------------------------- | ----------------------------------------------------------- |
| [`@sqlive/core`](packages/core)                           | Core, plus `/web`, `/node`, `/plugins` and `/testing`       |
| [`@sqlive/driver-op-sqlite`](packages/driver-op-sqlite)   | React Native driver, over op-sqlite                         |
| [`@sqlive/devtools`](packages/devtools)                   | A page to look into a database while developing             |
| [`@sqlive/devtools-rozenite`](packages/devtools-rozenite) | The same inside React Native DevTools, as a Rozenite plugin |

## Documentation

- Guide: [schema](https://sqlives.github.io/sqlive/guide/schema),
  [queries](https://sqlives.github.io/sqlive/guide/queries),
  [writes](https://sqlives.github.io/sqlive/guide/writes),
  [live queries](https://sqlives.github.io/sqlive/guide/live-queries),
  [long lists](https://sqlives.github.io/sqlive/guide/windows),
  [search](https://sqlives.github.io/sqlive/guide/search),
  [queues](https://sqlives.github.io/sqlive/guide/queues),
  [UI frameworks](https://sqlives.github.io/sqlive/guide/frameworks)
- Drivers: [browser](https://sqlives.github.io/sqlive/drivers/web),
  [React Native](https://sqlives.github.io/sqlive/drivers/react-native),
  [Node](https://sqlives.github.io/sqlive/drivers/node),
  [writing your own](https://sqlives.github.io/sqlive/guide/writing-a-driver)

## Development

```bash
pnpm install
pnpm typecheck
pnpm test
```

Needs Node 22.13 or newer; use Node 24, as one test fails on the SQLite shipped with Node 25.8.
`apps/docs` is the documentation site, `apps/example` a browser playground and benchmark, and
`apps/rn-example` the same on React Native.

## License

[MIT](LICENSE)
