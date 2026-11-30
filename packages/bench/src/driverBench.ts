import { createDatabase } from 'sqlive';
import type { SqlDriver } from 'sqlive';
import { collections, createRandom, Generator, PROJECT_ID, TASK_SORT } from './data';
import type { Comment, Task } from './data';

/**
 * A fixed run over one driver: seed, reads, single writes, live updates and a burst. The same
 * dataset and steps on every platform, so a phone's numbers can be set against a browser's or
 * node's. The dataset is the playground's issue tracker, generated from a fixed seed.
 */
export type DriverBenchResult = Record<string, number | string>;

const LIST = { selector: { project_id: PROJECT_ID, archived: false }, sort: TASK_SORT, limit: 50 };
const FILTERED = {
  ...LIST,
  selector: { ...LIST.selector, status: { $in: ['open' as const, 'review' as const] } },
};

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
 * The longest the JS thread went without running a 5 ms timer while `body` ran: what a user would
 * see as a frozen screen.
 */
export async function withStall<T>(body: () => Promise<T>): Promise<{ result: T; stallMs: number }> {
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

/**
 * One run on a fresh database from `driver` (destroyed at the end), seeded with `rows` tasks.
 * `label` names the run in `log` and in the result, e.g. the driver mode.
 */
export async function runDriverBench(
  driver: SqlDriver,
  rows: number,
  { label = driver.name, log = () => {} }: { label?: string; log?: (line: string) => void } = {}
): Promise<DriverBenchResult> {
  const r: DriverBenchResult = { label, rows };
  let start = now();
  const db = await createDatabase({ driver, collections });
  const tasks = db.collection('tasks');
  const comments = db.collection('comments');
  r.openMs = round(now() - start);
  try {
    log(`${label}: seeding ${rows} tasks`);
    const gen = new Generator(createRandom(1));
    const base = 1_700_000_000_000;
    const CHUNK = 2000;
    start = now();
    const seed = await withStall(async () => {
      for (let from = 1; from <= rows; from += CHUNK) {
        const chunk: Task[] = [];
        for (let id = from; id < from + CHUNK && id <= rows; id++) chunk.push(gen.task(id, base + (rows - id) * 1000));
        await tasks.bulkUpsert(chunk);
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

    log(`${label}: reads`);
    r.listMs = median(await timeEach(20, () => tasks.find(LIST)));
    r.filteredListMs = median(await timeEach(20, () => tasks.find(FILTERED)));
    r.countMs = median(await timeEach(10, () => tasks.count({ selector: LIST.selector })));
    r.find100IdsMs = median(
      await timeEach(20, (i) =>
        tasks.findByIds(Array.from({ length: 100 }, (_, k) => 1 + ((i * 7919 + k * 104729) % rows)))
      )
    );

    log(`${label}: search`);
    // Half the tasks are in English, and `cache` is in the title of one in twelve of those;
    // `websoc` is a half-typed word, `nboard` a piece of one (the title's trigram index). `dang
    // nhap` and `figuracion` are accented text typed without accents, as words and as a piece.
    // Grouping reads every match to count it.
    const search = async (text: string, options?: Parameters<typeof tasks.search>[1]) =>
      median(await timeEach(10, () => tasks.search(text, options)));
    r.searchWordMs = await search('cache');
    r.searchTwoWordsMs = await search('fix login');
    r.searchPrefixMs = await search('websoc');
    r.searchSubstringMs = await search('nboard');
    r.searchFoldedMs = await search('dang nhap');
    r.searchFoldedSubstringMs = await search('figuracion');
    // Chinese has no spaces: a two-character word inside a title, found through the pairs index.
    r.searchSpacelessMs = await search('登录');
    r.searchNewestMs = await search('cache', { order: TASK_SORT });
    r.searchFilteredMs = await search('cache', { selector: FILTERED.selector });
    r.searchGroupedMs = await search('cache', { groupBy: 'status', order: 'matches' });

    log(`${label}: single writes`);
    const writes = await timeEach(200, (i) => tasks.patch(1 + ((i * 7919) % rows), { priority: i % 4 }));
    r.patchMedianMs = median(writes);
    r.patchP95Ms = p95(writes);

    log(`${label}: live updates`);
    let latest: Task[] = [];
    let waiting: { id: number; resolve: () => void } | undefined;
    const stop = tasks.live(LIST).subscribe((docs) => {
      latest = docs;
      if (waiting && docs[0]?.id === waiting.id) waiting.resolve();
    });
    start = now();
    while (!latest.length) await new Promise((resolve) => setTimeout(resolve, 1));
    r.liveFirstMs = round(now() - start);
    const live: number[] = [];
    for (let i = 0; i < 50; i++) {
      // A new comment: its task gets newer than every other, and the live list has to put it first.
      const id = 1 + ((i * 7919) % rows);
      const ts = base + rows * 1000 + i;
      const shown = new Promise<void>((resolve) => (waiting = { id, resolve }));
      const at = now();
      const comment: Comment = gen.comment(id, ts);
      await Promise.all([comments.upsert(comment), tasks.patch(id, { updated_at: ts, last_comment: comment.body })]);
      await shown;
      live.push(now() - at);
    }
    waiting = undefined;
    r.liveUpdateMedianMs = median(live);
    r.liveUpdateP95Ms = p95(live);

    log(`${label}: burst of 2000 writes, live list open`);
    start = now();
    const burst = await withStall(() =>
      Promise.all(
        Array.from({ length: 2000 }, (_, i) => tasks.patch(1 + ((i * 104729) % rows), { unread: i % 2 === 0 }))
      )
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
  log(`${label}: done`);
  return r;
}
