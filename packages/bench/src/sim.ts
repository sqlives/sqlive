import { compileQuery } from 'sqlive';
import type { Collection, Database } from 'sqlive';
import { Generator, PROJECT_ID } from './data';
import type { Collections, Comment, Task } from './data';

export type LoadKind = 'comments' | 'openTask' | 'patch' | 'archive' | 'remove';

/** The sustained loads, as the control panels list them. */
export const LOADS: { kind: LoadKind; label: string; hint: string }[] = [
  { kind: 'comments', label: 'New comments', hint: 'insert a comment + update its task (moves to the top)' },
  { kind: 'openTask', label: 'Comments on the open task', hint: 'comment list + the open task' },
  { kind: 'patch', label: 'Patch tasks', hint: 'unread / priority, order unchanged: fast path' },
  { kind: 'archive', label: 'Archive / unarchive', hint: 'a row leaves the page and comes back: requery' },
  { kind: 'remove', label: 'Remove + recreate tasks', hint: 'remove + insert' },
];

export const DEFAULT_LOAD: LoadConfig = { rate: 100, seconds: 10, awaitWrites: false, hotTasks: 300, openShare: 0.1 };

export type LoadConfig = {
  rate: number;
  seconds: number;
  /** Await every event before issuing the next one: one op per transaction, the worst case. */
  awaitWrites: boolean;
  /** Comment events land on the first N task ids, so the list keeps reshuffling near the top. */
  hotTasks: number;
  /** Share of comment events that go to the open task. */
  openShare: number;
};

export type LoadState = { kind: LoadKind; done: number; total: number; startedAt: number };

export type SimContext = {
  getOpenTask: () => number | undefined;
  getVisibleTaskIds: () => number[];
};

/** Where the simulator reports what it does; the browser app feeds its metrics panel from these. */
export type SimHooks = {
  onEventStarted?: (at: number) => void;
  onWriteSettled?: (startedAt: number, ok: boolean) => void;
};

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Drives the database the way an app would: seeding, single events, and sustained load. */
export class Simulator {
  readonly tasks: Collection<Task>;
  readonly comments: Collection<Comment>;
  /** Highest task id that exists. Ids are dense from 1. */
  taskCount = 0;
  private loads = new Map<LoadKind, { stop: () => void; state: LoadState }>();
  onChange?: () => void;

  constructor(
    readonly db: Database<Collections>,
    private readonly ctx: SimContext,
    private readonly hooks: SimHooks = {},
    readonly gen = new Generator()
  ) {
    this.tasks = db.collection('tasks');
    this.comments = db.collection('comments');
  }

  /**
   * Picks up where a persistent database left off: the fake data uses dense ids, so the simulator
   * needs the highest task id to pick existing tasks and the highest comment id to mint new ones.
   */
  async restore(): Promise<void> {
    // The id is the rowid, so this reads one row from the end of the table.
    const lastIdOf = async (table: string) => {
      const [rows] = await this.db.driver.execute([{ sql: `SELECT id FROM "${table}" ORDER BY id DESC LIMIT 1` }]);
      return Number(rows[0]?.id || 0);
    };
    this.taskCount = await lastIdOf('tasks');
    // With other tabs writing too, each starts its comment ids at a random distance past the last
    // one, so two tabs adding comments do not overwrite each other's.
    const gap = this.db.driver.shared ? 1 + Math.floor(Math.random() * 2 ** 24) : 1;
    this.gen.bumpCommentSeq((await lastIdOf('comments')) + gap);
  }

  /**
   * Counts matching tasks, stopping at `cap`. A plain COUNT walks every match, while a capped one
   * stops early for any filter that matches a lot. A filter matching less than `cap` still costs a
   * full walk of whatever the index cannot narrow.
   */
  async countTasksCapped(selector: any, cap: number): Promise<{ count: number; capped: boolean }> {
    const compiled = compileQuery(this.tasks.def, { selector });
    const [rows] = await this.db.driver.execute(
      [
        {
          sql: `SELECT COUNT(*) AS c FROM (SELECT 1 FROM "tasks" WHERE ${compiled.where} LIMIT ?)`,
          params: [...compiled.params, cap + 1],
        },
      ],
      {}
    );
    const count = Number(rows[0].c);
    return { count: Math.min(count, cap), capped: count > cap };
  }

