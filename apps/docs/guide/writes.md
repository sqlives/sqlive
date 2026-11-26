# Writes

```ts
const tasks = db.collection('tasks');

await tasks.upsert(doc); // insert or replace
await tasks.bulkUpsert(docs); // many at once
await tasks.patch(1, { status: 'done' }); // merge fields into one document; false if it is missing
await tasks.update({ selector: { status: 'open' } }, { $set: { archived: true } }); // returns the changed documents
await tasks.remove(1);
await tasks.removeByIds([2, 3]);
await tasks.removeWhere({ selector: { archived: true } });
```

`update` takes `$set`, `$unset` and `$inc`.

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
