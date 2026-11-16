import { useEffect, useRef, useState } from 'react';
import type { Stats } from '@sqlive/core';
import type { WorkerSqlDriver } from '@sqlive/web';
import type { BenchDB } from './db';
import { average, metrics, percentile } from './metrics';

const INTERVAL = 1000;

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

const take = (db: BenchDB): Snapshot => ({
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

type Row = [label: string, value: string, warn?: boolean];

const f = (n: number, digits = 1) => (Number.isFinite(n) ? n.toFixed(digits) : '–');

export function MetricsPanel({ db, driver, counts }: { db: BenchDB; driver: WorkerSqlDriver; counts: string }) {
  const prev = useRef<Snapshot>(take(db));
  const [rows, setRows] = useState<{ title: string; rows: Row[] }[]>([]);

  useEffect(() => {
    const timer = setInterval(() => {
      const now = take(db);
      const p = prev.current;
      prev.current = now;
      const s = now.stats;
      const ps = p.stats;
      // Real elapsed time: a background tab stretches the interval well past INTERVAL.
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
      const loadMore = (m?: { ms: number; limit: number }) => (m ? `${f(m.ms, 1)} ms (${m.limit})` : '–');
      const commentRender = metrics.renderMs.comment.drain();
      const fps = (now.frames - p.frames) / sec;
      const gap = metrics.maxFrameGap;
      metrics.maxFrameGap = 0;

      setRows([
        {
          title: 'Writes',
          rows: [
            ['events issued/s', f((now.eventsIssued - p.eventsIssued) / sec, 0)],
            ['write ops/s', f(ops / sec, 0)],
            ['transactions/s', f(txns / sec, 0)],
            ['ops / transaction', f(txns ? ops / txns : 0)],
            ['avg txn ms (round trip)', f(txns ? txnMs / txns : 0, 2)],
            ['worker ms (last call)', f(driver.lastWorkerMs, 2)],
            ['write latency p50 / p95', `${f(percentile(writeLat, 0.5))} / ${f(percentile(writeLat, 0.95))} ms`],
            ['in flight', String(metrics.inflight), metrics.inflight > 2000],
            ['errors', String(metrics.writeErrors), metrics.writeErrors > 0],
          ],
        },
        {
          title: 'Live query',
          rows: [
            ['live queries', String(s.liveQueries)],
            ['fast path/s', f((s.fastPath - ps.fastPath) / sec, 0)],
            ['requery/s', f(requery / sec, 0)],
            ['avg requery ms', f(requery ? (s.requeryTotalMs - ps.requeryTotalMs) / requery : 0, 2)],
            ['emissions/s (all)', f((s.emissions - ps.emissions) / sec, 0)],
            ['verify mismatches', String(s.verifyMismatches), s.verifyMismatches > 0],
            [
              'subscribe → first result (n)',
              firstResult.length ? `${f(average(firstResult), 1)} ms (${firstResult.length})` : '–',
            ],
            ['task window move (limit)', loadMore(metrics.lastLoadMore.task)],
            ['older comments (limit)', loadMore(metrics.lastLoadMore.comment)],
            ['write → list emit p50 / p95', `${f(percentile(emitLat, 0.5))} / ${f(percentile(emitLat, 0.95))} ms`],
          ],
        },
        {
          title: 'Render',
          rows: [
            ['task list renders/s', f((now.renders.task - p.renders.task) / sec, 0)],
            ['task rows rendered/s', f((now.rowRenders.task - p.rowRenders.task) / sec, 0)],
            ['task list render avg / p95', `${f(average(taskRender), 2)} / ${f(percentile(taskRender, 0.95), 2)} ms`],
            ['comment rows rendered/s', f((now.rowRenders.comment - p.rowRenders.comment) / sec, 0)],
            ['comment list render avg', `${f(average(commentRender), 2)} ms`],
            ['write → commit p50 / p95', `${f(percentile(commitLat, 0.5))} / ${f(percentile(commitLat, 0.95))} ms`],
            ['FPS', f(fps, 0), fps < 50],
            ['max frame gap', `${f(gap, 0)} ms`, gap > 50],
            [
              'long tasks/s (ms)',
              `${now.longTasks - p.longTasks} (${f(now.longTaskMs - p.longTaskMs, 0)})`,
              now.longTasks - p.longTasks > 0,
            ],
          ],
        },
        {
          title: 'DB',
          rows: [
            ['driver', db.driver.name],
            ['sqlite', driver.info?.sqliteVersion || '?'],
            ['fallback', driver.info?.fallbackReason || '–', !!driver.info?.fallbackReason],
            ['rows', counts],
            ['total txns / ops', `${s.transactions} / ${s.writeOps}`],
          ],
        },
      ]);
    }, INTERVAL);
    return () => clearInterval(timer);
  }, [db, driver, counts]);

  return (
    <div className="metrics">
      {rows.map((group) => (
        <div key={group.title} className="metric-group">
          <div className="group-title">{group.title}</div>
          {group.rows.map(([label, value, warn]) => (
            <div key={label} className={`metric${warn ? ' warn' : ''}`}>
              <span>{label}</span>
              <b>{value}</b>
            </div>
          ))}
        </div>
      ))}
    </div>
  );
}
