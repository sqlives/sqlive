# Writes

The examples on this page use the `tasks` collection from [Schema](./schema):

```ts
const tasks = db.collection('tasks');
```

| Method                                | Does                                             | Resolves to                 |
| ------------------------------------- | ------------------------------------------------ | --------------------------- |
| [`upsert(doc)`](#upsert)              | Inserts a document, or replaces it whole         | whether it was written      |
| [`bulkUpsert(docs)`](#bulkupsert)     | `upsert` for many documents, in one statement    | how many were written       |
| [`insert(doc)`](#insert)              | Inserts a document unless its key is stored      | whether it was inserted     |
| [`bulkInsert(docs)`](#insert)         | `insert` for many documents, in one statement    | the keys inserted           |
| [`patch(key, fields)`](#patch)        | Replaces some top-level fields of one document   | whether the document exists |
| [`update(query, ops)`](#update)       | `$set`, `$unset`, `$inc`, `$pull` on every match | the changed documents       |
| [`modify(key, fn)`](#modify)          | Reads one document, changes it in JS, writes it  | the stored document         |
| [`bulkModify(keys, fn)`](#bulkmodify) | `modify` for many documents, in one transaction  | the stored documents        |
| [`remove(key)`](#remove)              | Removes one document                             | nothing                     |
| [`removeByIds(keys)`](#removebyids)   | Removes several documents                        | nothing                     |
| [`removeWhere(query)`](#removewhere)  | Removes every match                              | nothing                     |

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
whole document, such as one just received or loaded; to change part of one, use
[`patch`](#patch) or [`update`](#update), which do not undo a change made to the other fields in
the meantime.

### Only newer versions: `ifNewer`

An older copy of a document can arrive after a newer one, when two sources of it race.
`ifNewer` names the field that orders versions; the stored document is replaced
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

### Only changes: `ifChanged`

Some data comes along with other data and is written every time it arrives, such as the author
embedded in each message of a feed. Written as is, every copy replaces the stored one and every
live query that shows it runs again, though nothing changed. With `ifChanged`, an existing document
is replaced only when the incoming one differs:

```ts
await users.upsert({ id: 'u1', name: 'Ann' }); // true
await users.upsert({ id: 'u1', name: 'Ann' }, { ifChanged: true }); // false: the same, nothing written
await users.upsert({ id: 'u1', name: 'Ann B.' }, { ifChanged: true }); // true
```

- The documents are compared as stored, as JSON, in SQLite, in the statement that writes. The same
  fields in another order count as a change: the write then happens, which is never wrong.
- A document that is not stored yet is always inserted.
- Live queries hear only about documents that were written, so a query that shows or populates
  the document does not run again for an equal one.
- With `ifNewer` too, a document is written only when both hold.

### Keeping fields the incoming document lacks: `keepFields`

Some fields are set apart from the rest of the document: a choice the user made, a draft, a
flag. When the whole document is written again from data that does not carry them, an `upsert`
removes them. `keepFields` names those fields: a field the incoming document does not have is
kept as stored.

Here `tasks` also declares `_draft: t.string().optional()`:

```ts
await tasks.patch(1, { _draft: 'Half a reply' });

// `task` has no `_draft`: kept.
await tasks.upsert(task, { keepFields: ['_draft'] });
(await tasks.get(1))?._draft; // 'Half a reply'

// Without the option, the document is replaced whole and `_draft` is gone.
await tasks.upsert(task);
```

A kept field can be indexed. Here `reminder_pending` is set on this device when a reminder is due,
and the index `['assignee_id', 'reminder_pending', 'remind_at']` finds an assignee's next one:

```ts
// The incoming copies lack the flag: each task keeps its own, and the index with it.
await tasks.bulkUpsert(page.tasks, { keepFields: ['reminder_pending'] });

await tasks.findOne({
  selector: { assignee_id: 7, reminder_pending: 1 },
  sort: [{ remind_at: 'asc' }],
});
```

- The incoming document wins when it has the field, even with `null`. When neither has it, the
  field stays absent.
- A document that is not stored yet is inserted as given.
- The fields are carried over in SQLite, in the statement that writes. Nothing is read first, so
  a `patch` of the field made just before is not lost.
- Only top-level fields. A field with a column, one an index reads included, keeps its column
  with it, so queries and indexes see the kept value. The primary key, and a field that a
  computed column or the search text reads, are refused, because their values come from
  JavaScript. The call throws before anything is written.
- Live queries hear about the document as stored, with the kept fields.
- With `ifChanged`, the stored document is compared with the incoming one plus the kept fields:
  an incoming copy that only lacks them counts as the same.

## bulkUpsert

`upsert` for many documents: one statement, reused for every document, in one transaction. This is
the fast way to store a page of documents.

```ts
const written = await tasks.bulkUpsert(page.tasks); // page.tasks.length

// With ifNewer: resolves to how many were not older than what was stored.
const fresh = await tasks.bulkUpsert(page.tasks, { ifNewer: 'updated_at' });

// With ifChanged: how many differed from what was stored.
const changed = await users.bulkUpsert(page.users, { ifChanged: true });

// With keepFields: every document keeps its own `_draft`.
await tasks.bulkUpsert(page.tasks, { keepFields: ['_draft'] });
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
function runs again on the new document, or on `null` if it was removed. Two `modify` calls on one document therefore both land,
one after the other.

- The function must be synchronous and free of side effects: it may run more than once.
- Return the document to store, or `undefined` / `null` to leave things as they are.
- The primary key cannot change.
- `modify` resolves to the stored document afterwards (or the current one when nothing was
  written), and is not available inside `db.batch`, whose writes are built before anything is read.

Reading with `get`, changing the result and writing it back with `upsert` looks the same but is
not: a write that lands between the `get` and the `upsert` is lost.

## bulkModify

`modify` for many documents: one read for all of them and one transaction. The function is called
once per document, with its key as the second argument, since a missing document comes in as `null`.
It is the way to merge a list of documents into what is stored:

```ts
const incoming = new Map(newTasks.map((task) => [task.id, task]));

await tasks.bulkModify([...incoming.keys()], (stored, id) => {
  const task = incoming.get(id)!;
  if (!stored) return task; // not stored yet: inserted
  if (stored.updated_at >= task.updated_at) return undefined; // left as it is
  return { ...stored, ...task };
});
```

The rules of `modify` hold for each document. When another write got to some of them first, the
others are stored, and the function runs again on those alone, in a transaction of their own. So:

- The documents commit together as long as nothing else writes to them meanwhile. When they must
  commit together or not at all, use [`db.batch`](#batches).
- An error the function throws on its first run stores nothing.
- It resolves to the stored documents, one per key in the order given, with `null` for a key that is
  not stored. A key given twice is modified once.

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

| Writes                                                    | Result                                                    |
| --------------------------------------------------------- | --------------------------------------------------------- |
| Two `patch` of different fields                           | Both kept: each one changes the stored row, in SQL        |
| Two `patch` of one field                                  | The later call wins                                       |
| `$inc` twice                                              | Both counted                                              |
| `patch`, then `upsert`                                    | The upsert replaces the whole document, the patch with it |
| `patch`, then `upsert` with `keepFields` naming the field | The patched field stays when the upsert lacks it          |
| Two `modify`                                              | Both kept: the second one runs on the first one's result  |
| An older `upsert` with `ifNewer`                          | Skipped: the newer document stays                         |
| Read with `get`, change, `upsert`                         | Loses a write made in between: use `modify`               |

## Group commit

Calls issued while a transaction is in flight do not wait their turn one by one: they share the
next transaction. A burst of writes therefore costs a few commits, not one per write,
without any batching in the app. `maxOpsPerTransaction` on `createDatabase` caps how many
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
the batch's own promise settles for all of them. Every write method but `modify` and `bulkModify` is available on
`tx.collection(...)`, and `tx.queue(...)` has `append`, `ack` and `clear` (see
[Queues](./queues#applying-and-acking-together)). Reads are not part of the transaction.

## Storage housekeeping

- `db.size()` gives the size of the database in bytes, after the writes queued so far.
- `db.compact()` gives the space of deleted rows back to the file system, in one go or a step at a
  time, and `autoCompact` does it in the background (see
  [Free pages and compact](#free-pages-and-compact)).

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

### Free pages and compact

Deleting rows never shrinks the file. SQLite keeps the pages it frees in a list and fills them
before it grows the file again. So space that writes will need again soon costs nothing to keep:
giving it back means moving pages now and growing the file later. What is worth giving back is space
that will not be written again: a large delete after which the data stays smaller.

`db.compact()` gives free pages back, after the writes queued so far:

```ts
await db.compact(); // everything, in one transaction
await db.compact({ stepBytes: 1 << 20 }); // 1 MB per transaction
await db.compact({ stepBytes: 1 << 20, keepFreeBytes: 64 << 20 }); // and leave 64 MB free
```

- Without `stepBytes`, all free pages go in one transaction, and the database answers nothing else
  until it is done: in a browser, about half a second per 8 MB, so seconds after deleting hundreds
  of MB. Fine in a script, a test, or behind a progress screen.
- With `stepBytes`, each step is one transaction, with a turn of the event loop between steps, so
  reads, live queries and writes go in between. 1 MB is about 150 ms in a browser. It takes about
  as long in total, and the promise settles when the last step is done.
- `keepFreeBytes` leaves that many bytes of free pages, rounded down to whole pages, for the writes
  to come. Already at or under it, `compact()` does nothing. Default 0.
- After the last step, the WAL is truncated, so the file on disk shrinks.
- It needs incremental auto-vacuum, which SQLive sets on a database it creates. On a file that had
  tables before SQLive opened it, no page is freed.
- If the database closes meanwhile, `compact()` stops after the current step and resolves.

### autoCompact

`autoCompact` runs the stepped `compact()` in the background, when enough pages are free:

```ts
const db = await createDatabase({ driver, collections, autoCompact: true });
// the defaults spelled out:
// autoCompact: { minFreeBytes: 8 << 20, keepFreeBytes: 0, stepBytes: 1 << 20, delayMs: 2000 }
```

- After a commit, it waits `delayMs` (2 s), then reads the free pages from the file header.
- Below `minFreeBytes` (8 MB) it does nothing. Otherwise it frees `stepBytes` (1 MB) per step until
  only `keepFreeBytes` (0) are free, then truncates the WAL.
- `keepFreeBytes` must be below `minFreeBytes`; `createDatabase` throws otherwise.
- Deferred `onDelete` work goes first: a step does not start while it runs, and compaction looks
  again once it is done. It also looks when the database opens.
- A `compact()` call waits for the step running, and autoCompact does not start while one runs.
- On a file that had tables before SQLive opened it, it warns once and stays off.
- `db.stats.compactSteps` counts the steps, of `compact()` and autoCompact alike.

### Which to use

It depends on whether the space comes back.

- **Data that grows and is pruned in cycles** (keep the newest N, delete the oldest when there are
  N + 10%): each prune frees space that the next writes fill again. Giving it back each time only
  moves pages around. Either leave `autoCompact` off, or set `minFreeBytes` well above what one
  prune frees (twice that, say) and `keepFreeBytes` to about what one prune frees. Then a normal
  prune never starts it, and an unusual delete gives back only what is over a prune's worth.
- **A large delete the data will not grow back from** (an account signed out, a workspace left, a
  lower limit on what is kept): call `db.compact({ stepBytes })` right after it. `keepFreeBytes`
  can still leave room for the next prune.
- **Data that only shrinks now and then, with no pattern to it:** `autoCompact: true`.

Measure what a prune frees with `db.size()` before and after it: `freeBytes` grows by that much.