  /** Wraps a write so its latency and errors reach the hooks. */
  private track<T>(promise: Promise<T>, startedAt: number): Promise<T | undefined> {
    return promise.then(
      (value) => {
        this.hooks.onWriteSettled?.(startedAt, true);
        return value;
      },
      (err) => {
        this.hooks.onWriteSettled?.(startedAt, false);
        console.error(err);
        return undefined;
      }
    );
  }

  private begin() {
    const t = performance.now();
    this.hooks.onEventStarted?.(t);
    return t;
  }

  // ------------------------------------------------------------------ single events

  /** A new comment: insert it and move its task to the top of the list. */
  commentEvent(taskId: number) {
    const t = this.begin();
    const ts = this.gen.nextTimestamp();
    const body = this.gen.remark(taskId);
    return this.track(
      Promise.all([
        this.comments.upsert(this.gen.comment(taskId, ts, body)),
        this.tasks.patch(taskId, { updated_at: ts, unread: true, last_comment: body }),
      ]),
      t
    );
  }

  randomCommentEvent(config: LoadConfig) {
    const open = this.ctx.getOpenTask();
    const id =
      open !== undefined && Math.random() < config.openShare
        ? open
        : 1 + this.gen.rand(Math.max(1, Math.min(config.hotTasks, this.taskCount)));
    return this.commentEvent(id);
  }

  openTaskEvent() {
    const open = this.ctx.getOpenTask();
    if (open === undefined) return Promise.resolve(undefined);
    return this.commentEvent(open);
  }

  /** Changes fields shown in the row but not the sort position: the live query fast path. */
  patchEvent() {
    const visible = this.ctx.getVisibleTaskIds();
    const id =
      visible.length && Math.random() < 0.8
        ? visible[this.gen.rand(visible.length)]
        : 1 + this.gen.rand(Math.max(1, this.taskCount));
    const t = this.begin();
    return this.track(this.tasks.patch(id, { unread: Math.random() < 0.5, priority: this.gen.rand(4) }), t);
  }

  /** Archives a visible task and restores it a second later: rows leave and re-enter the page. */
  archiveEvent() {
    const visible = this.ctx.getVisibleTaskIds();
    if (!visible.length) return Promise.resolve(undefined);
    const id = visible[this.gen.rand(visible.length)];
    const t = this.begin();
    setTimeout(() => {
      const t2 = this.begin();
      void this.track(this.tasks.patch(id, { archived: false }), t2);
    }, 1000);
    return this.track(this.tasks.patch(id, { archived: true }), t);
  }

  /** Deletes a visible task and re-creates it fresh: removal plus insert at the top. */
  removeEvent() {
    const visible = this.ctx.getVisibleTaskIds();
    if (!visible.length) return Promise.resolve(undefined);
    const id = visible[this.gen.rand(visible.length)];
    const t = this.begin();
    return this.track(
      this.tasks.remove(id).then(() => this.tasks.upsert(this.gen.task(id, this.gen.nextTimestamp()))),
      t
    );
  }

  // ------------------------------------------------------------------ one-shot actions

