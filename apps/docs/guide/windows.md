# Long lists

A [live query](./live-queries) with `limit: 50` shows the top of a list. For a virtualised list
that the user can scroll through thousands of rows, use a window: it keeps only the rows on screen
live, and moves with the scroller.

```ts
const win = db
  .collection('tasks')
  .window({ selector: { project_id: 1 }, sort: [{ updated_at: 'desc' }] }, { pageSize: 50 });

const stop = win.subscribe(({ rows, offset, rowCount }) => render(rows, offset, rowCount));

// when scrolling settles, with the first and last visible indexes:
win.moveTo(firstVisibleIndex, lastVisibleIndex);
```

| Member                                         | Does                                                                  |
| ---------------------------------------------- | --------------------------------------------------------------------- |
| [`collection.window(query, options)`](#window) | Creates a window. Nothing runs yet                                    |
| [`subscribe(listener, onError)`](#subscribe)   | Starts it at the top, and calls `listener` with every [state](#state) |
| [`getSnapshot()`](#getsnapshot)                | The current state                                                     |
| [`moveTo(start, stop)`](#moveto)               | Moves the window to the rows the scroller shows                       |

## window

Creates a window over a sorted query. The query needs a `sort`, since the window pages by cursor,
and must not set `limit`, `skip`, `startAfter` or `startAt`: the window sets those itself.

```ts
const win = tasks.window(
  { selector: { project_id: 1, archived: false }, sort: [{ updated_at: 'desc' }] },
  { pageSize: 50, mode: 'range', throttleMs: 16 }
);
```

| Option     | Default | What                                                                                |
| ---------- | ------- | ----------------------------------------------------------------------------------- |
| `pageSize` |         | Rows per page: the unit the window moves by                                         |
| `mode`     | `range` | [`range` or `grow`](#modes)                                                         |
| others     |         | Every [live query option](./live-queries#options): `throttleMs`, `buffer`, `verify` |

Pick a `pageSize` around one screen of rows: the window keeps the pages that hold the visible rows
live, so a smaller page means less work per write.

## subscribe

Starts the window at the top of the list on the first subscriber, and calls `listener` with every
new [state](#state): a move (`loading`), its answer (`ready`), and each change after it. Returns the
function that unsubscribes; when the last subscriber leaves, the window stops.

```ts
const stop = win.subscribe(
  (state) => {
    if (state.status === 'error') return showError(state.error);
    render(state.rows, state.offset, state.rowCount);
  },
  (err) => console.error(err)
);
```

## getSnapshot

The current state, the same object until something changes. With `subscribe`, it makes a React hook
(both are bound):

```ts
const state = useSyncExternalStore(win.subscribe, win.getSnapshot);
```

See [UI frameworks](./frameworks#react) for a whole `useWindow` hook.

## moveTo

Moves the window to cover rows `start` to `stop`, inclusive: the visible range a virtualised list
reports. The window covers the whole pages that hold them.

```ts
// With @tanstack/react-virtual, once scrolling settles:
const items = virtualizer.getVirtualItems();
if (items.length) win.moveTo(items[0].index, items[items.length - 1].index);
```

- In `range` mode, call it once scrolling settles (debounce it): each move points the live query at
  new pages.
- A jump to pages never loaded reads them once, to learn where the window starts.
- It resolves once the move is decided. The rows arrive through `subscribe`, and until they do the
  state keeps the previous `rows` with `status: 'loading'`, so the list does not flash empty.

## State

| Field      | What                                                                                                  |
| ---------- | ----------------------------------------------------------------------------------------------------- |
| `rows`     | The rows of the window: `rows[i]` is row `offset + i` of the list                                     |
| `offset`   | Index of `rows[0]` in the whole list                                                                  |
| `rowCount` | How long the scroller should make the list. In `range` mode, the furthest row seen; exact at the end  |
| `hasMore`  | More rows exist after the window                                                                      |
| `status`   | `loading` until the current range has answered (the previous `rows` stay meanwhile), `ready`, `error` |
| `error`    | What went wrong, with `status: 'error'`                                                               |
| `range`    | The pages covered (`firstPage`, `pageCount`) and the cursor the live query starts at                  |
| `query`    | The live query of the current range, for debugging                                                    |

A virtualised list renders `rowCount` rows, fills those from `offset` to `offset + rows.length - 1`
with `rows`, and shows placeholders for the rest.

## Modes

### range

The default. Only the pages around what is visible are live, and they are fetched by cursor, not by
offset: page 500 costs what page 1 does.

Once the list is scrolled away from the top, the window pins its head to the row that was first at
that moment. New rows arriving at the top then do not shift the rows the user is reading; scrolling
back to the top follows the live head again.

`rowCount` is the furthest row seen so far, so the scrollbar keeps its length while the window
moves, and becomes exact once the window reaches the end of the list.

```ts
tasks.window(query, { pageSize: 50 }); // mode: 'range'
```

### grow

One live query from the top whose limit grows as the user scrolls down. Simpler, and fine for a
list that is read from the top and rarely gets long; page N costs N pages of rows, in the query
and in the live result. `rowCount` is the number of rows loaded.

```ts
db.collection('comments').window(
  { selector: { task_id: 1 }, sort: [{ created_at: 'asc' }] },
  { pageSize: 30, mode: 'grow' }
);
```
