# Long lists

A live query with `limit: 50` shows the top of a list. For a virtualised list that the user can
scroll through thousands of rows, use a window: it keeps only the rows on screen live, and moves
with the scroller.

```ts
const win = db
  .collection('tasks')
  .window({ selector: { project_id: 1 }, sort: [{ updated_at: 'desc' }] }, { pageSize: 50 });

const stop = win.subscribe(({ rows, offset, rowCount, hasMore, status }) => {
  // rows[i] is row offset + i of the list
  render(rows, offset, rowCount);
});

// when scrolling settles, with the first and last visible indexes:
win.moveTo(firstVisibleIndex, lastVisibleIndex);
```

## Modes

**`range` (default).** Only the pages around what is visible are live, and they are fetched by
cursor, not by offset: page 500 costs what page 1 does. New rows at the top of the list do not
shift a list scrolled away from it.

**`grow`.** One live query whose limit grows as the user scrolls down. Simpler, and fine for lists
that are read from the top and rarely get long.

## State

| Field      | What                                                                                                     |
| ---------- | -------------------------------------------------------------------------------------------------------- |
| `rows`     | The rows of the window                                                                                   |
| `offset`   | Index of `rows[0]` in the whole list                                                                     |
| `rowCount` | How long the scroller should make the list. In `range` mode, the furthest row seen, exact at the end     |
| `hasMore`  | More rows exist after the window                                                                         |
| `status`   | `loading` until the current range has answered (the previous `rows` stay meanwhile), `ready`, or `error` |

Window options also take every [live query option](./live-queries#options).
