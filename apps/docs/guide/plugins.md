# Plugins

Plugins are passed per database. A database without them pays nothing for them.

```ts
import { devtools, migration, optimizer } from 'sqlive/plugins';

const db = await createDatabase({
  driver,
  collections: { tasks },
  plugins: [
    migration({ collections: { tasks: { steps: { 2: (doc) => ({ ...doc, starred: false }) } } } }),
    optimizer(),
    ...(import.meta.env.DEV ? [devtools()] : []),
  ],
});
```

## migration

Keeps data when a schema changes.

- Added or removed indexes and columns are applied with SQL alone, without reading documents into
  JavaScript.
- Anything else (a new `version`) rewrites the collection through the `steps` of each version, in
  batches, in one transaction: if a step throws, nothing changes.

Per collection, `onMismatch` says what to do when the stored layout differs from the schema:

| Value       | What                                                                |
| ----------- | ------------------------------------------------------------------- |
| `'migrate'` | Default: apply the change, running `steps` when the version moved   |
| `'rebuild'` | Drop the stored rows and start empty. For data that is only a cache |
| `'error'`   | Refuse to open                                                      |

`onProgress` reports long rewrites; `dropRemoved` removes tables of collections the schema no
longer declares.

::: warning Without this plugin
A collection whose stored layout no longer matches its schema is dropped and created again, empty.
That suits data that is only a cache of a server; anything else needs `migration()`.
:::

## optimizer

When several conditions could drive a sorted page, picks the most selective one from SQLite's
statistics. It runs `ANALYZE` on open when statistics are missing, and `PRAGMA optimize` on close.

## devtools

Explains every distinct query once and warns when SQLite would scan a whole table or sort every
match. Meant for development builds.

## Writing a plugin

A plugin is an object with hooks: on open, on a schema mismatch, when a query is compiled, before
and after a commit. The hook types are exported from `sqlive` (`Plugin`, `SchemaMismatch`,
`QueryEvent`, `PendingWrite`).
