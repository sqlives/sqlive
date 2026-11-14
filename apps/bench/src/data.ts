import type { SqlJsonSchema } from 'sqlive';

/**
 * The bench dataset: an issue tracker. Tasks are listed by latest activity and filtered every way a
 * real list is — an equality on an indexed column, an IN over several values, a nullable reference,
 * and arrays of ids. A new comment moves its task to the top of the list.
 */
export const PROJECT_ID = 1;

export type Named = { id: number; name: string };

export const STATUSES = ['open', 'in_progress', 'review', 'done'] as const;
export type Status = (typeof STATUSES)[number];
export const PRIORITIES = [0, 1, 2, 3] as const;
export const PRIORITY_NAMES = ['low', 'normal', 'high', 'urgent'];

export const USERS: Named[] = [
  { id: 1, name: 'Ada' },
  { id: 2, name: 'Linus' },
  { id: 3, name: 'Grace' },
  { id: 4, name: 'Ken' },
  { id: 5, name: 'Barbara' },
  { id: 6, name: 'Dennis' },
];

export const MILESTONES: Named[] = [
  { id: 1, name: 'v1.0' },
  { id: 2, name: 'v1.1' },
  { id: 3, name: 'v2.0' },
  { id: 4, name: 'backlog' },
];

export const LABELS: Named[] = [
  { id: 1, name: 'bug' },
  { id: 2, name: 'feature' },
  { id: 3, name: 'docs' },
  { id: 4, name: 'perf' },
  { id: 5, name: 'security' },
  { id: 6, name: 'ux' },
  { id: 7, name: 'infra' },
  { id: 8, name: 'wontfix' },
];

export const nameOf = (list: Named[], id: number | null | undefined) => list.find((item) => item.id === id)?.name;

export type Task = {
  pk: string;
  id: number;
  project_id: number;
  archived: boolean;
  updated_at: number;
  sort_key: string;
  title: string;
  status: Status;
  priority: number;
  unread: boolean;
  assignee_id: number | null;
  milestone_id: number | null;
  label_ids: number[];
  watcher_ids: number[];
  comment_count: number;
  last_comment: string;
};

export type Comment = {
  pk: string;
  id: number;
  task_id: number;
  created_at: number;
  /** `-created_at`, so the newest comments come first from an ascending index. */
  created_desc: number;
  author_id: number;
  body: string;
};

/** Sorts newest first as a plain ascending string: the timestamp counted down, then the id. */
export const sortKey = (timestamp: number, id: number): string =>
  `${String(9_999_999_999_999 - timestamp).padStart(13, '0')}:${String(id).padStart(10, '0')}`;

export const taskSchema: SqlJsonSchema = {
  version: 0,
  primaryKey: 'pk',
  type: 'object',
  properties: {
    pk: { type: 'string', maxLength: 16 },
    id: { type: 'integer' },
    project_id: { type: 'integer' },
    archived: { type: 'boolean' },
    updated_at: { type: 'integer' },
    sort_key: { type: 'string', maxLength: 24 },
    title: { type: 'string' },
    status: { type: 'string', maxLength: 16 },
    priority: { type: 'integer' },
    unread: { type: 'boolean' },
    assignee_id: { type: ['integer', 'null'] },
    milestone_id: { type: ['integer', 'null'] },
    label_ids: { type: 'array', items: { type: 'integer' } },
    watcher_ids: { type: 'array', items: { type: 'integer' } },
    comment_count: { type: 'integer' },
    last_comment: { type: 'string' },
  },
  required: ['pk', 'id', 'project_id'],
  indexes: [['project_id', 'archived', 'sort_key']],
};

export const commentSchema: SqlJsonSchema = {
  version: 0,
  primaryKey: 'pk',
  type: 'object',
  properties: {
    pk: { type: 'string', maxLength: 16 },
    id: { type: 'integer' },
    task_id: { type: 'integer' },
    created_at: { type: 'integer' },
    created_desc: { type: 'integer' },
    author_id: { type: 'integer' },
    body: { type: 'string' },
  },
  required: ['pk', 'id', 'task_id'],
  indexes: [['task_id', 'created_desc']],
};

export const schemas = { tasks: taskSchema, comments: commentSchema };

const VERBS = [
  'Fix',
  'Add',
  'Remove',
  'Refactor',
  'Speed up',
  'Document',
  'Test',
  'Redesign',
  'Investigate',
  'Migrate',
];
const NOUNS = [
  'login flow',
  'search index',
  'export to CSV',
  'dark mode',
  'websocket reconnect',
  'image upload',
  'billing page',
  'rate limiter',
  'onboarding',
  'cache invalidation',
  'date picker',
  'audit log',
];
const REMARKS = [
  'Can reproduce on main.',
  'Looks good to me.',
  'This regressed in the last release.',
  'Needs a test before we merge.',
  'I will pick this up tomorrow.',
  'Blocked on the API change.',
  'Is this still relevant?',
  'Pushed a fix, please take another look.',
  'Customers keep asking about this one.',
  'Moving to the next milestone.',
];

/** Seedable, so the node benchmark measures the same rows on every run. */
export type Random = () => number;
export const createRandom = (seed: number): Random => {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 4294967296;
  };
};

export const taskPk = (id: number) => String(id);
export const commentPk = (id: number) => id.toString(36);

export class Generator {
  private commentSeq = 1;
  private lastTs = 0;

  constructor(private readonly random: Random = Math.random) {}

  rand(n: number) {
    return Math.floor(this.random() * n);
  }

  pick<T>(items: readonly T[]): T {
    return items[this.rand(items.length)];
  }

  chance(p: number) {
    return this.random() < p;
  }

  /** Strictly increasing, so two events in the same millisecond still order deterministically. */
  nextTimestamp() {
    this.lastTs = Math.max(this.lastTs + 1, Date.now());
    return this.lastTs;
  }

  remark() {
    return this.pick(REMARKS);
  }

  task(id: number, updatedAt: number): Task {
    return {
      pk: taskPk(id),
      id,
      project_id: PROJECT_ID,
      archived: false,
      updated_at: updatedAt,
      sort_key: sortKey(updatedAt, id),
      title: `${this.pick(VERBS)} ${this.pick(NOUNS)}`,
      // Skewed like a real tracker: most tasks are open or done, few in review.
      status: this.pick([
        'open',
        'open',
        'open',
        'in_progress',
        'in_progress',
        'review',
        'done',
        'done',
        'done',
        'done',
      ]),
      priority: this.pick([0, 1, 1, 1, 2, 2, 3]),
      unread: this.chance(0.4),
      assignee_id: this.chance(0.7) ? this.pick(USERS).id : null,
      milestone_id: this.chance(0.75) ? this.pick(MILESTONES).id : null,
      label_ids: LABELS.filter(() => this.chance(0.15)).map((label) => label.id),
      watcher_ids: USERS.filter(() => this.chance(0.1)).map((user) => user.id),
      comment_count: 0,
      last_comment: this.remark(),
    };
  }

  comment(taskId: number, createdAt: number, body = this.remark()): Comment {
    const id = this.commentSeq++;
    return {
      pk: commentPk(id),
      id,
      task_id: taskId,
      created_at: createdAt,
      created_desc: -createdAt,
      author_id: this.pick(USERS).id,
      body,
    };
  }

  /** Comment ids keep counting past whatever a previous run left in a persistent database. */
  bumpCommentSeq(minNext: number) {
    this.commentSeq = Math.max(this.commentSeq, minNext);
  }
}
