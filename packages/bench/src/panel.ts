import type { Database, Stats } from '@sqlive/core';
import { average, metrics, percentile } from './metrics';

/** One line of the metrics panel: a label, its value, and whether it looks wrong. */
export type MetricRow = [label: string, value: string, warn?: boolean];
export type MetricGroup = { title: string; rows: MetricRow[] };

type Snapshot = {
  at: number;
  stats: Stats;
  eventsIssued: number;
  renders: { task: number; comment: number };
  rowRenders: { task: number; comment: number };
  emissions: { task: number; comment: number };
  frames: number;
  longTasks: number;
  longTaskMs: number;
};

const take = (db: Database<any>): Snapshot => ({
  at: performance.now(),
  stats: { ...db.stats },
  eventsIssued: metrics.eventsIssued,
  renders: { ...metrics.renders },
  rowRenders: { ...metrics.rowRenders },
  emissions: { ...metrics.emissions },
  frames: metrics.frames,
  longTasks: metrics.longTasks,
  longTaskMs: metrics.longTaskMs,
});

export const fmt = (n: number, digits = 1) => (Number.isFinite(n) ? n.toFixed(digits) : '–');

/**
 * Turns the counters into the panel's rows. Each call covers the time since the previous one and
 * drains the samples, so call it on a timer (once a second) from one place only. `extra` adds the
 * platform's own rows: the driver's timings, the SQLite version, row counts.
 */
export function createMetricsSampler(
  db: Database<any>,
  extra: { writes?: () => MetricRow[]; db?: () => MetricRow[] } = {}
) {
  let prev = take(db);
  return (): MetricGroup[] => {
    const now = take(db);
    const p = prev;
    prev = now;
    const s = now.stats;
    const ps = p.stats;
    // Real elapsed time: a background tab or a busy thread stretches the interval.
    const sec = Math.max(0.001, (now.at - p.at) / 1000);
    const txns = s.transactions - ps.transactions;
    const ops = s.writeOps - ps.writeOps;
    const txnMs = s.txnTotalMs - ps.txnTotalMs;
    const requery = s.requery - ps.requery;
    const writeLat = metrics.writeLatency.drain();
    const emitLat = metrics.emitLatency.drain();
    const commitLat = metrics.commitLatency.drain();
    const taskRender = metrics.renderMs.task.drain();
    const firstResult = metrics.firstResult.drain();
    const commentRender = metrics.renderMs.comment.drain();
    const loadMore = (m?: { ms: number; limit: number }) => (m ? `${fmt(m.ms, 1)} ms (${m.limit})` : '–');
    const fps = (now.frames - p.frames) / sec;
    const gap = metrics.maxFrameGap;
    metrics.maxFrameGap = 0;
    const p50p95 = (xs: number[]) => `${fmt(percentile(xs, 0.5))} / ${fmt(percentile(xs, 0.95))} ms`;

    return [
      {
        title: 'Writes',
        rows: [
          ['events issued/s', fmt((now.eventsIssued - p.eventsIssued) / sec, 0)],
          ['write ops/s', fmt(ops / sec, 0)],
          ['transactions/s', fmt(txns / sec, 0)],
          ['ops / transaction', fmt(txns ? ops / txns : 0)],
          ['avg txn ms (round trip)', fmt(txns ? txnMs / txns : 0, 2)],
          ...(extra.writes?.() ?? []),
          ['write latency p50 / p95', p50p95(writeLat)],
          ['in flight', String(metrics.inflight), metrics.inflight > 2000],
          ['errors', String(metrics.writeErrors), metrics.writeErrors > 0],
        ],
      },
      {
        title: 'Live query',
        rows: [
          ['live queries', String(s.liveQueries)],
          ['fast path/s', fmt((s.fastPath - ps.fastPath) / sec, 0)],
          ['requery/s', fmt(requery / sec, 0)],
          ['avg requery ms', fmt(requery ? (s.requeryTotalMs - ps.requeryTotalMs) / requery : 0, 2)],
          ['emissions/s (all)', fmt((s.emissions - ps.emissions) / sec, 0)],
          ['verify mismatches', String(s.verifyMismatches), s.verifyMismatches > 0],
          [
            'subscribe → first result (n)',
            firstResult.length ? `${fmt(average(firstResult), 1)} ms (${firstResult.length})` : '–',
          ],
          ['task window move (limit)', loadMore(metrics.lastLoadMore.task)],
          ['older comments (limit)', loadMore(metrics.lastLoadMore.comment)],
          ['write → list emit p50 / p95', p50p95(emitLat)],
        ],
      },
      {
        title: 'Render',
        rows: [
          ['task list renders/s', fmt((now.renders.task - p.renders.task) / sec, 0)],
          ['task rows rendered/s', fmt((now.rowRenders.task - p.rowRenders.task) / sec, 0)],
          ['task list render avg / p95', `${fmt(average(taskRender), 2)} / ${fmt(percentile(taskRender, 0.95), 2)} ms`],
          ['comment rows rendered/s', fmt((now.rowRenders.comment - p.rowRenders.comment) / sec, 0)],
          ['comment list render avg', `${fmt(average(commentRender), 2)} ms`],
          ['write → commit p50 / p95', p50p95(commitLat)],
          ['FPS', fmt(fps, 0), fps < 50],
          ['max frame gap', `${fmt(gap, 0)} ms`, gap > 50],
          [
            'long tasks/s (ms)',
            `${now.longTasks - p.longTasks} (${fmt(now.longTaskMs - p.longTaskMs, 0)})`,
            now.longTasks - p.longTasks > 0,
          ],
        ],
      },
      {
        title: 'DB',
        rows: [
          ['driver', db.driver.name],
          ...(extra.db?.() ?? []),
          ['total txns / ops', `${s.transactions} / ${s.writeOps}`],
        ],
      },
    ];
  };
}
