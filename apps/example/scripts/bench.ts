/**
 * Headless benchmark on the node:sqlite driver. Writes one JSON file per run so later changes can
 * be compared with an earlier run:
 *
 *   pnpm bench --tasks 20000 --name baseline-20k
 *   pnpm bench --tasks 1000000 --name baseline-1m --pragma "locking_mode=EXCLUSIVE"
 *   pnpm bench --no-search --name no-fts      # without the full-text search fields
 *
 * It measures the storage layer only: no worker round trip, no OPFS, no rendering. The browser app
 * covers those.
 */
import { mkdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createDatabase } from '@sqlive/core';
import { optimizer } from '@sqlive/core/plugins';
import type { Query } from '@sqlive/core';
import { NodeSqliteDriver } from '@sqlive/core/node';
import {
  buildTaskSelector,
  catalogOf,
  collectionsWith,
  COMMENT_SORT,
  createRandom,
  FILTER_PRESETS,
  Generator,
  Simulator,
  TASK_POPULATE,
  TASK_SORT,
} from '@sqlive/bench';
import type { IndexSet, Task } from '@sqlive/bench';

const args = process.argv.slice(2);
const arg = (name: string, fallback: string) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] !== undefined ? args[i + 1] : fallback;
};
const flag = (name: string) => args.includes(`--${name}`);

const TASKS = Number(arg('tasks', '20000'));
const WITH_COMMENTS = Number(arg('with-comments', '300'));
const PER_TASK = Number(arg('per-task', '50'));
const EVENTS = Number(arg('events', '3000'));
const NAME = arg('name', `run-${TASKS}.local`);
const PRAGMAS = args.flatMap((a, i) => (a === '--pragma' ? [args[i + 1]] : []));
const MEMORY = flag('memory');
/** `list`: only the list's index. `full`: an index per filter. */
const INDEXES = arg('indexes', 'full') as IndexSet;
/** Let the optimizer plugin pick the driver of each page from statistics. */
const OPTIMIZER = flag('optimizer');
/** Leave out the full-text search fields, to see what keeping their indexes costs each write. */
const SEARCH = !flag('no-search');
const PAGE = 20;
/** Every list and search runs on the first project, the biggest: the others share the file. */
const PROJECT = 1;
const catalog = catalogOf(PROJECT);
const selectorOf = (filters: Parameters<typeof buildTaskSelector>[1]) => buildTaskSelector(PROJECT, filters);

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const file = MEMORY ? ':memory:' : join(tmpdir(), `sqlive-bench-${process.pid}.sqlite3`);

const round = (n: number, digits = 2) => Number(n.toFixed(digits));
const percentile = (values: number[], p: number) => {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))];
};
const summary = (values: number[]) => ({
  p50: round(percentile(values, 0.5), 3),
  p95: round(percentile(values, 0.95), 3),
  max: round(Math.max(0, ...values), 3),
});
/** Runs `fn` `times` times and reports per-call latency. The first call is a warm-up. */
const time = async (times: number, fn: () => Promise<unknown>) => {
  await fn();
  const samples: number[] = [];
  for (let i = 0; i < times; i++) {
    const t = performance.now();
    await fn();
    samples.push(performance.now() - t);
  }
  return summary(samples);
};
const log = (line: string) => process.stderr.write(`${line}\n`);

const driver = new NodeSqliteDriver({ filename: file });
const optimizerPlugin = OPTIMIZER ? optimizer() : undefined;
const db = await createDatabase({
  driver,
  collections: collectionsWith(INDEXES, { search: SEARCH }),
  plugins: optimizerPlugin ? [optimizerPlugin] : [],
});
for (const pragma of PRAGMAS) await driver.execute([{ sql: `PRAGMA ${pragma}` }]);

const sql = async (text: string) => (await driver.execute([{ sql: text }]))[0];
const pragmaValue = async (name: string) => Object.values((await sql(`PRAGMA ${name}`))[0] || {})[0];

