import type { SqlJsonSchema } from '../src';

/** Sorts newest first as a plain ascending string: the timestamp counted down, then the id. */
export const sortKey = (timestamp: number, id: number): string =>
  `${String(9_999_999_999_999 - timestamp).padStart(13, '0')}:${String(id).padStart(10, '0')}`;

/** A chat inbox: the list is sorted by latest activity and filtered by nested and array fields. */
export const inboxSchema: SqlJsonSchema = {
  version: 0,
  primaryKey: 'pk',
  type: 'object',
  properties: {
    pk: { type: 'string', maxLength: 32 },
    id: { type: 'integer' },
    company_id: { type: 'integer' },
    is_block: { type: 'boolean' },
    sort_timestamp: { type: 'integer' },
    sort_key: { type: 'string', maxLength: 24 },
    full_name: { type: 'string' },
    is_read: { type: 'boolean' },
    have_phone: { type: 'boolean' },
    sentiment_score: { type: 'integer' },
    seller: { type: ['object', 'null'], properties: { id: { type: 'integer' } } },
    segment: { type: 'object', properties: { id: { type: 'integer' } } },
    tags: { type: 'array', items: { type: 'object', properties: { id: { type: 'integer' } } } },
    channel_keys: { type: 'array', items: { type: 'string' } },
  },
  required: ['pk', 'id', 'company_id'],
  indexes: [
    ['company_id', 'is_block', 'sort_key'],
    ['company_id', 'sort_timestamp'],
  ],
};

export const messageSchema: SqlJsonSchema = {
  version: 0,
  primaryKey: 'pk',
  type: 'object',
  properties: {
    pk: { type: 'string', maxLength: 32 },
    inbox_id: { type: 'integer' },
    sort_timestamp_desc: { type: 'integer' },
    text: { type: 'string' },
  },
  required: ['pk', 'inbox_id'],
  indexes: [['inbox_id', 'sort_timestamp_desc']],
};

export const taskSchema: SqlJsonSchema = {
  version: 0,
  primaryKey: 'id',
  type: 'object',
  properties: {
    id: { type: 'string', maxLength: 64 },
    name: { type: 'string', maxLength: 64 },
    status: { type: 'string', maxLength: 16 },
    next_attempt_timestamp: { type: 'integer' },
    kwargs: { type: 'object' },
  },
  required: ['id', 'name'],
  indexes: [['name', 'status', 'next_attempt_timestamp']],
};

export const schemas = { inboxes: inboxSchema, messages: messageSchema, tasks: taskSchema };