  /**
   * Generates and writes in chunks, so a million tasks never sit in memory at once. Task 1 is the
   * most recently updated. `onProgress` gets the number of tasks written so far.
   */
  async seed(
    taskCount: number,
    tasksWithComments: number,
    commentsPerTask: number,
    onProgress?: (done: number) => void
  ) {
    const started = performance.now();
    await this.comments.removeWhere();
    await this.tasks.removeWhere();
    const CHUNK = 5000;
    const base = Date.now() - taskCount * 60_000;
    const updatedAtOf = (id: number) => base + (taskCount - id) * 60_000;
    for (let start = 1; start <= taskCount; start += CHUNK) {
      const docs: Task[] = [];
      for (let id = start; id < Math.min(start + CHUNK, taskCount + 1); id++) {
        docs.push(this.gen.task(id, updatedAtOf(id)));
      }
      await this.tasks.bulkUpsert(docs);
      onProgress?.(start + docs.length - 1);
    }
    this.taskCount = taskCount;
    let commentCount = 0;
    let batch: Comment[] = [];
    for (let id = 1; id <= Math.min(tasksWithComments, taskCount); id++) {
      const last = updatedAtOf(id);
      for (let i = commentsPerTask - 1; i >= 0; i--) batch.push(this.gen.comment(id, last - i * 30_000));
      if (batch.length >= CHUNK) {
        await this.comments.bulkUpsert(batch);
        commentCount += batch.length;
        batch = [];
      }
    }
    if (batch.length) await this.comments.bulkUpsert(batch);
    commentCount += batch.length;
    return { ms: performance.now() - started, tasks: taskCount, comments: commentCount };
  }

  /** Re-upserts N random tasks with fresh data in one call, like a sync replay after a reconnect. */
  async replay(count: number) {
    const t = this.begin();
    const docs: Task[] = [];
    for (let i = 0; i < Math.min(count, this.taskCount); i++) {
      docs.push(this.gen.task(1 + this.gen.rand(this.taskCount), this.gen.nextTimestamp()));
    }
    await this.track(this.tasks.bulkUpsert(docs), t);
    return performance.now() - t;
  }

  async markAllRead() {
    const t = this.begin();
    const changed = await this.track(
      this.tasks.update({ selector: { project_id: PROJECT_ID, unread: true } }, { $set: { unread: false } }),
      t
    );
    return { ms: performance.now() - t, changed: changed?.length || 0 };
  }

  async ensureComments(taskId: number, count: number) {
    const existing = await this.comments.count({ selector: { task_id: taskId } });
    if (existing) return;
    const now = this.gen.nextTimestamp();
    const docs: Comment[] = [];
    for (let i = count - 1; i >= 0; i--) docs.push(this.gen.comment(taskId, now - i * 30_000));
    await this.comments.bulkUpsert(docs);
  }

  // ------------------------------------------------------------------ sustained load

  states(): LoadState[] {
    return [...this.loads.values()].map((l) => l.state);
  }

  stopAll() {
    for (const load of [...this.loads.values()]) load.stop();
  }

  stop(kind: LoadKind) {
    this.loads.get(kind)?.stop();
  }

  private step(kind: LoadKind, config: LoadConfig): Promise<unknown> {
    switch (kind) {
      case 'comments':
        return this.randomCommentEvent(config);
      case 'openTask':
        return this.openTaskEvent();
      case 'patch':
        return this.patchEvent();
      case 'archive':
        return this.archiveEvent();
      case 'remove':
        return this.removeEvent();
    }
  }

  start(kind: LoadKind, config: LoadConfig) {
    this.stop(kind);
    const total = Math.round(config.rate * config.seconds);
    const state: LoadState = { kind, done: 0, total, startedAt: performance.now() };
    let stopped = false;
    let timer: ReturnType<typeof setInterval> | undefined;
    const finish = () => {
      if (stopped) return;
      stopped = true;
      if (timer) clearInterval(timer);
      this.loads.delete(kind);
      this.onChange?.();
    };
    this.loads.set(kind, { stop: finish, state });
    this.onChange?.();

    const due = () => Math.min(total, Math.floor((config.rate * (performance.now() - state.startedAt)) / 1000));

    if (config.awaitWrites) {
      void (async () => {
        while (!stopped && state.done < total) {
          while (!stopped && state.done < due()) {
            await this.step(kind, config);
            state.done++;
          }
          await sleep(4);
        }
        finish();
      })();
    } else {
      // Fire and forget at a steady rate; group commit decides how many share a transaction.
      timer = setInterval(() => {
        const target = due();
        while (state.done < target) {
          void this.step(kind, config);
          state.done++;
        }
        if (state.done >= total) finish();
      }, 10);
    }
  }
}