/** Bytes on disk, per table and index where SQLite was built with the dbstat table. */
const storage = async (tasks: number) => {
  await sql('PRAGMA wal_checkpoint(TRUNCATE)').catch(() => undefined);
  const pageSize = Number(await pragmaValue('page_size'));
  const pages = Number(await pragmaValue('page_count'));
  const free = Number(await pragmaValue('freelist_count'));
  const bytes = pages * pageSize;
  let objects: Record<string, number> | undefined;
  try {
    const rows = await sql('SELECT name, SUM(pgsize) AS bytes FROM dbstat GROUP BY name ORDER BY bytes DESC');
    objects = Object.fromEntries(rows.map((r) => [String(r.name), Number(r.bytes)]));
  } catch {
    // dbstat is a compile-time option.
  }
  return {
    bytes,
    fileBytes: MEMORY ? undefined : statSync(file).size,
    freeBytes: free * pageSize,
    bytesPerTask: tasks ? round(bytes / tasks, 1) : 0,
    objects,
  };
};

let visible: number[] = [];
const sim = new Simulator(
  db,
  { getOpenTask: () => 1, getVisibleTaskIds: () => visible },
  {},
  new Generator(createRandom(1))
);

// ---------------------------------------------------------------- seed
log(`seeding ${TASKS.toLocaleString()} tasks…`);
const seeded = await sim.seed(TASKS, WITH_COMMENTS, PER_TASK);
const seed = {
  ms: round(seeded.ms, 0),
  tasks: seeded.tasks,
  comments: seeded.comments,
  rowsPerSecond: Math.round(((seeded.tasks + seeded.comments) / seeded.ms) * 1000),
};
const storageAfterSeed = await storage(TASKS);

// ---------------------------------------------------------------- reads
const listQuery = (selector: any, limit = PAGE + 1): Query<Task> => ({ selector, sort: TASK_SORT, limit });

if (optimizerPlugin) {
  const t = performance.now();
  await optimizerPlugin.refresh();
  log(`analyze: ${round(performance.now() - t)} ms`);
}
log('reads…');
const filters: Record<string, unknown> = {};
for (const preset of FILTER_PRESETS) {
  const selector = selectorOf(preset.filters(catalog));
  const first = await sim.tasks.find(listQuery(selector));
  // A slow filter is sampled a few times only, or the run takes minutes on a million rows.
  const probe = performance.now();
  await sim.tasks.find(listQuery(selector));
  const times = performance.now() - probe > 50 ? 3 : 30;
  const t = performance.now();
  const count = await sim.countTasksCapped(selector, 10_000);
  filters[preset.key] = {
    rows: first.length,
    driver: (await sim.tasks.explain(listQuery(selector))).driver?.path ?? null,
    firstPage: await time(times, () => sim.tasks.find(listQuery(selector))),
    countCapped: { ...count, ms: round(performance.now() - t, 2) },
  };
}

// Moving the window: page N starts after the cursor of the last row of page N - 1.
const base = selectorOf({});
const deep = await sim.tasks.find(listQuery(base, Math.min(TASKS, 2000)));
const last = deep.at(-1);
const windowMove = last
  ? await time(100, () =>
      sim.tasks.find({ ...listQuery(base, PAGE * 3 + 1), startAfter: sim.tasks.cursorOf(last, TASK_SORT) })
    )
  : undefined;
const ids = deep.slice(0, 100).map((task) => task.id);
const reads = {
  findOne: await time(200, () => sim.tasks.get(ids[0])),
  findByIds100: await time(50, () => sim.tasks.findByIds(ids)),
  windowMove,
  comments: await time(100, () => sim.comments.find({ selector: { task_id: 1 }, sort: COMMENT_SORT, limit: 30 })),
  // The list's first page with its assignee, milestone and labels: users and labels are in memory,
  // milestones are read by key, once per page.
  firstPagePopulated: await time(30, () => sim.tasks.find(listQuery(base), { populate: TASK_POPULATE })),
  commentsPopulated: await time(100, () =>
    sim.comments.find({ selector: { task_id: 1 }, sort: COMMENT_SORT, limit: 30 }, { populate: ['author'] })
  ),
  countAll: await time(3, () => sim.tasks.count()),
};

