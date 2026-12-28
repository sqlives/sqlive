import { defineCollection, fromJsonSchema, t } from '../src';
import type { DocOf } from '../src';

/** An issue tracker task: listed by latest activity, filtered by nested and array fields. */
export const tasks = defineCollection({
  fields: {
    id: t.int(),
    project_id: t.int(),
    archived: t.boolean(),
    updated_at: t.int(),
    title: t.string(),
    status: t.string<'open' | 'review' | 'done'>(),
    priority: t.int().column(),
    unread: t.boolean(),
    starred: t.boolean().optional(),
    assignee: t.object({ id: t.int() }).nullable(),
    milestone: t.object({ id: t.int() }).optional(),
    labels: t.array(t.object({ id: t.int() })),
    watcher_keys: t.array(t.string()),
  },
  primaryKey: 'id',
  indexes: [
    ['project_id', 'archived', 'updated_at'],
    ['project_id', 'status', 'updated_at'],
  ],
});
export type Task = DocOf<typeof tasks>;

export const comments = defineCollection({
  fields: { id: t.string(), task_id: t.int(), created_at: t.int(), body: t.string() },
  primaryKey: 'id',
  indexes: [['task_id', 'created_at']],
});

/** Written as a JSON schema, the way an RxDB collection would be. */
export const jobs = fromJsonSchema({
  version: 0,
  primaryKey: 'id',
  type: 'object',
  properties: {
    id: { type: 'string', maxLength: 64 },
    name: { type: 'string', maxLength: 64 },
    status: { type: 'string', maxLength: 16 },
    run_at: { type: 'integer' },
    args: { type: 'object' },
  },
  required: ['id', 'name'],
  indexes: [['name', 'status', 'run_at']],
});

/** A collection with a computed column: contacts are searched by a folded name they do not store. */
export const contacts = defineCollection({
  fields: {
    id: t.int(),
    name: t.string(),
    visits: t.int(),
    tags: t.array(t.string()),
    name_key: t.computed(t.string(), (doc: { name: string }) => doc.name.trim().toLowerCase()),
    tag_count: t.computed(t.int(), (doc: { tags: string[] }) => doc.tags.length),
  },
  primaryKey: 'id',
  indexes: [['name_key']],
});

export const collections = { tasks, comments, jobs, contacts };
