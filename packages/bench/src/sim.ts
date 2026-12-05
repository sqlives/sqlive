import { compileQuery } from 'sqlive';
import type { Collection, Database } from 'sqlive';
import {
  catalogOf,
  COLORS,
  DEFAULT_PROJECT_ID,
  Generator,
  PROJECT_SEEDS,
  seedCatalog,
  seededLabelName,
  seededUserName,
  TASK_ID_SPAN,
  taskIdOf,
} from './data';
import type {
  CommentCollection,
  Collections,
  Comment,
  Label,
  Milestone,
  Project,
  Task,
  TaskCollection,
  User,
} from './data';

export type LoadKind = 'comments' | 'openTask' | 'patch' | 'archive' | 'remove' | 'relations';

/** The sustained loads, as the control panels list them. */
export const LOADS: { kind: LoadKind; label: string; hint: string }[] = [
  { kind: 'comments', label: 'New comments', hint: 'insert a comment + update its task (moves to the top)' },
  { kind: 'openTask', label: 'Comments on the open task', hint: 'comment list + the open task' },
  { kind: 'patch', label: 'Patch tasks', hint: 'unread / priority, order unchanged: fast path' },
  { kind: 'archive', label: 'Archive / unarchive', hint: 'a row leaves the page and comes back: requery' },
  { kind: 'remove', label: 'Remove + recreate tasks', hint: 'remove + insert' },
  {
    kind: 'relations',
    label: 'Edit labels & members',
    hint: 'rename / recolor / archive a label, rename a member: rows that show it change, no task is written',
  },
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

/**
 * Drives the database the way an app would: seeding, single events, and sustained load. Events go
 * to the project open in the app (`projectId`), as a user's own actions and the updates they get
 * pushed would.
 */
export class Simulator {
  readonly projects: Collection<Project>;
  readonly users: Collection<User>;
  readonly labels: Collection<Label>;
  readonly milestones: Collection<Milestone>;
  readonly tasks: TaskCollection;
  readonly comments: CommentCollection;
  /** The project open in the app. */
  projectId = DEFAULT_PROJECT_ID;
  /** Tasks per project. Their ids are dense from the project's first one (see `taskIdOf`). */
  private taskCounts = new Map<number, number>();
  private loads = new Map<LoadKind, { stop: () => void; state: LoadState }>();
  onChange?: () => void;

  constructor(
    readonly db: Database<Collections>,
    private readonly ctx: SimContext,
    private readonly hooks: SimHooks = {},
    readonly gen = new Generator()
  ) {
    this.projects = db.collection('projects');
    this.users = db.collection('users');
    this.labels = db.collection('labels');
    this.milestones = db.collection('milestones');
    this.tasks = db.collection('tasks');
    this.comments = db.collection('comments');
  }

  /** Tasks of the open project. */
  get taskCount() {
    return this.taskCounts.get(this.projectId) ?? 0;
  }

  /** Tasks of one project, as of the last restore or seed. */
  taskCountOf(projectId: number) {
    return this.taskCounts.get(projectId) ?? 0;
  }

  /** Tasks of every project. */
  get totalTasks() {
    let total = 0;
    this.taskCounts.forEach((count) => (total += count));
    return total;
  }

  /** Opens another project. The loads running go on, on that project. */
  setProject(projectId: number) {
    this.projectId = projectId;
    this.onChange?.();
  }

  /** A task of the open project, among its `within` newest-created ones. */
  private randomTask(within = Infinity) {
    return taskIdOf(this.projectId, 1 + this.gen.rand(Math.max(1, Math.min(within, this.taskCount))));
  }

  /**
   * Picks up where a persistent database left off: the fake data uses dense ids, so the simulator
   * needs the highest task id of each project to pick existing tasks and the highest comment id to
   * mint new ones.
   */
  async restore(): Promise<void> {
    // The id is the rowid, so each of these reads one row.
    const lastId = async (table: string, below = Number.MAX_SAFE_INTEGER) => {
      const [rows] = await this.db.driver.execute([
        { sql: `SELECT id FROM "${table}" WHERE id < ? ORDER BY id DESC LIMIT 1`, params: [below] },
      ]);
      return Number(rows[0]?.id || 0);
    };
    for (const project of PROJECT_SEEDS) {
      const first = taskIdOf(project.id, 0);
      this.taskCounts.set(project.id, Math.max(0, (await lastId('tasks', first + TASK_ID_SPAN)) - first));
    }
    // With other tabs writing too, each starts its comment ids at a random distance past the last
    // one, so two tabs adding comments do not overwrite each other's.
    const gap = this.db.driver.shared ? 1 + Math.floor(Math.random() * 2 ** 24) : 1;
    this.gen.bumpCommentSeq((await lastId('comments')) + gap);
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
    const id = open !== undefined && Math.random() < config.openShare ? open : this.randomTask(config.hotTasks);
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
    const id = visible.length && Math.random() < 0.8 ? visible[this.gen.rand(visible.length)] : this.randomTask();
    const t = this.begin();
    return this.track(this.tasks.patch(id, { unread: Math.random() < 0.5, priority: this.gen.rand(4) }), t);
  }

  /**
   * Changes a label or a member of the open project. No task is written: the rows that show it
   * change because their relations follow it. An archived label comes back a second later.
   */
  relationEvent() {
    const catalog = catalogOf(this.projectId);
    const t = this.begin();
    const roll = this.gen.rand(4);
    if (roll === 3) {
      const id = this.gen.pick(catalog.members);
      return this.track(this.users.patch(id, { name: `${seededUserName(id)} ${1 + this.gen.rand(99)}` }), t);
    }
    const id = this.gen.pick(catalog.labels);
    if (roll === 0) {
      return this.track(this.labels.patch(id, { name: `${seededLabelName(id)}·${1 + this.gen.rand(99)}` }), t);
    }
    if (roll === 1) return this.track(this.labels.patch(id, { color: this.gen.pick(COLORS) }), t);
    setTimeout(() => {
      const t2 = this.begin();
      void this.track(this.labels.patch(id, { archived: false }), t2);
    }, 1000);
    return this.track(this.labels.patch(id, { archived: true }), t);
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
   * Replaces every collection: the projects with their members, labels and milestones, then
   * `taskCount` tasks shared out between the projects, each project's first task the most recently
   * updated. Each project's first tasks get comments, as many tasks as its share of
   * `tasksWithComments`. Writes in chunks, so a million tasks never sit in memory at once.
   * `onProgress` gets the number of tasks written so far.
   */
  async seed(
    taskCount: number,
    tasksWithComments: number,
    commentsPerTask: number,
    onProgress?: (done: number) => void
  ) {
    const started = performance.now();
    await Promise.all([
      this.comments.removeWhere(),
      this.tasks.removeWhere(),
      this.milestones.removeWhere(),
      this.labels.removeWhere(),
      this.users.removeWhere(),
      this.projects.removeWhere(),
    ]);
    const catalog = seedCatalog();
    await Promise.all([
      this.projects.bulkUpsert(catalog.projects),
      this.users.bulkUpsert(catalog.users),
      this.labels.bulkUpsert(catalog.labels),
      this.milestones.bulkUpsert(catalog.milestones),
    ]);
    // Each project gets its share, rounded; the first takes what rounding leaves over.
    const counts = PROJECT_SEEDS.map((p) => Math.floor(taskCount * p.share));
    counts[0] += taskCount - counts.reduce((sum, n) => sum + n, 0);
    const CHUNK = 5000;
    const now = Date.now();
    const updatedAtOf = (n: number) => now - n * 60_000;
    let done = 0;
    let commentCount = 0;
    this.taskCounts.clear();
    for (const [i, project] of PROJECT_SEEDS.entries()) {
      const count = counts[i];
      for (let start = 1; start <= count; start += CHUNK) {
        const docs: Task[] = [];
        for (let n = start; n < Math.min(start + CHUNK, count + 1); n++) {
          docs.push(this.gen.task(taskIdOf(project.id, n), updatedAtOf(n)));
        }
        await this.tasks.bulkUpsert(docs);
        done += docs.length;
        onProgress?.(done);
      }
      this.taskCounts.set(project.id, count);
      let batch: Comment[] = [];
      for (let n = 1; n <= Math.min(Math.round(tasksWithComments * project.share), count); n++) {
        const last = updatedAtOf(n);
        const id = taskIdOf(project.id, n);
        for (let c = commentsPerTask - 1; c >= 0; c--) batch.push(this.gen.comment(id, last - c * 30_000));
        if (batch.length >= CHUNK) {
          await this.comments.bulkUpsert(batch);
          commentCount += batch.length;
          batch = [];
        }
      }
      if (batch.length) await this.comments.bulkUpsert(batch);
      commentCount += batch.length;
    }
    return { ms: performance.now() - started, tasks: taskCount, comments: commentCount };
  }

  /** Re-upserts N random tasks of the open project in one call, like a sync replay after a reconnect. */
  async replay(count: number) {
    const t = this.begin();
    const docs: Task[] = [];
    for (let i = 0; i < Math.min(count, this.taskCount); i++) {
      docs.push(this.gen.task(this.randomTask(), this.gen.nextTimestamp()));
    }
    await this.track(this.tasks.bulkUpsert(docs), t);
    return performance.now() - t;
  }

  async markAllRead() {
    const t = this.begin();
    const changed = await this.track(
      this.tasks.update({ selector: { project_id: this.projectId, unread: true } }, { $set: { unread: false } }),
      t
    );
    return { ms: performance.now() - t, changed: changed?.length || 0 };
  }

  // ------------------------------------------------------------------ settings: deleting a record

  /**
   * Deletes a project and everything in it, in one transaction: its tasks, their comments, its
   * labels and milestones, and its id from every member.
   */
  async removeProject(projectId: number) {
    const members = await this.users.find({ selector: { project_ids: { $in: [projectId] } } });
    await this.db.batch((tx) => {
      tx.collection('comments').removeWhere({ selector: { project_id: projectId } });
      tx.collection('tasks').removeWhere({ selector: { project_id: projectId } });
      tx.collection('labels').removeWhere({ selector: { project_id: projectId } });
      tx.collection('milestones').removeWhere({ selector: { project_id: projectId } });
      for (const user of members) {
        tx.collection('users').patch(user.id, { project_ids: user.project_ids.filter((id) => id !== projectId) });
      }
      tx.collection('projects').remove(projectId);
    });
    this.taskCounts.delete(projectId);
    this.onChange?.();
  }

  /** Deletes a user: the tasks assigned to them become unassigned. Their comments keep `author_id`. */
  async removeUser(userId: number) {
    await this.db.batch((tx) => {
      tx.collection('tasks').update({ selector: { assignee_id: userId } }, { $set: { assignee_id: null } });
      tx.collection('users').remove(userId);
    });
  }

  /** Deletes a milestone: the tasks in it no longer have one. */
  async removeMilestone(milestoneId: number) {
    await this.db.batch((tx) => {
      tx.collection('tasks').update({ selector: { milestone_id: milestoneId } }, { $set: { milestone_id: null } });
      tx.collection('milestones').remove(milestoneId);
    });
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
      case 'relations':
        return this.relationEvent();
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
