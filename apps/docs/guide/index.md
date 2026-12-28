# What is SQLive?

SQLive is a document store on top of SQLite. You describe collections of JSON documents, write to
them, and subscribe to queries whose results stay current as writes commit. It runs on
sqlite-wasm with OPFS in the browser, on `node:sqlite` in Node, and on op-sqlite in React Native.

It is meant for apps that keep a large local copy of their data (an inbox, a task list, a
catalogue) and show it in long, sorted, filtered lists that change all the time.

## How a live query stays cheap

Most reactive databases re-run a query after every write that touches its table. SQLive does that
only when it has to:

1. A write commits. SQLive knows which documents changed, and has them in memory already.
2. Each live query checks those documents against its own selector and sort, with a JavaScript
   matcher compiled from the same query as the SQL.
3. A document that matches is placed in, moved within, or removed from the result in memory.
4. SQL runs again only when the page lost a row and the next one is not known: a row from outside
   the page has to move in. Each live query keeps a few unseen rows past its limit for exactly
   that case.

Under a load of hundreds of writes a second, almost every change is answered in step 3. Rows the
write did not touch keep their object identity, so a memoised list row does not render again.

## What it is not

- **Not a sync engine.** SQLive stores and queries data on the device. Moving data in and out of
  it is the app's job; SQLive makes applying what arrives cheap (`bulkUpsert`, `batch`).
- **Not an ORM over arbitrary SQL.** Queries are Mango-style selectors (plain JSON), which is what
  lets the same query run as SQL and as the in-memory matcher.
- **Not a framework binding.** Live queries expose `subscribe` and `getSnapshot`; a hook is a few
  lines in your app. See [UI frameworks](./frameworks).

## Packages

One package, one entry per platform. An entry imports only its own platform's SQLite, which the
app installs itself, so a bundle for one platform never touches another's.

| Import                    | What                                                                         |
| ------------------------- | ---------------------------------------------------------------------------- |
| `@sqlive/core`            | Database, collections, schema, live queries, windows. No dependencies        |
| `@sqlive/core/plugins`    | `migration`, `optimizer`, `devtools`                                         |
| `@sqlive/core/web`        | Browser driver: sqlite-wasm on OPFS, in a Worker (`@sqlite.org/sqlite-wasm`) |
| `@sqlive/core/web/worker` | The worker side of it                                                        |
| `@sqlive/core/node`       | Driver for `node:sqlite` (Node 22.13+): tests, scripts, Electron             |
| `@sqlive/core/testing`    | Checks of the driver contract, for anyone writing a driver                   |

React Native has a package of its own, [`@sqlive/driver-op-sqlite`](../drivers/react-native).
