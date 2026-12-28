import { useEffect, useState } from 'react';
import type { SearchHit, Selector } from '@sqlive/core';
import { COMMENT_POPULATE, COMMENT_SORT, TASK_POPULATE, TASK_SORT } from '../data';
import type { Comment, CommentCollection, CommentRow, Task, TaskCollection, TaskRow } from '../data';

export const SEARCH_DEBOUNCE_MS = 120;
export const SEARCH_LIMIT = 50;

export type SearchOrder = 'relevance' | 'newest';

export type SearchResults = {
  text: string;
  order: SearchOrder;
  tasks: SearchHit<Task>[];
  tasksMs: number;
  /**
   * One hit per task, from the comments of the project: its best (or newest) matching comment and
   * their count. By relevance, tasks rank by their best comment's kind of match, then by how many
   * match.
   */
  groups: SearchHit<Comment>[];
  /** The tasks of `groups`, by id: one findByIds after the grouped search. */
  groupTasks: Map<number, TaskRow>;
  /** The authors of the comments in `groups`, by comment id. */
  groupAuthors: Map<number, CommentRow['author']>;
  groupsMs: number;
};

/**
 * What a search box in the playgrounds shows: tasks by title and last comment, within the list's
 * filters, and tasks of the project found through their comments. Runs a short pause after the
 * last keystroke. Not live: a new search runs when the text, the order or the filters change.
 */
export function useSearch({
  text,
  order,
  tasks,
  comments,
  selector,
  projectId,
}: {
  text: string;
  order: SearchOrder;
  tasks: TaskCollection;
  comments: CommentCollection;
  selector: Selector<Task>;
  projectId: number;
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
          selector: { project_id: projectId },
          groupBy: 'task_id',
          order: newest ? COMMENT_SORT : 'relevance',
          limit: SEARCH_LIMIT,
        });
        // Search hands back documents without their relations: one read each attaches them.
        const [found, withAuthors] = await Promise.all([
          tasks.findByIds(
            groups.map((hit) => hit.group as number),
            { populate: TASK_POPULATE }
          ),
          comments.findByIds(
            groups.map((hit) => hit.doc.id),
            { populate: COMMENT_POPULATE }
          ),
        ]);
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
          groupAuthors: new Map(withAuthors.map((comment) => [comment.id, comment.author])),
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
  }, [text, order, tasks, comments, selector, projectId]);

  /** Results of an earlier text or order, shown while the new search runs. */
  const stale = !!results && (results.text !== text || results.order !== order);
  return { results, error, stale };
}
