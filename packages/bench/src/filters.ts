import { ME, STATUSES } from './data';
import type { ProjectCatalog, Status } from './data';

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

/** The tasks of one project that match `filters`. Every list and search is within one project. */
export const buildTaskSelector = (projectId: number, filters: TaskFilters): any => {
  const selector: any = { project_id: projectId, archived: { $eq: !!filters.archived } };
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

/** The items of `list` at these positions, skipping the ones a small project does not have. */
const at = (list: number[], ...positions: number[]) => positions.filter((i) => i < list.length).map((i) => list[i]);

export type FilterPreset = { key: string; label: string; filters: (catalog: ProjectCatalog) => TaskFilters };

/**
 * Presets pick labels, milestones and members by their place in the project (its first label, its
 * second milestone), so each preset means the same on every project.
 */
export const FILTER_PRESETS: FilterPreset[] = [
  { key: 'none', label: 'No filter', filters: () => ({}) },
  { key: 'status', label: 'One value: status = open', filters: () => ({ statuses: ['open'] }) },
  {
    key: 'status-in',
    label: 'IN: status in review, in_progress',
    filters: () => ({ statuses: ['review', 'in_progress'] }),
  },
  { key: 'label', label: 'Array: the first label', filters: (c) => ({ labels: at(c.labels, 0) }) },
  { key: 'labels', label: 'Array: any of 3 labels', filters: (c) => ({ labels: at(c.labels, 0, 1, 2) }) },
  {
    key: 'and',
    label: 'Label + milestone + assignee',
    filters: (c) => ({ labels: at(c.labels, 0), milestones: at(c.milestones, 1), assignees: at(c.members, 0) }),
  },
  {
    key: 'and-many',
    label: 'Many labels, milestones, assignees',
    filters: (c) => ({
      labels: at(c.labels, 0, 1, 2),
      milestones: at(c.milestones, 1, 2),
      assignees: at(c.members, 0, 1),
    }),
  },
  {
    key: 'mine',
    label: 'Mine or unassigned, unread',
    filters: () => ({ ownership: ['mine', 'unassigned'], unreadOnly: true, me: ME }),
  },
  {
    key: 'heavy',
    label: 'Everything at once',
    filters: (c) => ({
      labels: at(c.labels, 0, 1, 2),
      milestones: at(c.milestones, 0, 1, 2),
      assignees: at(c.members, 0, 1, 2),
      watchers: at(c.members, 0, 1, 2, 3),
      statuses: ['open', 'in_progress'],
      priorities: [1, 2, 3],
    }),
  },
  {
    key: 'rare',
    label: 'Rare: common parts, tiny intersection',
    filters: (c) => ({
      labels: at(c.labels, 4),
      watchers: at(c.members, 5),
      milestones: at(c.milestones, 3),
      assignees: at(c.members, 3),
      statuses: ['review'],
      priorities: [3],
    }),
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

/** A random combination within a project, for switching filters under load. */
export const randomFilters = (catalog: ProjectCatalog): TaskFilters => {
  const some = <T>(items: readonly T[], p: number) => items.filter(() => Math.random() < p);
  const filters: TaskFilters = {
    labels: some(catalog.labels, 0.25),
    milestones: some(catalog.milestones, 0.25),
    assignees: some(catalog.members, 0.2),
    statuses: some(STATUSES, 0.2),
    unreadOnly: Math.random() < 0.2,
  };
  if (Math.random() < 0.25) {
    filters.ownership = some(['mine', 'unassigned'] as const, 0.6);
    filters.me = ME;
  }
  return filters;
};
