import { memo } from 'react';
import type { Selector, SearchHit, TextRange } from '@sqlive/core';
import { markParts } from '@sqlive/bench';
import type { Comment, CommentCollection, Task, TaskCollection, TaskRow, User } from '@sqlive/bench';
import { SEARCH_LIMIT, useSearch } from '@sqlive/bench/react';
import type { SearchOrder } from '@sqlive/bench/react';

/** A field with its matches in `<mark>`; with `length`, a snippet around the first one. */
const Marked = ({ text, ranges, length }: { text: string; ranges?: TextRange[]; length?: number }) => (
  <>{markParts(text, ranges, length).map((part, i) => (part.mark ? <mark key={i}>{part.text}</mark> : part.text))}</>
);

const TaskHitRow = memo(function TaskHitRow({
  hit,
  selected,
  onSelect,
}: {
  hit: SearchHit<Task>;
  selected: boolean;
  onSelect: (id: number) => void;
}) {
  const task = hit.doc;
  return (
    <div className={`hit-row${selected ? ' selected' : ''}`} onClick={() => onSelect(task.id)}>
      <div className="hit-top">
        <span className="name">
          <Marked text={task.title} ranges={hit.ranges.title} />
        </span>
        <span className="hit-meta">
          {hit.by} · {hit.fields.join(', ')}
          {hit.score ? ` · ${hit.score.toFixed(2)}` : ''}
        </span>
      </div>
      <div className="preview">
        <Marked text={task.last_comment} ranges={hit.ranges.last_comment} length={70} />
      </div>
      {(task.tags.length > 0 || task.phones.length > 0) && (
        <div className="chips">
          {/* An array's matches are keyed by item: `tags.0`, `phones.1` */}
          {task.tags.map((tag, i) => (
            <span key={`t-${i}`} className="chip tag">
              #<Marked text={tag} ranges={hit.ranges[`tags.${i}`]} />
            </span>
          ))}
          {task.phones.map((phone, i) => (
            <span key={`p-${i}`} className="chip phone">
              <Marked text={phone} ranges={hit.ranges[`phones.${i}`]} />
            </span>
          ))}
        </div>
      )}
      <div className="hit-meta">
        #{task.id} · {task.status}
      </div>
    </div>
  );
});

const GroupRow = memo(function GroupRow({
  hit,
  task,
  author,
  selected,
  onSelect,
}: {
  hit: SearchHit<Comment>;
  task?: TaskRow;
  author?: User | null;
  selected: boolean;
  onSelect: (id: number) => void;
}) {
  const comment = hit.doc;
  return (
    <div className={`hit-row${selected ? ' selected' : ''}`} onClick={() => onSelect(comment.task_id)}>
      <div className="hit-top">
        <span className="name">{task ? task.title : `#${comment.task_id}`}</span>
        <span className="hit-meta">
          {hit.count} matching comment{hit.count === 1 ? '' : 's'}
        </span>
      </div>
      <div className="preview">
        <Marked text={comment.body} ranges={hit.ranges.body} length={70} />
      </div>
      <div className="hit-meta">
        #{comment.task_id} · {author?.name ?? `#${comment.author_id}`} · comment #{comment.id}
      </div>
    </div>
  );
});

const more = (n: number) => `${n}${n === SEARCH_LIMIT ? '+' : ''}`;

/** Tasks found by title or last comment (within the filters), then tasks found through comments. */
export function SearchResults({
  text,
  order,
  tasks,
  comments,
  selector,
  projectId,
  selectedId,
  onSelect,
}: {
  text: string;
  order: SearchOrder;
  tasks: TaskCollection;
  comments: CommentCollection;
  selector: Selector<Task>;
  projectId: number;
  selectedId?: number;
  onSelect: (id: number) => void;
}) {
  const { results, error, stale } = useSearch({ text, order, tasks, comments, selector, projectId });
  return (
    <div className={`search-results${stale ? ' stale' : ''}`}>
      {error && <div className="error">{error}</div>}
      {!results ? (
        <div className="list-footer">Searching…</div>
      ) : (
        <>
          <div className="search-heading">
            Tasks · {more(results.tasks.length)} · {results.tasksMs.toFixed(1)} ms
            <span>title and tags (words + substring), last comment, phones (digits) · within the filters</span>
          </div>
          {results.tasks.map((hit) => (
            <TaskHitRow key={hit.key} hit={hit} selected={hit.doc.id === selectedId} onSelect={onSelect} />
          ))}
          {!results.tasks.length && <div className="list-footer">No task matches</div>}
          <div className="search-heading">
            Comments, by task · {more(results.groups.length)} · {results.groupsMs.toFixed(1)} ms
            <span>{order === 'newest' ? 'newest comment first' : 'best match first, then most matching comments'}</span>
          </div>
          {results.groups.map((hit) => (
            <GroupRow
              key={hit.key}
              hit={hit}
              task={results.groupTasks.get(hit.group as number)}
              author={results.groupAuthors.get(hit.doc.id)}
              selected={hit.group === selectedId}
              onSelect={onSelect}
            />
          ))}
          {!results.groups.length && <div className="list-footer">No comment matches</div>}
        </>
      )}
    </div>
  );
}
