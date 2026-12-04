# Queues

A queue keeps records in the order they arrived until something acks them. It is for work that
must survive the app closing: events from a socket still to be applied, writes still to be sent
to a server. A record that was being handled when the app died is still at the head of the queue
the next time it opens.

```ts
const db = await createDatabase({ driver, collections: { tasks }, queues: true });
const events = db.queue('events');

await events.append([{ payload: JSON.stringify(event) }]);

const records = await events.peek(100);
await db.batch((tx) => {
  tx.collection('tasks').bulkUpsert(records.map((r) => JSON.parse(r.payload).task));
  tx.queue('events').ack(records.map((r) => r.seq));
});
```

A collection can hold such records too, but a queue is built for it: seqs come from SQLite and
are never handed out twice, the payload is stored as it is instead of inside a JSON document, and
a write to a queue wakes no live query.

| Method                            | Does                                            | Resolves to          |
| --------------------------------- | ----------------------------------------------- | -------------------- |
| [`append(items)`](#append)        | Adds records at the tail, in one transaction    | their seqs, in order |
| [`peek(limit, { after })`](#peek) | Reads the oldest records; they stay until acked | `{ seq, payload }[]` |
| [`ack(seqs)`](#ack)               | Removes records by seq                          | nothing              |
| [`clear()`](#clear)               | Removes every record of the queue               | nothing              |
| [`size()`](#counting)             | How many records                                | a number             |
| [`bytes()`](#counting)            | The bytes of every payload                      | a number             |

## Turning queues on

`queues: true` on `createDatabase` creates the table every queue of the database lives in. A
queue needs no declaring: `db.queue(name)` with any name is a queue, empty until something is
appended. Without the option, `db.queue()` throws and the file gets no queue table.

Where the queues live is up to the app:

- **Next to the collections** (`collections: { ... }, queues: true`): applying records and acking
  them can be [one transaction](#applying-and-acking-together).
- **In a file of their own** (`collections: {}, queues: true`): SQLite runs one write at a time
  per file, so a queue in the same file as the data waits behind every long write to it (a large
  `bulkUpsert`, a `compact`). In its own file, appending never waits for the data, and on the web
  it runs in a worker of its own.

```ts
const queueDb = await createDatabase({
  driver: webDriver({ worker: () => new Worker(queueWorkerUrl, { type: 'module' }), fileName: 'queue.sqlite3' }),
  collections: {},
  queues: true,
});
```

## append

Adds records at the tail of the queue, in one transaction, and resolves to the seq of each one in
the order given.

```ts
const seqs = await events.append([{ payload: '{"type":"message","id":1}' }, { payload: '{"type":"typing"}' }]);
// [17, 18]
```

- `payload` is a string, or a `Uint8Array` for bytes. It is stored and read back as it is: JSON
  is the app's to encode and decode.
- Appends issued together share a transaction like any other write (see
  [group commit](./writes#group-commit)).

For a typed payload, pass the type to `db.queue`:

```ts
const blobs = db.queue<Uint8Array>('uploads');
```

## peek

Reads the oldest records, oldest first, up to `limit`. Reading removes nothing: a record stays at
the head until it is acked, so peeking twice returns the same records.

```ts
const records = await events.peek(500);
// [{ seq: 17, payload: '{"type":"message","id":1}' }, { seq: 18, payload: '{"type":"typing"}' }]
```

A consumer that still holds records it read, because handling them is still under way, reads on
behind them with `after`:

```ts
const next = await events.peek(500, { after: records[records.length - 1].seq });
```

## ack

Removes records by seq, in one transaction. A seq of another queue, or one already acked, is
ignored; any number of seqs fits in one call.

```ts
await events.ack(records.map((r) => r.seq));
```

Records can be acked in any order. A record left unacked stays where it is and comes first in the
next `peek`.

## clear

Removes every record of the queue. Seqs go on counting from where they were.

```ts
await events.clear();
await db.compact(); // to give the space back
```

## Counting

```ts
await events.size(); // 1200
await events.bytes(); // 1_843_200
```

- `size` counts the queue's entries in an index, without reading a payload.
- `bytes` adds up the length of every payload (UTF-8 bytes for text), so it reads them all.

## A queue per group

Records that belong to different groups (accounts, rooms, albums) go in a queue per group,
named after it. A queue costs nothing to create, and nothing while it is empty.

```ts
const eventsOf = (accountId: number) => db.queue(`events:${accountId}`);

await eventsOf(event.account_id).append([{ payload: JSON.stringify(event) }]);
await eventsOf(42).size(); // how many events account 42 still has to apply
```

What separate queues give:

- **Each group's backlog is its own size**, read from the index of that queue alone.
- **A group can run ahead of the others.** A consumer may drain the group on screen first and
  leave the rest for later; with one queue for every group, the records of the others would sit
  in front of it.
- **A group can be dropped on its own**, with `clear()`.

Order is kept within a queue, not across queues: two records of different groups have no order
the queues remember beyond their seqs (see [Seqs](#seqs)).

## Listing queues

After a restart, a consumer finds the queues it left records in:

```ts
await db.queueNames();
// ['events:42', 'events:7', 'uploads']

await db.queueStats();
// {
//   'events:42': { size: 900, oldestSeq: 1041, newestSeq: 2300 },
//   'events:7': { size: 300, oldestSeq: 988, newestSeq: 2299 },
//   uploads: { size: 2, oldestSeq: 2301, newestSeq: 2302 },
// }
```

- Both list the queues that hold at least one record, by name. A queue whose records were all
  acked, or that was cleared, is not listed.
- **`queueNames` is instant**: it jumps from one name to the next in the index, a lookup per
  queue, however many records they hold.
- **`queueStats` counts.** `oldestSeq` and `newestSeq` are lookups too, but `size` reads every
  record's index entry, so it takes longer the more records there are:

| Records in all queues | `queueNames` | `queueStats` |
| --------------------- | ------------ | ------------ |
| 10,000                | 0.02 ms      | 0.3 ms       |
| 100,000               | 0.02 ms      | 3 ms         |
| 1,000,000             | 0.04 ms      | 30 ms        |

Measured on Node, on a laptop, with up to 20 queues and most records in one of them. Call
`queueStats` when starting up, not in a loop. A consumer that needs the sizes while it runs keeps
them itself: it knows what it appended and acked.

`oldestSeq` says which queue has waited longest: seqs are shared by the queues of a database, so
the queue with the smallest `oldestSeq` holds the oldest record.

## Applying and acking together

Inside `db.batch`, `tx.queue(name)` has `append`, `ack` and `clear`, and they commit with the
writes to collections, all or nothing:

```ts
const records = await events.peek(100);
await db.batch((tx) => {
  tx.collection('tasks').bulkUpsert(records.map((r) => JSON.parse(r.payload).task));
  tx.queue('events').ack(records.map((r) => r.seq));
});
```

If the app dies before the batch commits, neither the tasks nor the ack are written, and the same
records are read again. Once it commits, both are. This needs the queue in the same database as
the collections.

With the queue in a file of its own, the ack is a second transaction after the first, so a crash
between the two applies the same records again on the next start. Records are then delivered at
least once, and handling one twice must leave the same result: an upsert with
[`ifNewer`](./writes#only-newer-versions-ifnewer) instead of a counter incremented by hand.

## Seqs

- Seqs increase in the order records were appended, and a seq is never handed out twice: not
  after its record was acked, not after the queue was cleared or the whole table emptied, not
  after the file was closed and opened again. SQLite keeps the largest seq ever given
  (`AUTOINCREMENT`).
- The queues of a database share one seq: they increase within each queue and are unique across
  them.
- Several connections may append to one file, such as tabs sharing a database: each record still
  gets a seq of its own, since SQLite hands them out inside the write.

## What a queue does not do

A queue stores records and hands them out. Running them is the consumer's job:

- **No leases.** Nothing marks a record as taken. One consumer per queue reads and acks; a second
  one would read the same records.
- **No retries or dead letters.** A record that fails stays at the head until the consumer acks
  it or moves it elsewhere (append it to another queue and ack it in the same batch).
- **No notification.** A queue has no live query. The code that appends knows a record arrived
  and can wake the consumer; otherwise the consumer polls with `peek`.

## Storage

Every queue of a database lives in one table, `_sqlive_queue`, with one index, on the queue name,
which serves reading in seq order, `size`, and listing the queues. Acked records leave free pages behind like any delete: after a large
backlog has drained, `db.compact()` gives the space back (see
[storage housekeeping](./writes#storage-housekeeping)).
