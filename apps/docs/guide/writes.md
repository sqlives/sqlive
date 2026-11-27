# Writes

```ts
const tasks = db.collection('tasks');

await tasks.upsert(doc); // insert or replace
await tasks.bulkUpsert(docs); // many at once
await tasks.patch(1, { status: 'done' }); // merge fields into one document; false if it is missing
await tasks.update({ selector: { status: 'open' } }, { $set: { archived: true } }); // returns the changed documents
await tasks.modify(1, (task) => task && { ...task, label_ids: [...task.label_ids, 3] }); // read, change, write
await tasks.remove(1);
await tasks.removeByIds([2, 3]);
await tasks.removeWhere({ selector: { archived: true } });
```

`update` takes `$set`, `$unset` and `$inc`.

## Two writes to one document

Writes never run at the same time: they go through one connection, in the order they were called
(from another tab, in the order they reach the tab that holds the database). There is no revision
to pass and no conflict error. What two writes to one document leave behind depends on the call:

| Writes                            | Result                                                    |
| --------------------------------- | --------------------------------------------------------- |
| Two `patch` of different fields   | Both kept: each one changes the stored row, in SQL        |
| Two `patch` of one field          | The later call wins                                       |
| `$inc` twice                      | Both counted                                              |
| `patch`, then `upsert`            | The upsert replaces the whole document, the patch with it |
| Read with `get`, change, `upsert` | Loses a write made in between: use `modify`               |

So change part of a document with `patch` or `update`, and keep `upsert` for a whole document,
such as one that just came from a server.

### modify

For a change `patch` and `update` cannot say, like adding to an array, `modify` reads the
document, passes it to a function, and writes what the function returns:

```ts
const task = await tasks.modify(id, (task) => {
  if (!task) return undefined; // missing: leave it so
  task.label_ids.push(3); // a fresh copy, fine to change
  return task;
});
```

The document is written only if it is still the one the function saw. When another write got
there first, from this tab or another, the function runs again on the new document, so it must be
synchronous and must not have side effects. Returning `undefined` or `null` writes nothing; given `null` (no document yet), the
function may return a new one to create it. `modify` resolves to the stored document, and is
not available in `db.batch`.

### Newer versions only

A server event can arrive after a newer copy of the same document, from a reconnect or a fetch.
`ifNewer` names the field that orders versions, and the stored document is replaced only when its
value is not greater:

```ts
await tasks.upsert(task, { ifNewer: 'updated_at' }); // false when the stored one is newer
await tasks.bulkUpsert(page, { ifNewer: 'updated_at' }); // how many were written
```

The comparison runs in SQLite, in the statement that writes, so nothing is read first and no
other write can come in between. Equal values are written; a document missing the field on either
side is written too. The field must hold one value, not an array; a field with a column is
compared through it.

## Group commit

Every write call returns once its transaction has committed. Calls issued while a transaction is
in flight do not wait their turn one by one: they share the next transaction. A burst of writes
from a socket therefore costs a few commits, not one per message, without any batching in the
app. `maxOpsPerTransaction` on `createDatabase` caps how many calls one transaction takes.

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
the batch's own promise settles for all of them. Reads are not part of the transaction.

## Storage housekeeping

- `db.compact()` gives the space of deleted rows back to the file system.
- `db.close()` waits for queued writes, then closes the driver.
- `db.destroy()` closes the database and deletes its file.
