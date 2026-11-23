import { open } from '@op-engineering/op-sqlite';
import { OpSqliteDriver } from '@sqlive/driver-op-sqlite';
import { createDatabase, defineCollection, t } from 'sqlive';
import type { DocOf } from 'sqlive';
import { checkDriver } from 'sqlive/testing';
import type { DriverCheckResult } from 'sqlive/testing';

export type Mode = 'async' | 'sync';
export const MODES: Mode[] = ['async', 'sync'];

const STATUSES = ['open', 'in_progress', 'review', 'done'] as const;

/** The issue tracker of the web bench, trimmed to what the list and its filters use. */
const tasks = defineCollection({
  fields: {
    id: t.int(),
    project_id: t.int(),
    archived: t.boolean(),
    updated_at: t.int(),
    title: t.string(),
    status: t.string<(typeof STATUSES)[number]>(),
    assignee_id: t.int().nullable(),
    label_ids: t.array(t.int()),
  },
  primaryKey: 'id',
  indexes: [
    ['project_id', 'archived', 'updated_at'],
    ['project_id', 'archived', 'status', 'updated_at'],
  ],
});
type Task = DocOf<typeof tasks>;

const LIST = { selector: { project_id: 1, archived: false }, sort: [{ updated_at: 'desc' as const }], limit: 50 };
const FILTERED = { ...LIST, selector: { ...LIST.selector, status: { $in: ['open' as const, 'review' as const] } } };

const makeTask = (id: number): Task => ({
  id,
  project_id: 1 + (id % 4 === 0 ? 1 : 0),
  archived: id % 10 === 0,
  updated_at: 1_700_000_000_000 + id * 1000,
  title: `Task #${id}: ${'lorem ipsum dolor sit amet '.repeat(1 + (id % 3))}`.trim(),
  status: STATUSES[id % STATUSES.length],
  assignee_id: id % 7 === 0 ? null : (id % 6) + 1,
  label_ids: [(id % 8) + 1, ((id * 3) % 8) + 1],
});

let fileCount = 0;
const fileName = (what: string, mode: Mode) => `${what}-${mode}-${Date.now()}-${fileCount++}.db`;
const driverFor = (what: string, mode: Mode) =>
  new OpSqliteDriver(open({ name: fileName(what, mode) }), { sync: mode === 'sync' });

export const runChecks = (mode: Mode): Promise<DriverCheckResult[]> =>
  checkDriver(async () => driverFor('check', mode));

const now = () => performance.now();
const round = (ms: number) => Math.round(ms * 100) / 100;
const median = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b);
  return round(s[Math.floor(s.length / 2)]);
};
const p95 = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b);
  return round(s[Math.min(s.length - 1, Math.floor(s.length * 0.95))]);
};

/**
 * The longest the JS thread went without running a 5 ms timer while `body` ran: what a user
 * would see as a frozen screen. Sync mode trades this for fewer thread hops.
 */
async function withStall<T>(body: () => Promise<T>): Promise<{ result: T; stallMs: number }> {
  let last = now();
  let stallMs = 0;
  const timer = setInterval(() => {
    const at = now();
    stallMs = Math.max(stallMs, at - last);
    last = at;
  }, 5);
  try {
    const result = await body();
    stallMs = Math.max(stallMs, now() - last);
    return { result, stallMs: round(stallMs) };
  } finally {
    clearInterval(timer);
  }
}

async function timeEach(times: number, body: (i: number) => Promise<unknown>) {
  const ms: number[] = [];
  for (let i = 0; i < times; i++) {
    const start = now();
    await body(i);
    ms.push(now() - start);
  }
  return ms;
}

export type BenchResult = Record<string, number | string>;

