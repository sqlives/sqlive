import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { Query } from '@sqlive/core';
import { TASK_SORT } from './data';
import type { Task } from './data';
import { metrics } from './metrics';
import type { Simulator } from './sim';
import { LiveQueryOptions, useLiveQuery } from './useLiveQuery';

/**
 * - `grow`: one live query from the top whose LIMIT grows as the list scrolls (what this app did
 *   before). Page N costs N pages of rows, in the query and in the live result.
 * - `range`: the virtualizer reports the rows on screen, they become pages, and the live query
 *   covers only those pages: it starts after the cursor of the last task of the page before, LIMIT
 *   pages × size + 1. Page 500 costs what page 1 does. Once scrolled away from the top the head of
 *   the list is pinned to the task that was newest then, so new activity does not shift the rows
 *   being read.
 */
export type WindowMode = 'grow' | 'range';

type Window = {
  firstPage: number;
  pageCount: number;
  /** Where the window starts: the sort values and key of a task, and whether that task is included. */
  after?: { inclusive: boolean; cursor: unknown[] };
};

const sameWindow = (a: Window, b: Window) =>
  a.firstPage === b.firstPage &&
  a.pageCount === b.pageCount &&
  a.after?.inclusive === b.after?.inclusive &&
  JSON.stringify(a.after?.cursor) === JSON.stringify(b.after?.cursor);

/** How long scrolling has to settle before the live query moves to the new range. */
export const RANGE_DEBOUNCE_MS = 200;

export function useTaskWindow({
  sim,
  baseSelector,
  pageSize,
  mode,
  live,
}: {
  sim: Simulator;
  baseSelector: any;
  pageSize: number;
  mode: WindowMode;
  live: LiveQueryOptions;
}) {
  const initial: Window = { firstPage: 0, pageCount: 1 };
  const [win, setWin] = useState<Window>(initial);
  // Per page, the cursor of its last task: where the next page starts. Kept across moves.
  const pageEnds = useRef<unknown[][]>([]);
  const newestKey = useRef<unknown[]>();
  const pinnedHead = useRef<unknown[]>();
  const cursorOf = useCallback((task: Task | undefined) => task && sim.tasks.cursorOf(task, TASK_SORT), [sim]);
  const [loadedCount, setLoadedCount] = useState(0);
  const generation = useRef(0);
  const resetKey = JSON.stringify([baseSelector, pageSize, mode]);

  useEffect(() => {
    generation.current++;
    pageEnds.current = [];
    newestKey.current = undefined;
    pinnedHead.current = undefined;
    setLoadedCount(0);
    setWin(initial);
  }, [resetKey]);

  // Which window each query was for: an emission is read against its own query's window, not
  // whichever one is current by the time it arrives.
  const windowOf = useRef(new Map<string, Window>());
  const query = useMemo<Query>(() => {
    const q: Query<Task> = { selector: baseSelector, sort: TASK_SORT, limit: win.pageCount * pageSize + 1 };
    if (win.after) q[win.after.inclusive ? 'startAt' : 'startAfter'] = win.after.cursor;
    if (windowOf.current.size > 50) windowOf.current.clear();
    windowOf.current.set(JSON.stringify(q), win);
    return q;
  }, [baseSelector, win, pageSize]);

  const isInitial = win.firstPage === 0 && win.pageCount === 1 && !win.after;
  const { docs, error, loading } = useLiveQuery<Task>(sim.tasks, query, {
    ...live,
    onFirstResult: (ms) => {
      live.onFirstResult?.(ms);
      // A scroll that moved the window: what re-pointing the live query costs.
      if (!isInitial) metrics.lastLoadMore.task = { ms, limit: query.limit! };
    },
    onEmit: (result, key) => {
      const rows = result as Task[];
      const w = windowOf.current.get(key);
      if (!w) return;
      const size = pageSize;
      if (w.firstPage === 0 && !w.after) newestKey.current = cursorOf(rows[0]);
      for (let i = 0; i < w.pageCount; i++) {
        const last = rows[(i + 1) * size - 1];
        if (last) pageEnds.current[w.firstPage + i] = cursorOf(last)!;
      }
      live.onEmit?.(rows.slice(0, w.pageCount * size), key);
    },
  });

  const shown = docs.length > win.pageCount * pageSize ? docs.slice(0, win.pageCount * pageSize) : docs;
  const hasMore = docs.length > win.pageCount * pageSize;
  const offset = win.firstPage * pageSize;

  useEffect(() => {
    if (!loading) setLoadedCount((n) => Math.max(n, offset + shown.length));
  }, [loading, offset, shown.length]);

  const byIndex = useMemo(() => {
    const map = new Map<number, Task>();
    shown.forEach((task, i) => map.set(offset + i, task));
    return map;
  }, [shown, offset]);

  /** Moves the window to cover rows `start`–`stop`. */
  const moveTo = useCallback(
    async (start: number, stop: number) => {
      const gen = generation.current;
      const firstPage = Math.floor(start / pageSize);
      const lastPage = Math.floor(stop / pageSize);
      if (mode === 'grow') {
        setWin((w) => (lastPage + 1 > w.pageCount ? { firstPage: 0, pageCount: lastPage + 1 } : w));
        return;
      }
      let next: Window;
      if (start === 0) {
        // Back at the top: follow the live head again.
        pinnedHead.current = undefined;
        next = { firstPage: 0, pageCount: lastPage + 1 };
      } else {
        pinnedHead.current ??= newestKey.current;
        let after: Window['after'];
        if (firstPage === 0) {
          after = pinnedHead.current ? { inclusive: true, cursor: pinnedHead.current } : undefined;
        } else {
          if (pageEnds.current[firstPage - 1] === undefined) {
            // Jumped past pages never loaded (a drag on the scrollbar): read them once to find where
            // the window starts, from the last page whose end is known.
            let known = firstPage - 1;
            while (known >= 0 && pageEnds.current[known] === undefined) known--;
            const from: Query<Task> =
              known >= 0
                ? { startAfter: pageEnds.current[known] }
                : pinnedHead.current
                  ? { startAt: pinnedHead.current }
                  : {};
            const rows = await sim.tasks.find({
              ...from,
              selector: baseSelector,
              sort: TASK_SORT,
              limit: (firstPage - 1 - known) * pageSize,
            });
            if (gen !== generation.current) return;
            for (let p = known + 1; p < firstPage; p++) {
              const last = rows[(p - known) * pageSize - 1];
              if (last) pageEnds.current[p] = cursorOf(last)!;
            }
          }
          const key = pageEnds.current[firstPage - 1];
          // Past the end of the list: keep the window where it is.
          if (key === undefined) return;
          after = { inclusive: false, cursor: key };
        }
        next = { firstPage, pageCount: lastPage - firstPage + 1, after };
      }
      setWin((w) => (sameWindow(w, next) ? w : next));
    },
    [mode, pageSize, sim, baseSelector, cursorOf]
  );

  return {
    query,
    win,
    error,
    loading,
    hasMore,
    /** Rows the list can show: everything seen so far in `range` (the scrollbar keeps its length). */
    rowCount: mode === 'grow' ? shown.length : loadedCount,
    getTask: (index: number) => byIndex.get(index),
    tasks: shown,
    moveTo,
    resetKey,
  };
}
