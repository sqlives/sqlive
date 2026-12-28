import { useEffect, useRef, useState } from 'react';
import { createMetricsSampler, fmt, sizeSummary } from '@sqlive/bench';
import type { MetricGroup } from '@sqlive/bench';
import { TabsSqlDriver } from '@sqlive/core/web';
import type { BenchDB, BenchDriver } from './db';
import { SizeDetailLink } from './SizeDetail';

const INTERVAL = 1000;

export function MetricsPanel({ db, driver, counts }: { db: BenchDB; driver: BenchDriver; counts: string }) {
  const [groups, setGroups] = useState<MetricGroup[]>([]);
  // Two numbers from the file header: cheap enough to read every time the panel refreshes.
  const sizeRef = useRef('…');
  useEffect(() => {
    let stopped = false;
    let timer: ReturnType<typeof setTimeout>;
    const read = async () => {
      try {
        sizeRef.current = sizeSummary(await db.size());
      } catch {
        // Closed while reading.
      }
      if (!stopped) timer = setTimeout(read, INTERVAL);
    };
    void read();
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, [db]);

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
        ['size', sizeRef.current],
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
              <b>
                {value}
                {group.title === 'DB' && label === 'size' && (
                  <>
                    {' '}
                    <SizeDetailLink db={db} />
                  </>
                )}
              </b>
            </div>
          ))}
        </div>
      ))}
    </div>
  );
}
