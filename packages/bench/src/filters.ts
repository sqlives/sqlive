import { LABELS, MILESTONES, PROJECT_ID, STATUSES, USERS } from './data';
import type { Status } from './data';

export type TaskFilters = {
  /** One indexed column, one or several values. */
  statuses?: Status[];
  priorities?: number[];
  assignees?: number[];
  milestones?: number[];
  /** Any of these labels (an array field). */
  labels?: number[];
  /** Watched by any of these users (an array field). */
  watchers?: number[];
  /** `mine` and `unassigned` together mean either. */
  ownership?: ('mine' | 'unassigned')[];
  unreadOnly?: boolean;
  archived?: boolean;
  me?: number;
};

/** "Me" for the `mine` filter. */
export const ME = USERS[0].id;

export const buildTaskSelector = (filters: TaskFilters): any => {
  const selector: any = { project_id: PROJECT_ID, archived: { $eq: !!filters.archived } };
  if (filters.statuses?.length) {
    selector.status = filters.statuses.length === 1 ? filters.statuses[0] : { $in: filters.statuses };
  }
  if (filters.priorities?.length) selector.priority = { $in: filters.priorities };
  if (filters.assignees?.length) selector.assignee_id = { $in: filters.assignees };
  if (filters.milestones?.length) selector.milestone_id = { $in: filters.milestones };
  if (filters.labels?.length) selector.label_ids = { $in: filters.labels };
  if (filters.watchers?.length) selector.watcher_ids = { $in: filters.watchers };
  if (filters.ownership?.length) {
    const mine = filters.ownership.includes('mine') ? (filters.me ?? ME) : undefined;
    const unassigned = filters.ownership.includes('unassigned');
    if (mine !== undefined && unassigned) {
      selector.$or = [{ assignee_id: { $eq: mine } }, { assignee_id: { $eq: null } }];
    } else if (unassigned) {
      selector.$and = [{ assignee_id: { $eq: null } }];
    } else if (mine !== undefined) {
      selector.$and = [{ assignee_id: { $eq: mine } }];
    }
  }
  if (filters.unreadOnly) selector.unread = true;
  return selector;
};

export const FILTER_PRESETS: { key: string; label: string; filters: TaskFilters }[] = [
  { key: 'none', label: 'No filter', filters: {} },
  { key: 'status', label: 'One value: status = open', filters: { statuses: ['open'] } },
  { key: 'status-in', label: 'IN: status in review, in_progress', filters: { statuses: ['review', 'in_progress'] } },
  { key: 'label', label: 'Array: label = bug', filters: { labels: [1] } },
  { key: 'labels', label: 'Array: any of 3 labels', filters: { labels: [1, 2, 3] } },
  {
    key: 'and',
    label: 'Label + milestone + assignee',
    filters: { labels: [1], milestones: [2], assignees: [1] },
  },
  {
    key: 'and-many',
    label: 'Many labels, milestones, assignees',
    filters: { labels: [1, 2, 3], milestones: [2, 3], assignees: [1, 2] },
  },
  {
    key: 'mine',
    label: 'Mine or unassigned, unread',
    filters: { ownership: ['mine', 'unassigned'], unreadOnly: true, me: ME },
  },
  {
    key: 'heavy',
    label: 'Everything at once',
    filters: {
      labels: [1, 2, 3],
      milestones: [1, 2, 3],
      assignees: [1, 2, 3],
      watchers: [1, 2, 3, 4],
      statuses: ['open', 'in_progress'],
      priorities: [1, 2, 3],
    },
  },
  {
    key: 'rare',
    label: 'Rare: common parts, tiny intersection',
    filters: { labels: [5], watchers: [6], milestones: [4], assignees: [4], statuses: ['review'], priorities: [3] },
  },
];

/** Adds `value` to the list, or takes it out if it is there. */
export const toggle = <T>(list: T[] | undefined, value: T): T[] => {
  const current = list || [];
  return current.includes(value) ? current.filter((v) => v !== value) : [...current, value];
};

/** How many filter values are on, for a "Filters (3)" badge. */
export const activeFilterCount = (filters: TaskFilters) =>
  (filters.statuses?.length || 0) +
  (filters.priorities?.length || 0) +
  (filters.assignees?.length || 0) +
  (filters.milestones?.length || 0) +
  (filters.labels?.length || 0) +
  (filters.watchers?.length || 0) +
  (filters.ownership?.length || 0) +
  (filters.unreadOnly ? 1 : 0) +
  (filters.archived ? 1 : 0);

/** A random combination, for switching filters under load. */
export const randomFilters = (): TaskFilters => {
  const some = <T>(items: readonly T[], p: number) => items.filter(() => Math.random() < p);
  const filters: TaskFilters = {
    labels: some(
      LABELS.map((l) => l.id),
      0.25
    ),
    milestones: some(
      MILESTONES.map((m) => m.id),
      0.25
    ),
    assignees: some(
      USERS.map((u) => u.id),
      0.2
    ),
    statuses: some(STATUSES, 0.2),
    unreadOnly: Math.random() < 0.2,
  };
  if (Math.random() < 0.25) {
    filters.ownership = some(['mine', 'unassigned'] as const, 0.6);
    filters.me = ME;
  }
  return filters;
};
