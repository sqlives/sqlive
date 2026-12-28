# @sqlive/devtools-rozenite

The [SQLive devtools](../../apps/docs/guide/devtools.md) inside React Native DevTools, as a
[Rozenite](https://www.rozenite.dev) plugin: the app's collections, their documents, queries with
their plans, full-text search, read-only SQL, structure, sizes, the Log of every statement, and the
app's counters, in a **SQLive** panel next to the debugger.

The panel runs in DevTools and has no SQLite of its own: each statement it reads with goes over the
Rozenite bridge and runs in the app, on the database's own driver, in turn with the app's own
calls. The app tells the panel what its commits changed, so what is on screen follows it.

Needs Rozenite 2 (`@rozenite/metro` 2.0 or newer, for the bridge's RPC) and React Native DevTools.

```bash
npm install -D @sqlive/devtools-rozenite @rozenite/metro
```

## Setup

Turn Rozenite on in `metro.config.js`, if the app does not have it yet:

```js
const { withRozenite } = require('@rozenite/metro');

module.exports = withRozenite(config, { enabled: process.env.WITH_ROZENITE === 'true' });
```

Make one link, at module level, and give each database its plugin, in place of `devtools()` from
`@sqlive/core/plugins`:

```ts
// db.ts
import { createDatabase } from '@sqlive/core';
import { sqliveDevtools } from '@sqlive/devtools-rozenite';

export const devtoolsLink = sqliveDevtools();

export const db = await createDatabase({
  driver,
  collections: { tasks, comments },
  plugins: [devtoolsLink.plugin({ title: 'App' })],
});
```

Then connect it in the app's root component:

```tsx
import { useSqliveDevtools } from '@sqlive/devtools-rozenite';
import { devtoolsLink } from './db';

export default function App() {
  useSqliveDevtools(devtoolsLink);
  // ...
}
```

Start Metro with `WITH_ROZENITE=true`, open React Native DevTools (`j` in Metro), and pick
**SQLive** in the Rozenite tab.

## Options

`link.plugin(options)` is the [`devtools()` plugin](../../apps/docs/guide/plugins.md#devtools), so
it takes the same options (`onWarning`, `logSize`, `logStatements`, `shareStats`, `allowWrites`…), and one more:

| Option  | Default                     | What                                        |
| ------- | --------------------------- | ------------------------------------------- |
| `title` | `Database 1`, `Database 2`… | Its name in the panel's picker of databases |

An app with several databases gives each one `link.plugin()` from the same link; the panel lists
them all and shows one at a time.

## What it costs

- **In a production build** (`NODE_ENV` is `production`) the link shares nothing: `plugin()` returns
  a plugin with no hooks and `useSqliveDevtools` does nothing, so both can stay in the code.
- **In a development build, with no panel open**, the plugin is `devtools()` (it explains each new
  query once and keeps the last calls for the Log) and nothing is sent. Its `afterCommit` hook makes
  each collection work out what a commit changed even when no live query listens.
- **With the panel open**, the counters are sent once a second and the new Log entries twice a
  second, and the changes of commits are gathered for 250 ms before they are sent. Past 500 keys in
  one table, the panel is told the table changed and reads it again.

## Read only

The panel never writes, as on the web: its collections reject writes, the Query tab refuses a
statement that would write, and the app refuses a transaction from the panel. Its reads queue on
the app's driver like the app's own, so a large scan from the Query tab delays the app's next
calls while it runs.

## Development

`rozenite build` builds both sides into `dist/`: the panel (`dist/devtools`, with
`@sqlive/devtools` and React bundled in), the app's side (`dist/react-native`) and the manifest
(`dist/rozenite.json`) Rozenite finds plugins by. `apps/rn-example` runs the app's side from its
sources and the built panel.

```bash
pnpm --filter @sqlive/devtools-rozenite build
pnpm --filter @sqlive/devtools-rozenite test
```

The tests join the two sides with a stand-in for the bridge, over a real database on `node:sqlite`.