/** One run: a fresh database, seeded with `rows` tasks, then reads, writes and live updates. */
export async function runBench(mode: Mode, rows: number, log: (line: string) => void): Promise<BenchResult> {
  const r: BenchResult = { mode, rows };
  let start = now();
  const db = await createDatabase({ driver: driverFor('bench', mode), collections: { tasks } });
  const col = db.collection('tasks');
  r.openMs = round(now() - start);
  try {
    log(`${mode}: seeding ${rows} rows`);
    const CHUNK = 2000;
    start = now();
    const seed = await withStall(async () => {
      for (let from = 1; from <= rows; from += CHUNK) {
        const chunk: Task[] = [];
        for (let id = from; id < from + CHUNK && id <= rows; id++) chunk.push(makeTask(id));
        await col.bulkUpsert(chunk);
      }
    });
    const seedMs = now() - start;
    r.seedMs = round(seedMs);
    r.seedRowsPerS = Math.round(rows / (seedMs / 1000));
    r.seedStallMs = seed.stallMs;

    const [[pages], [pageSize]] = await Promise.all([db.sql`PRAGMA page_count`, db.sql`PRAGMA page_size`]);
    const bytes = pages.page_count * pageSize.page_size;
    r.fileMB = round(bytes / 1024 / 1024);
    r.bytesPerRow = Math.round(bytes / rows);

    log(`${mode}: reads`);
    r.listMs = median(await timeEach(20, () => col.find(LIST)));
    r.filteredListMs = median(await timeEach(20, () => col.find(FILTERED)));
    r.countMs = median(await timeEach(10, () => col.count({ selector: LIST.selector })));
    r.find100IdsMs = median(
      await timeEach(20, (i) =>
        col.findByIds(Array.from({ length: 100 }, (_, k) => 1 + ((i * 7919 + k * 104729) % rows)))
      )
    );

    log(`${mode}: single writes`);
    const writes = await timeEach(200, (i) => col.patch(1 + ((i * 7919) % rows), { title: `patched ${i}` }));
    r.patchMedianMs = median(writes);
    r.patchP95Ms = p95(writes);

    log(`${mode}: live updates`);
    let latest: Task[] = [];
    let waiting: { id: number; resolve: () => void } | undefined;
    const stop = col.live(LIST).subscribe((docs) => {
      latest = docs;
      if (waiting && docs[0]?.id === waiting.id) waiting.resolve();
    });
    start = now();
    while (!latest.length) await new Promise((resolve) => setTimeout(resolve, 1));
    r.liveFirstMs = round(now() - start);
    const live: number[] = [];
    for (let i = 0; i < 50; i++) {
      // A listed task gets newer than every other: the live list has to put it first.
      let id = 1 + ((i * 7919) % rows);
      while (id % 10 === 0 || id % 4 === 0) id++;
      const shown = new Promise<void>((resolve) => (waiting = { id, resolve }));
      const at = now();
      await col.patch(id, { updated_at: 1_800_000_000_000 + i });
      await shown;
      live.push(now() - at);
    }
    waiting = undefined;
    r.liveUpdateMedianMs = median(live);
    r.liveUpdateP95Ms = p95(live);

    log(`${mode}: burst of 2000 writes, live list open`);
    start = now();
    const burst = await withStall(() =>
      Promise.all(Array.from({ length: 2000 }, (_, i) => col.patch(1 + ((i * 104729) % rows), { title: `burst ${i}` })))
    );
    const burstMs = now() - start;
    r.burstMs = round(burstMs);
    r.burstOpsPerS = Math.round(2000 / (burstMs / 1000));
    r.burstStallMs = burst.stallMs;
    r.transactions = db.stats.transactions;
    stop();
  } finally {
    await db.destroy();
  }
  log(`${mode}: done`);
  return r;
}

/** Results are kept in a database of their own, so they can be read off the device afterwards. */
const resultsDb = open({ name: 'rn-bench-results.db' });
resultsDb.executeSync('CREATE TABLE IF NOT EXISTS results (at TEXT NOT NULL, kind TEXT NOT NULL, data TEXT NOT NULL)');

export const saveResult = (kind: string, data: unknown) => {
  const json = JSON.stringify(data);
  console.log(`[rn-bench] ${kind} ${json}`);
  return resultsDb.execute('INSERT INTO results (at, kind, data) VALUES (?, ?, ?)', [
    new Date().toISOString(),
    kind,
    json,
  ]);
};

export const sqliteVersion = () => String(resultsDb.executeSync('SELECT sqlite_version() AS v').rows[0]?.v);
