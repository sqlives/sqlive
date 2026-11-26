import { useEffect, useState } from 'react';
import { createMetricsSampler, fmt } from '@sqlive/bench';
import type { MetricGroup } from '@sqlive/bench';
import { TabsSqlDriver } from 'sqlive/web';
import type { BenchDB, BenchDriver } from './db';

const INTERVAL = 1000;

export function MetricsPanel({ db, driver, counts }: { db: BenchDB; driver: BenchDriver; counts: string }) {
  const [groups, setGroups] = useState<MetricGroup[]>([]);

  useEffect(() => {
    const sample = createMetricsSampler(db, {
      writes: () => [['worker ms (last call)', fmt(driver.lastWorkerMs, 2)]],
      db: () => [
        [
          'this tab',
          driver instanceof TabsSqlDriver
            ? driver.role === 'leader'
              ? 'holds the database'
              : 'via another tab'
            : 'single tab',
        ],
        ['sqlite', driver.info?.sqliteVersion || '?'],
        ['fallback', driver.info?.fallbackReason || '–', !!driver.info?.fallbackReason],
        ['rows', counts],
      ],
    });
    const timer = setInterval(() => setGroups(sample()), INTERVAL);
    return () => clearInterval(timer);
  }, [db, driver, counts]);

  return (
    <div className="metrics">
      {groups.map((group) => (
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
