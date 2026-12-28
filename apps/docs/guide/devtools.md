# DevTools

`@sqlive/devtools` is a page that looks into the app's database while it runs: the collections,
their documents, queries with their plans, full-text search, read-only SQL, structure and sizes.
It is a page of its own, opened next to the app, not a browser extension: nothing to install in
the browser, and it works in any browser the app runs in.

| Tab       | Shows                                                                                                 |
| --------- | ----------------------------------------------------------------------------------------------------- |
| Data      | Documents of a collection by selector, sort and page; search; one document as JSON, to edit or delete |
| Explain   | (on Data) the SQL a query compiles to, SQLite's plan, and warnings for full scans                     |
| Query     | One SQL statement that reads, with its rows                                                           |
| Structure | Columns, indexes, array indexes and search fields, and the SQL SQLite keeps for them                  |
| Size      | `db.size({ collections: true })`: each collection, its indexes and its search tables                  |
| Log       | Every SQL statement the app runs, with where it came from, its time and its rows                      |

What it shows follows the app: a write in any tab refreshes the counts and the page of documents
on screen, at most twice a second.

## The app's counters

Under the collections, the page shows what the app's database is doing, summed over its open tabs
and refreshed every second:

| Group        | Shows                                                                                  |
| ------------ | -------------------------------------------------------------------------------------- |
| Live queries | How many are open; fast path, requery and emissions per second; average requery time   |
| Writes       | Writes since the database opened, per second on average and now, average time a commit |
| Reads        | Statements read since then (live queries' runs included), per second, average time     |

These come from `db.stats`, which only the app's tabs have. The app answers the page when it has
the [`devtools()` plugin](./plugins#devtools) (in a development build) and opens with the
multi-tab driver, or in React Native, [the plugin of its link](#in-react-native); without it the
page says so. Nothing is sent while no devtools page is open.

```ts
plugins: [...(import.meta.env.DEV ? [devtools()] : [])],
```

## Log

The Log tab lists the app's calls to its driver as they happen, a write transaction as one line:
the time, where the call came from, the table, how long it took and the rows it returned. Click a
line for the whole SQL with its values, the error if it failed, and for a read, its plan
(**Explain**) or a copy in the Query tab with the values written in (**Query**). The headings of
the app's counters open the tab on their calls.

- **Filter** by SQL text, by source (`read`, `live`, `write`, `queue`, `open`, `compact`,
  `onDelete`, `driver`), by time (`≥ ms`), or to errors.
- **Group** puts each statement on one line, with how often it ran and its total, average and
  longest time, the most time first: where the database's time goes.
- **Pause** stops asking the app. Each tab keeps its last calls (`logSize`, 1000 by default), so
  what ran meanwhile shows up on **Resume**, as long as it is still kept.

The calls come from the [`devtools()` plugin](./plugins#devtools), the same way as the counters:
the app copies each call in development builds, and sends them only while a page asks. Long text
and blobs among the values are cut, and a bulk write keeps its first values. A live query that
answers a change without asking the database (its fast path) runs no SQL, so it is only in the
counters. The time of a call includes its wait behind the calls before it on the driver.

## In a web app

The page joins the app's tabs on the same database, the way a second tab of the app would: it
reads through the tab that holds the database, or holds it itself while the app is closed. So it
needs what a second tab needs:

- **The app's origin.** OPFS and BroadcastChannel do not cross origins: the page is served by the
  app, at a path such as `/devtools.html`.
- **The same file and worker.** The page passes the app's `fileName` and starts the app's worker.
- **The multi-tab driver.** The app opens with `webDriver({ worker: () => new Worker(...) })`, a
  function that starts the worker (the default way). A started `Worker` keeps the file to one tab.

### With a bundler

```bash
pnpm add -D @sqlive/devtools
```

Add a second page next to the app's `index.html`:

```html
<!-- devtools.html -->
<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <title>SQLive devtools</title>
  </head>
  <body>
    <script type="module" src="/src/devtools.ts"></script>
  </body>
</html>
```

```ts
// src/devtools.ts
import { mount } from '@sqlive/devtools';

mount(document.body, {
  databases: [
    {
      fileName: 'app.sqlite3', // as passed to webDriver
      worker: () => new Worker(new URL('./db.worker.ts', import.meta.url), { type: 'module' }),
    },
  ],
});
```

With Vite, list the page so the build keeps it, or leave it out of the build to keep it to
development:

```ts
// vite.config.ts
export default defineConfig({
  build: { rollupOptions: { input: { main: 'index.html', devtools: 'devtools.html' } } },
});
```

The panel is drawn with React, on a page of its own: the app does not need React, and a Vue,
Svelte or vanilla app adds it the same way. With a bundler, the page shares the app's React when
the versions fit (18 or 19), and brings its own otherwise.

### Several databases

An app with more than one file (its data and a queue, say) lists them all. A picker at the top of
the devtools shows one at a time; picking another closes the one shown.

```ts
const worker = () => new Worker(new URL('./db.worker.ts', import.meta.url), { type: 'module' });
mount(document.body, {
  databases: [
    { fileName: 'app.sqlite3', worker, title: 'App' },
    { fileName: 'queue.sqlite3', worker, vfsName: 'queue', title: 'Queue' },
  ],
});
```

| Option      | Default  | Does                                                                         |
| ----------- | -------- | ---------------------------------------------------------------------------- |
| `databases` |          | The databases, each `{ fileName, worker, vfsName?, title? }` or `{ driver }` |
| `initial`   | `0`      | The place in `databases` of the one shown first                              |
| `onSelect`  |          | Called with the place of the database picked, say to keep it for next time   |
| `theme`     | `system` | `light`, `dark`, or `system` to follow the OS (`prefers-color-scheme`)       |

It returns `selected`, `inspector` (the shown database's, once open), `select(index)`,
`setTheme(theme)` and `unmount()`.

Pass `theme` when the app has a theme of its own, and `setTheme` when it changes. A window other
than the app's, such as a Picture-in-Picture window, may report another OS preference than the page.

### In the app's page

`mountFloating` puts a button in a corner of the app's own page instead. It opens the devtools in a
panel docked to the bottom of the window, over the app, which can be resized by its top edge.
With several databases, the devtools' own picker switches between them. The panel opens a database
the first time it is shown, and keeps it while hidden.

```ts
// main.ts: only in a development build, so the devtools stay out of the app's bundle
if (import.meta.env.DEV) {
  const { mountFloating } = await import('@sqlive/devtools');
  const worker = () => new Worker(new URL('./db.worker.ts', import.meta.url), { type: 'module' });
  mountFloating({
    databases: [
      { fileName: 'app.sqlite3', worker, title: 'App' },
      { fileName: 'queue.sqlite3', worker, vfsName: 'queue', title: 'Queue' },
    ],
    position: 'bottom-right',
  });
}
```

| Option       | Default            | Does                                                                     |
| ------------ | ------------------ | ------------------------------------------------------------------------ |
| `databases`  |                    | As `mount` takes them; the first is shown first                          |
| `position`   | `bottom-right`     | The button's corner, `top-*` or `bottom-*`; the panel docks to that edge |
| `offset`     | `{ x: 16, y: 16 }` | The button's distance from its corner, to clear another tool's button    |
| `height`     | 45% of the window  | The panel's height the first time it opens                               |
| `storageKey` | `sqlive-devtools`  | Where open, height and database are kept (`localStorage`); `false`: none |
| `open`       |                    | Open at start, whatever was kept                                         |

It returns `open()`, `close()`, `toggle()` and `unmount()`.

### Without a bundler

The package also ships a page that needs nothing else: `dist/devtools.html` and
`dist/standalone.js` (about 100 KB gzipped), which holds SQLive and React, with
`dist/standalone-chunk.js` it imports. `dist/standalone-codeEditor.js` (about 120 KB gzipped) is the
JSON editor of [Edit](#editing-documents), loaded the first time Edit opens; without it, Edit shows
a plain text box. Copy `devtools.html` and the `standalone*.js` files into the app's static files, then set
the file name and the worker's URL at the bottom of `devtools.html`:

```html
<script type="module">
  import { mount } from './standalone.js';

  mount(document.body, {
    databases: [
      {
        fileName: 'app.sqlite3',
        worker: () => new Worker('/db.worker.js', { type: 'module' }),
      },
    ],
  });
</script>
```

## Anywhere else

`mount` also takes a driver, for any page that can reach the file: a test page on `node:sqlite`, a
desktop app, a second connection in a worker. The driver is left open on `unmount()`.

```ts
const devtools = await mount(element, { databases: [{ driver, title: 'local copy' }] });
await devtools.unmount();
```

## Editing documents

With `devtools({ allowWrites: true })` in the app, the document open on the Data tab has
**Edit** and **Delete**. Edit shows the document as JSON in an editor (CodeMirror, loaded the first
time: highlighting, folding, and a mark where the JSON is wrong); **Save** (⌘S) replaces it, and its
primary key stays as it is. Delete asks once more, then removes it.

The page does not write these itself: it asks one tab of the app, and that tab's database writes,
the same way as the app's own writes. Computed fields are worked out again, search follows, the
`beforeCommit` and `afterCommit` hooks run, and the app's live queries update. An error (a
`beforeCommit` that refuses the write, a primary key the table cannot take) shows next to the
document. SQLive does not check the types of what it writes, so when an edit changes the kind of a
field's value (a boolean to a string), the page says which and saves only when asked again.

```ts
plugins: [...(import.meta.env.DEV ? [devtools({ allowWrites: true })] : [])],
```

Without `allowWrites`, the buttons are off and say why. They are also off when no tab of the app
answers, or when the page has no way to reach the app (a `driver` given to `mount` with no `stats`).

## Read only

Apart from the edits above, made by the app, the page never writes. Collections it opens reject writes, and the Query tab runs a statement
only when SQLite's bytecode for it opens no write transaction: `SELECT`, `EXPLAIN`, and a
`PRAGMA` that sets nothing pass; `INSERT`, `UPDATE`, `DELETE`, `CREATE`, `DROP`, `VACUUM` and
transaction statements are refused. A write behind the app's back would leave its live queries
stale and its indexes out of step with the documents.

A query returns at most 1000 rows; a `SELECT` is cut in SQL, so a large table is not read whole.

## Without the app's schema

The page does not import the app's schemas. SQLive records each collection's layout in the file
(the `_sqlive_meta` table), and the page rebuilds the collections from it: queries, `explain` and
search compile to the same SQL the app runs. Two things differ from the app:

- Computed fields are not in the documents the page shows (they are not in the app's either), but
  queries on their columns work.
- Booleans are compared as `0` and `1`, which is what SQLite stores; `{ archived: false }` still
  matches.

The same access is available in code, for a script or a test:

```ts
import { inspect } from '@sqlive/core/plugins';

const inspector = await inspect(driver);
inspector.collectionList; // [{ name: 'tasks', layout, indexes }, ...]
await inspector.collection('tasks').find({ selector: { project_id: 1 }, limit: 20 });
await inspector.collection('tasks').explain({ selector: { 'labels.id': 3 } });
await inspector.sql('SELECT COUNT(*) AS n FROM tasks');
await inspector.size({ collections: true });
```

## In React Native

`@sqlive/devtools-rozenite` shows the same page inside React Native DevTools, as a
[Rozenite](https://www.rozenite.dev) plugin: a **SQLive** panel next to the debugger, with every
tab, the Log and the app's counters. The panel has no SQLite of its own: each statement it reads
with goes over the Rozenite bridge and runs in the app, on the database's own driver. It needs
Rozenite 2 (`@rozenite/metro` 2.0 or newer).

```bash
npm install -D @sqlive/devtools-rozenite @rozenite/metro
```

Turn Rozenite on in `metro.config.js`, if the app does not have it yet:

```js
const { withRozenite } = require('@rozenite/metro');

module.exports = withRozenite(config, { enabled: process.env.WITH_ROZENITE === 'true' });
```

Make one link at module level, and give each database its plugin in place of `devtools()`; it is
`devtools()`, with its options, plus a `title` for the panel's picker:

```ts
import { sqliveDevtools } from '@sqlive/devtools-rozenite';

export const devtoolsLink = sqliveDevtools();

const db = await createDatabase({
  driver,
  collections: { tasks },
  plugins: [devtoolsLink.plugin({ title: 'App' })],
});
```

and connect it in the app's root component:

```tsx
import { useSqliveDevtools } from '@sqlive/devtools-rozenite';

export default function App() {
  useSqliveDevtools(devtoolsLink);
  // ...
}
```

Start Metro with `WITH_ROZENITE=true`, open React Native DevTools, and pick **SQLive** in the
Rozenite tab.

In a production build (`NODE_ENV` is `production`) the link shares nothing: its plugin has no hooks
and the hook does nothing, so both can stay in the code. In a development build nothing is sent
until the panel opens; then the app sends its counters and new Log entries as the panel asks, and
what its commits changed, gathered for 250 ms. The panel stays read only: the app refuses a write
from it. Its reads queue on the app's driver with the app's own calls, so a large scan from the
Query tab delays them while it runs.