// ---------------------------------------------------------------- search
let search: Record<string, unknown> | undefined;
if (SEARCH) {
  log('search…');
  const searchCase = async (run: () => Promise<unknown[]>) => {
    const t = performance.now();
    const hits = (await run()).length;
    const times = performance.now() - t > 50 ? 3 : 20;
    return { hits, ...(await time(times, run)) };
  };
  const tasks = (text: string, options?: Parameters<typeof sim.tasks.search>[1]) =>
    searchCase(() => sim.tasks.search(text, options));
  const comments = (text: string, options?: Parameters<typeof sim.comments.search>[1]) =>
    searchCase(() => sim.comments.search(text, options));
  search = {
    word: await tasks('cache'),
    twoWords: await tasks('fix login'),
    prefix: await tasks('websoc'),
    substring: await tasks('nboard'),
    // Accented titles typed without accents: French, Vietnamese words in a row, a piece of Spanish.
    folded: await tasks('echeance'),
    foldedPhrase: await tasks('dang nhap'),
    foldedSubstring: await tasks('figuracion'),
    // Text without spaces, indexed as pairs: a Chinese word inside a title, Thai with its marks.
    spaceless: await tasks('登录'),
    spacelessThai: await tasks('เข้าสู่ระบบ'),
    newest: await tasks('cache', { order: TASK_SORT }),
    filtered: await tasks('cache', { selector: selectorOf({ statuses: ['open', 'review'] }) }),
    commentsWord: await comments('release'),
    // One row per task, by best match, then by how many match: every match is counted.
    commentsByTask: await comments('release', { groupBy: 'task_id' }),
    // Two words: the phrase and the words anywhere are two FTS5 queries, merged before grouping.
    commentsTwoWordsByTask: await comments('last release', { groupBy: 'task_id' }),
    commentsFolded: await comments('kiem tra lai'),
    commentsFoldedByTask: await comments('nouvelle version', { groupBy: 'task_id' }),
    commentsByTaskNewest: await comments('release', { groupBy: 'task_id', order: COMMENT_SORT }),
  };
}

// ---------------------------------------------------------------- writes
log('writes…');
const config = { rate: 0, seconds: 0, awaitWrites: true, hotTasks: 300, openShare: 0 };
const runEvents = async (count: number, awaited: boolean, step: () => Promise<unknown>) => {
  db.resetStats();
  const t = performance.now();
  if (awaited) {
    for (let i = 0; i < count; i++) await step();
  } else {
    // Issued in bursts of 50 per turn, the way events arrive from a socket: group commit merges them.
    for (let i = 0; i < count; i += 50) {
      const burst: Promise<unknown>[] = [];
      for (let j = i; j < Math.min(i + 50, count); j++) burst.push(step());
      await Promise.all(burst);
    }
  }
  const ms = performance.now() - t;
  return {
    events: count,
    ms: round(ms, 0),
    eventsPerSecond: Math.round((count / ms) * 1000),
    transactions: db.stats.transactions,
    opsPerTransaction: round(db.stats.writeOps / Math.max(1, db.stats.transactions), 1),
  };
};
const comment = () => sim.randomCommentEvent(config);
const writes = {
  commentAwaited: await runEvents(EVENTS, true, comment),
  commentGrouped: await runEvents(EVENTS, false, comment),
  patchAwaited: await runEvents(EVENTS, true, () => sim.patchEvent()),
  replay1000: round(await sim.replay(1000), 1),
};

