import { useCallback, useEffect, useMemo, useRef, useSyncExternalStore } from 'react';
import type { Query, WindowMode } from '@sqlive/core';
import { TASK_POPULATE, TASK_SORT } from '../data';
import type { TaskRow } from '../data';
import { metrics } from '../metrics';
import type { Simulator } from '../sim';
import type { LiveQueryOptions } from './useLiveQuery';

export type { WindowMode };

/** How long scrolling has to settle before the live query moves to the new range. */
export const RANGE_DEBOUNCE_MS = 200;

/**
 * The task list's window: `collection.window` behind `useSyncExternalStore`, its rows with their
 * assignee, milestone and labels attached. This is the hook an app writes for itself; everything
 * else here is the bench measuring it.
 */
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
  const resetKey = JSON.stringify([baseSelector, pageSize, mode]);
  const { throttleMs, verify } = live;
  const win = useMemo(
    () =>
      sim.tasks.window(
        { selector: JSON.parse(resetKey)[0], sort: TASK_SORT },
        { pageSize, mode, throttleMs, verify, populate: TASK_POPULATE }
      ),
    [sim, resetKey, pageSize, mode, throttleMs, verify]
  );
  const state = useSyncExternalStore(win.subscribe, win.getSnapshot);

  // Measurements: the time from a subscription or a move to its first answer, and every emission.
  const callbacks = useRef(live);
  callbacks.current = live;
  const movedAt = useRef(0);
  useEffect(() => {
    movedAt.current = performance.now();
    let answered: Query | undefined;
    return win.subscribe((next) => {
      if (next.status !== 'ready') return;
      if (next.query !== answered) {
        const ms = performance.now() - movedAt.current;
        callbacks.current.onFirstResult?.(ms);
        if (answered) metrics.lastLoadMore.task = { ms, limit: next.query.limit! };
        answered = next.query;
      }
      callbacks.current.onEmit?.(next.rows, JSON.stringify(next.query));
    });
  }, [win]);

  const moveTo = useCallback(
    (start: number, stop: number) => {
      movedAt.current = performance.now();
      return win.moveTo(start, stop);
    },
    [win]
  );
  const getTask = useCallback((index: number): TaskRow | undefined => state.rows[index - state.offset], [state]);

  return {
    query: state.query,
    win: state.range,
    error: state.error === undefined ? undefined : String((state.error as Error)?.message || state.error),
    loading: state.status === 'loading',
    hasMore: state.hasMore,
    rowCount: state.rowCount,
    getTask,
    tasks: state.rows,
    moveTo,
    resetKey,
  };
}
