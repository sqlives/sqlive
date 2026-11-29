import { useEffect, useState } from 'react';
import type { Collection, SearchHit, Selector } from 'sqlive';
import { COMMENT_SORT, TASK_SORT } from '../data';
import type { Comment, Task } from '../data';

export const SEARCH_DEBOUNCE_MS = 120;
export const SEARCH_LIMIT = 50;

export type SearchOrder = 'relevance' | 'newest';

export type SearchResults = {
  text: string;
  order: SearchOrder;
  tasks: SearchHit<Task>[];
  tasksMs: number;
  /**
   * One hit per task, from the comments: its best (or newest) matching comment and their count.
   * By relevance, tasks rank by their best comment's kind of match, then by how many match.
   */
  groups: SearchHit<Comment>[];
  /** The tasks of `groups`, by id: one findByIds after the grouped search. */
  groupTasks: Map<number, Task>;
  groupsMs: number;
};

/**
 * What a search box in the playgrounds shows: tasks by title and last comment, within the list's
 * filters, and tasks found through their comments. Runs a short pause after the last keystroke.
 * Not live: a new search runs when the text, the order or the filters change.
 */
export function useSearch({
  text,
  order,
  tasks,
  comments,
  selector,
}: {
  text: string;
  order: SearchOrder;
  tasks: Collection<Task>;
  comments: Collection<Comment>;
  selector: Selector<Task>;
}) {
  const [results, setResults] = useState<SearchResults>();
  const [error, setError] = useState<string>();

  useEffect(() => {
    if (!text.trim()) {
      setResults(undefined);
      return;
    }
    let alive = true;
    const timer = setTimeout(async () => {
      try {
        const newest = order === 'newest';
        let at = performance.now();
        const taskHits = await tasks.search(text, {
          selector,
          limit: SEARCH_LIMIT,
          order: newest ? TASK_SORT : 'relevance',
        });
        const tasksMs = performance.now() - at;
        at = performance.now();
        const groups = await comments.search(text, {
          groupBy: 'task_id',
          order: newest ? COMMENT_SORT : 'relevance',
          limit: SEARCH_LIMIT,
        });
        const found = await tasks.findByIds(groups.map((hit) => hit.group as number));
        const groupsMs = performance.now() - at;
        if (!alive) return;
        setError(undefined);
        setResults({
          text,
          order,
          tasks: taskHits,
          tasksMs,
          groups,
          groupTasks: new Map(found.map((task) => [task.id, task])),
          groupsMs,
        });
      } catch (err: any) {
        if (alive) setError(err?.message || String(err));
      }
    }, SEARCH_DEBOUNCE_MS);
    return () => {
      alive = false;
      clearTimeout(timer);
    };
  }, [text, order, tasks, comments, selector]);

  /** Results of an earlier text or order, shown while the new search runs. */
  const stale = !!results && (results.text !== text || results.order !== order);
  return { results, error, stale };
}