// ---------------------------------------------------------------- live query
log('live query…');
const live = async (key: string, step: () => Promise<unknown>, populate = false) => {
  const preset = FILTER_PRESETS.find((p) => p.key === key)!;
  let emissions = 0;
  let pending: number | undefined;
  const latency: number[] = [];
  const query = listQuery(selectorOf(preset.filters(catalog)));
  const stop = sim.tasks.live(query, populate ? { populate: TASK_POPULATE } : {}).subscribe((docs) => {
    emissions++;
    visible = docs.map((d) => d.id);
    if (pending !== undefined) latency.push(performance.now() - pending);
    pending = undefined;
  });
  await new Promise((r) => setTimeout(r, 50));
  db.resetStats();
  emissions = 0;
  const t = performance.now();
  for (let i = 0; i < EVENTS; i += 10) {
    pending ??= performance.now();
    const burst: Promise<unknown>[] = [];
    for (let j = 0; j < 10; j++) burst.push(step());
    await Promise.all(burst);
    // Lets the live query settle, as a frame would.
    await new Promise((r) => setImmediate(r));
  }
  await new Promise((r) => setTimeout(r, 50));
  const ms = performance.now() - t;
  stop();
  return {
    events: EVENTS,
    eventsPerSecond: Math.round((EVENTS / ms) * 1000),
    emissions,
    fastPath: db.stats.fastPath,
    requery: db.stats.requery,
    avgRequeryMs: round(db.stats.requeryTotalMs / Math.max(1, db.stats.requery), 3),
    verifyMismatches: db.stats.verifyMismatches,
    writeToEmit: summary(latency),
  };
};
const liveQuery = {
  commentsNoFilter: await live('none', comment),
  commentsLabelFilter: await live('label', comment),
  patchNoFilter: await live('none', () => sim.patchEvent()),
  commentsPopulated: await live('none', comment, true),
  // Labels and members change, no task does: only the rows that show them are new objects.
  relationsPopulated: await live('none', () => sim.relationEvent(), true),
  archiveNoFilter: await live('none', async () => {
    const id = visible[sim.gen.rand(visible.length)] ?? 1;
    await sim.tasks.patch(id, { archived: true });
    await sim.tasks.patch(id, { archived: false });
  }),
};

// ---------------------------------------------------------------- delete and reclaim
log('delete…');
const tDelete = performance.now();
await sim.tasks.removeWhere({ selector: { project_id: 1, status: 'done' } });
const removeDoneMs = round(performance.now() - tDelete, 0);
const afterRemove = await storage(TASKS);
const tCompact = performance.now();
await db.compact();
const removal = {
  removeDoneMs,
  storage: afterRemove,
  compactMs: round(performance.now() - tCompact, 0),
  storageAfterCompact: await storage(TASKS),
};

const result = {
  name: NAME,
  date: new Date().toISOString(),
  env: {
    node: process.version,
    sqlite: String(Object.values((await sql('SELECT sqlite_version() AS v'))[0])[0]),
    platform: `${process.platform} ${process.arch}`,
    driver: driver.name,
    file: MEMORY ? 'memory' : 'file',
    journalMode: await pragmaValue('journal_mode'),
    lockingMode: await pragmaValue('locking_mode'),
    synchronous: await pragmaValue('synchronous'),
    pragmas: PRAGMAS,
  },
  config: {
    indexes: INDEXES,
    optimizer: OPTIMIZER,
    search: SEARCH,
    tasks: TASKS,
    withComments: WITH_COMMENTS,
    perTask: PER_TASK,
    events: EVENTS,
    pageSize: PAGE,
  },
  seed,
  storage: storageAfterSeed,
  filters,
  reads,
  search,
  writes,
  liveQuery,
  removal,
};

await driver.destroy();
if (!MEMORY) for (const suffix of ['', '-wal', '-shm']) rmSync(file + suffix, { force: true });

const outDir = join(root, '.bench_results');
mkdirSync(outDir, { recursive: true });
const out = join(outDir, `${NAME}.json`);
writeFileSync(out, `${JSON.stringify(result, null, 2)}\n`);
log(`wrote ${out}`);
console.log(JSON.stringify(result, null, 2));
