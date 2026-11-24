/**
 * Mutable counters written from hot paths (writes, observers, React Profiler) and read by the
 * metrics panel on a timer. Kept out of React state on purpose: setting state per event would turn
 * the measurement into part of the load.
 */
export class Samples {
  private buf: number[] = [];
  push(value: number) {
    this.buf.push(value);
    if (this.buf.length > 5000) this.buf.splice(0, 2500);
  }
  /** Returns and clears what was collected since the last call. */
  drain(): number[] {
    const out = this.buf;
    this.buf = [];
    return out;
  }
}

export const percentile = (values: number[], p: number): number => {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))];
};

export const average = (values: number[]) => (values.length ? values.reduce((a, b) => a + b, 0) / values.length : 0);

export const metrics = {
  eventsIssued: 0,
  writeErrors: 0,
  inflight: 0,
  /** Write call → its promise resolved (i.e. committed). */
  writeLatency: new Samples(),
  /** Oldest write not yet seen by the task list → the list observer firing. */
  emitLatency: new Samples(),
  /** Same start → React committed the task list re-render. */
  commitLatency: new Samples(),
  pendingEmit: undefined as number | undefined,
  pendingCommit: undefined as number | undefined,
  /** Subscribe → first result of the task list, i.e. what a filter change costs. */
  firstResult: new Samples(),
  /** Subscribe with the bigger LIMIT → its first result, i.e. what scrolling to the next page costs. */
  lastLoadMore: {} as Partial<Record<'task' | 'comment', { ms: number; limit: number }>>,
  renderMs: { task: new Samples(), comment: new Samples() },
  renders: { task: 0, comment: 0 },
  rowRenders: { task: 0, comment: 0 },
  emissions: { task: 0, comment: 0 },
  frames: 0,
  maxFrameGap: 0,
  longTasks: 0,
  longTaskMs: 0,
};

export const markWriteStarted = (at: number) => {
  if (metrics.pendingEmit === undefined) metrics.pendingEmit = at;
};

export const markTaskEmission = () => {
  metrics.emissions.task++;
  if (metrics.pendingEmit !== undefined) {
    metrics.emitLatency.push(performance.now() - metrics.pendingEmit);
    if (metrics.pendingCommit === undefined) metrics.pendingCommit = metrics.pendingEmit;
    metrics.pendingEmit = undefined;
  }
};

export const markTaskCommit = () => {
  if (metrics.pendingCommit !== undefined) {
    metrics.commitLatency.push(performance.now() - metrics.pendingCommit);
    metrics.pendingCommit = undefined;
  }
};

/** Simulator hooks that feed the counters above: pass to `new Simulator(db, ctx, simHooks)`. */
export const simHooks = {
  onEventStarted: (at: number) => {
    metrics.eventsIssued++;
    metrics.inflight++;
    markWriteStarted(at);
  },
  onWriteSettled: (startedAt: number, ok: boolean) => {
    metrics.inflight--;
    if (ok) metrics.writeLatency.push(performance.now() - startedAt);
    else metrics.writeErrors++;
  },
};

let started = false;
export const startFrameMonitor = () => {
  if (started) return;
  started = true;
  let last = performance.now();
  const loop = (now: number) => {
    metrics.frames++;
    metrics.maxFrameGap = Math.max(metrics.maxFrameGap, now - last);
    last = now;
    requestAnimationFrame(loop);
  };
  requestAnimationFrame(loop);
  try {
    // Absent outside Chromium (React Native, Safari, Firefox): the panel shows no long tasks there.
    const Observer = (globalThis as any).PerformanceObserver;
    new Observer((list: { getEntries(): { duration: number }[] }) => {
      for (const entry of list.getEntries()) {
        metrics.longTasks++;
        metrics.longTaskMs += entry.duration;
      }
    }).observe({ type: 'longtask', buffered: false });
  } catch {
    // Nothing to observe.
  }
};
