# Writes

The examples on this page use the `tasks` collection from [Schema](./schema):

```ts
const tasks = db.collection('tasks');
```

| Method                               | Does                                             | Resolves to                 |
| ------------------------------------ | ------------------------------------------------ | --------------------------- |
| [`upsert(doc)`](#upsert)             | Inserts a document, or replaces it whole         | whether it was written      |
| [`bulkUpsert(docs)`](#bulkupsert)    | `upsert` for many documents, in one statement    | how many were written       |
| [`insert(doc)`](#insert)             | Inserts a document unless its key is stored      | whether it was inserted     |
| [`bulkInsert(docs)`](#insert)        | `insert` for many documents, in one statement    | the keys inserted           |
| [`patch(key, fields)`](#patch)       | Replaces some top-level fields of one document   | whether the document exists |
| [`update(query, ops)`](#update)      | `$set`, `$unset`, `$inc`, `$pull` on every match | the changed documents       |
| [`modify(key, fn)`](#modify)         | Reads one document, changes it in JS, writes it  | the stored document         |
| [`remove(key)`](#remove)             | Removes one document                             | nothing                     |
| [`removeByIds(keys)`](#removebyids)  | Removes several documents                        | nothing                     |
| [`removeWhere(query)`](#removewhere) | Removes every match                              | nothing                     |

Every write resolves once its transaction has committed and live queries have been told about it.

## upsert

Inserts the document, or replaces the stored document with the same primary key. The whole
document is replaced: a field the new one does not have is gone afterwards.

```ts
await tasks.upsert({
  id: 1,
  project_id: 1,
  archived: false,
  updated_at: Date.now(),
  title: 'Write the docs',
  status: 'open',
  assignee: null,
  label_ids: [],
});

// Replaces task 1: `meta`, if it had one, is removed.
await tasks.upsert({ ...task, title: 'Write better docs' });
```

A document without its primary key is rejected before anything is written. Use `upsert` for a
whole document, such as one that just came from a server; to change part of one, use
[`patch`](#patch) or [`update`](#update), which do not undo a change made to the other fields in
the meantime.

### Only newer versions: `ifNewer`

A server event can arrive after a newer copy of the same document, from a reconnect or a fetch
that raced it. `ifNewer` names the field that orders versions; the stored document is replaced
only when its value is not greater than the incoming one:

```ts
await tasks.upsert({ ...task, updated_at: 200 }); // stored: 200

await tasks.upsert({ ...task, updated_at: 150, title: 'late' }, { ifNewer: 'updated_at' }); // false: kept 200
await tasks.upsert({ ...task, updated_at: 200, title: 'same' }, { ifNewer: 'updated_at' }); // true: equal is written
await tasks.upsert({ ...task, updated_at: 250, title: 'newer' }, { ifNewer: 'updated_at' }); // true
```

- The comparison runs in SQLite, in the statement that writes. Nothing is read first, so no other
  write can come in between.
- A document that is not stored yet is always inserted. A missing value on either side does not
  block the write.
- The field must hold one value: a scalar or a path such as `'meta.version'`, not an array. A
  field with a column is compared through it.
- Live queries hear only about documents that were written.

## bulkUpsert

`upsert` for many documents: one statement, reused for every document, in one transaction. This is
the fast way to store a page from a server.

```ts
const written = await tasks.bulkUpsert(page.tasks); // page.tasks.length

// With ifNewer: resolves to how many were not older than what was stored.
const fresh = await tasks.bulkUpsert(page.tasks, { ifNewer: 'updated_at' });
```

When a primary key appears twice in one call, the later document wins.

## insert

Inserts a document only when none with the same primary key is stored; a stored one is left as it
is. For records that must be created once, such as a job queued under a key derived from its
content, where a second request must not reset the first one's progress.

```ts
await jobs.insert({ id: 'send:42', status: 'pending', attempts: 0 }); // true
await jobs.insert({ id: 'send:42', status: 'pending', attempts: 0 }); // false: kept as it was
```

`bulkInsert(docs)` does the same for many, in one statement, and resolves to the keys it inserted,
in the order given. The keys missing from it were already stored. Of two documents with the same
key in one call, the first is inserted.

```ts
const inserted = new Set(await jobs.bulkInsert(newJobs));
const duplicates = newJobs.filter((job) => !inserted.has(job.id));
```

Live queries hear only about the documents inserted. Both run inside [`db.batch`](#batches) too.

## patch

Replaces the given top-level fields of one document and leaves the others as they are. It runs as
one `UPDATE` in SQL: the document is not read into JavaScript first.

```ts
await tasks.patch(1, { status: 'done', updated_at: Date.now() }); // true

// A nested object is replaced whole, not merged:
await tasks.patch(1, { assignee: { id: 7, name: 'Lan' } });

await tasks.patch(404, { status: 'done' }); // false: there is no task 404, nothing is created
```

- Fields set to `undefined` are ignored, and so is the primary key. To remove a field, use
  `update` with `$unset`.
- Two patches of different fields keep both changes, whatever order they commit in.

## update

A Mongo-style update of every document that matches a query:

| Operator | Does                                                                                |
| -------- | ----------------------------------------------------------------------------------- |
| `$set`   | Sets fields or dotted paths                                                         |
| `$unset` | Removes them                                                                        |
| `$inc`   | Adds to a number; a missing value counts as 0                                       |
| `$pull`  | Takes a value, or `{ $in: [...] }` of values, out of an array (numbers and strings) |

```ts
// Archive every finished task of project 1.
const archived = await tasks.update({ selector: { project_id: 1, status: 'done' } }, { $set: { archived: true } });

// A path into an object, and a counter, in one call.
await tasks.update({ selector: { 'assignee.id': 7 } }, { $set: { 'assignee.name': 'Lan' }, $inc: { 'meta.edits': 1 } });

// Drop a field from every task that has it.
await tasks.update({ selector: { meta: { $exists: true } } }, { $unset: { meta: '' } });

// Take labels 3 and 4 off every task that has them: one statement, through the multi index.
await tasks.update({ selector: { label_ids: { $in: [3, 4] } } }, { $pull: { label_ids: { $in: [3, 4] } } });

// Only the 10 oldest open tasks: sort and limit narrow the update like a find.
await tasks.update(
  { selector: { status: 'open' }, sort: [{ updated_at: 'asc' }], limit: 10 },
  { $set: { status: 'in_progress' } }
);
```

`update` resolves to the documents as they are after the change. Like `patch`, it runs in SQL, so
`$inc` from two places at once counts both. `$pull` keeps the order of what stays and takes every
copy of a value out; a document without the array, or with something else there, is left as it is.
Updating the primary key, `$pull` with another operator on the same field, or any other operator,
throws a `SqliveQueryError`.

## modify

For a change `patch` and `update` cannot express, such as adding to an array or deciding from the
current value: `modify` reads the document, passes it to a function, and writes what the function
returns.

```ts
// Add label 3 unless the task has it already.
await tasks.modify(1, (task) => {
  if (!task || task.label_ids.includes(3)) return undefined; // nothing to do
  task.label_ids.push(3); // a fresh copy: fine to change and return
  return task;
});

// Short form: `task && ...` returns null for a missing task, which also writes nothing.
await tasks.modify(1, (task) => task && { ...task, label_ids: task.label_ids.filter((id) => id !== 3) });

// Create it when missing: the function gets null.
const draft = await tasks.modify(99, (task) => task ?? { ...emptyTask, id: 99, title: 'Draft' });
```

What makes it safe: the document is written only if it is still the one the function saw. When
another write got there first, from this tab, another tab, or a call in the same tick, the
function runs again on the new document. Two `modify` calls on one document therefore both land,
one after the other.

- The function must be synchronous and free of side effects: it may run more than once.
- Return the document to store, or `undefined` / `null` to leave things as they are.
- The primary key cannot change.
- `modify` resolves to the stored document afterwards (or the current one when nothing was
  written), and is not available inside `db.batch`, whose writes are built before anything is read.

Reading with `get`, changing the result and writing it back with `upsert` looks the same but is
not: a write that lands between the `get` and the `upsert` is lost.

## remove

Removes one document by primary key. A key that is not stored is not an error.

```ts
await tasks.remove(1);
```

A removal also does what the relations into the collection ask for in their `onDelete`: see
[Relations: onDelete](/guide/schema#ondelete). It is part of the same transaction, unless the
relation defers it.

## removeByIds

Removes several documents by primary key, in one transaction. Missing keys are skipped.

```ts
await tasks.removeByIds([2, 3, 5]);
```

## removeWhere

Removes every document that matches a query. `sort`, `limit` and `skip` narrow it like a find
would; an empty query removes everything.

```ts
// Every archived task of project 1.
await tasks.removeWhere({ selector: { project_id: 1, archived: true } });

// Keep the 1000 most recent tasks: remove the rest.
await tasks.removeWhere({ sort: [{ updated_at: 'desc' }], skip: 1000 });
```

## Two writes to one document

Writes never run at the same time. They go through one connection, in the order they were called
(from another tab, in the order they reach the tab that holds the database). There is no revision
to pass and no conflict error. What two writes to one document leave behind depends on the calls:

| Writes                            | Result                                                    |
| --------------------------------- | --------------------------------------------------------- |
| Two `patch` of different fields   | Both kept: each one changes the stored row, in SQL        |
| Two `patch` of one field          | The later call wins                                       |
| `$inc` twice                      | Both counted                                              |
| `patch`, then `upsert`            | The upsert replaces the whole document, the patch with it |
| Two `modify`                      | Both kept: the second one runs on the first one's result  |
| An older `upsert` with `ifNewer`  | Skipped: the newer document stays                         |
| Read with `get`, change, `upsert` | Loses a write made in between: use `modify`               |

## Group commit

Calls issued while a transaction is in flight do not wait their turn one by one: they share the
next transaction. A burst of writes from a socket therefore costs a few commits, not one per
message, without any batching in the app. `maxOpsPerTransaction` on `createDatabase` caps how many
calls one transaction takes.

```ts
// One transaction, or a few, for all 300 events.
await Promise.all(events.map((event) => tasks.patch(event.task_id, { updated_at: event.at })));
```

Each call still succeeds or fails on its own. When a shared transaction fails, it is rolled back
and each of its calls runs again in a transaction of its own: the one that broke it is rejected,
the others commit.

## Batches

When several writes must commit together or not at all, use `db.batch`:

```ts
await db.batch((tx) => {
  tx.collection('comments').upsert(comment);
  tx.collection('tasks').patch(comment.task_id, { updated_at: comment.created_at });
});
```

The callback must be synchronous and must not await the writes: they are sent when it returns, and
the batch's own promise settles for all of them. Every write method but `modify` is available on
`tx.collection(...)`, and `tx.queue(...)` has `append`, `ack` and `clear` (see
[Queues](./queues#applying-and-acking-together)). Reads are not part of the transaction.

## Storage housekeeping

- `db.size()` gives the size of the database in bytes, after the writes queued so far.
- `db.compact()` gives the space of deleted rows back to the file system.

```ts
const { bytes, freeBytes } = await db.size();
// { bytes: 20_074_496, freeBytes: 4_096 }

const { collections } = await db.size({ collections: true });
// {
//   tasks: {
//     bytes: 16_416_768,
//     documents: 9_400_320,
//     indexes: {
//       idx_tasks_project_id_archived_updated_at_id: 761_856,
//       idx_tasks_project_id_archived_status_updated_at_id: 991_232,
//       tasks__label_ids: 729_088,
//       ...
//     },
//     search: { words: 1_363_968, substring: 1_273_856 },
//   },
//   comments: { bytes: 3_600_384, documents: 2_748_416, indexes: { ... }, search: { words: 516_096 } },
// }
```

- `bytes` counts every page of the database, free ones included. In WAL mode, the WAL file on disk
  comes on top until the next checkpoint.
- `freeBytes` is the space that deletes left behind. `db.compact()` gives it back, and `bytes` drops
  by that much.
- The total reads two numbers from the file header, so it is free to call often.
- `{ collections: true }` splits each collection into its parts, which add up to its `bytes`:
  - `documents`: the table that holds the documents.
  - `indexes`: each index by its SQLite name. `idx_<collection>_<fields>` is an index on columns
    (it ends with the primary key), `<collection>__<path>` is the table of an array index, and
    `primary key` is the index of a string primary key.
  - `search`: `words` and `substring`, the two kinds of search table.
- That split reads every page of the file, so on a large database it takes as long as a full scan.
  It needs SQLite's `dbstat` table. `node:sqlite` and sqlite-wasm have it; op-sqlite has it once
  the app adds `"sqliteFlags": "-DSQLITE_ENABLE_DBSTAT_VTAB=1"` to the `op-sqlite` section of its
  `package.json`. Without it, `collections` is left out.
- `db.close()` waits for queued writes, then closes the driver.
- `db.destroy()` closes the database and deletes its file.
