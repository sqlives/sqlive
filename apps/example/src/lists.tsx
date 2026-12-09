import { useVirtualizer } from '@tanstack/react-virtual';
import { memo, Profiler, ReactNode, useEffect, useLayoutEffect, useRef } from 'react';
import { markTaskCommit, metrics, PRIORITY_NAMES } from '@sqlive/bench';
import type { CommentRow as Comment, TaskRow as Task } from '@sqlive/bench';

export const uiOptions = { flash: true };

/** Counts renders of one row and flashes it, so a row that re-rendered without changing shows up. */
const useRowRender = (kind: 'task' | 'comment', dep: unknown) => {
  const count = useRef(0);
  const ref = useRef<HTMLDivElement>(null);
  count.current++;
  metrics.rowRenders[kind]++;
  useLayoutEffect(() => {
    if (uiOptions.flash && count.current > 1) {
      ref.current?.animate([{ backgroundColor: 'var(--flash)' }, { backgroundColor: 'transparent' }], {
        duration: 500,
      });
    }
  }, [dep]);
  return { ref, renders: count.current };
};

const timeLabel = (ts: number) => {
  const d = new Date(ts);
  const two = (n: number) => String(n).padStart(2, '0');
  return `${two(d.getHours())}:${two(d.getMinutes())}:${two(d.getSeconds())}`;
};

const TaskRow = memo(function TaskRow({
  task,
  selected,
  onSelect,
}: {
  task: Task;
  selected: boolean;
  onSelect: (id: number) => void;
}) {
  const { ref, renders } = useRowRender('task', task);
  // Attached by the live query (`populate`): a renamed member or label re-renders this row.
  const assignee = task.assignee?.name;
  return (
    <div
      ref={ref}
      className={`task-row${selected ? ' selected' : ''}${task.unread ? ' unread' : ''}`}
      onClick={() => onSelect(task.id)}
    >
      <div className={`avatar status-${task.status}`}>{assignee ? assignee[0] : '–'}</div>
      <div className="task-main">
        <div className="task-top">
          <span className="name">{task.title}</span>
          <span className="time">{timeLabel(task.updated_at)}</span>
        </div>
        <div className="task-bottom">
          <span className="preview">{task.last_comment}</span>
          {task.unread && <span className="dot" />}
        </div>
        <div className="chips">
          <span className="chip status">{task.status}</span>
          <span className="chip">{PRIORITY_NAMES[task.priority]}</span>
          {assignee && <span className="chip">{assignee}</span>}
          {task.milestone && <span className="chip milestone">{task.milestone.name}</span>}
          {task.labels.map((label) => (
            <span key={label.id} className="chip label" style={{ background: label.color }}>
              {label.name}
            </span>
          ))}
          {task.tags.map((tag) => (
            <span key={`t-${tag}`} className="chip tag">
              #{tag}
            </span>
          ))}
          {task.phones.map((phone, i) => (
            <span key={`p-${i}`} className="chip phone">
              {phone}
            </span>
          ))}
          <span className="renders" title="Times this row rendered">
            #{task.id} · r{renders}
          </span>
        </div>
      </div>
    </div>
  );
});

/** Distance from the edge, in px, at which older comments are requested. */
const LOAD_AHEAD_PX = 400;
/** Fixed, so the virtualizer places rows without measuring them. */
export const TASK_ROW_HEIGHT = 78;

/**
 * Only the rows on screen (plus overscan) are in the DOM. Rows come from `getTask(index)`; an index
 * the live query does not cover yet renders as a skeleton.
 */
export const TaskList = memo(function TaskList({
  rowCount,
  getTask,
  hasMore,
  selectedId,
  onSelect,
  onRangeChange,
  resetKey,
  footer,
}: {
  rowCount: number;
  getTask: (index: number) => Task | undefined;
  hasMore: boolean;
  selectedId?: number;
  onSelect: (id: number) => void;
  onRangeChange: (start: number, stop: number) => void;
  /** A new value scrolls back to the top: another filter is another list. */
  resetKey: string;
  footer?: ReactNode;
}) {
  const scrollRef = useRef<HTMLDivElement>(null);
  // One extra row at the end: a skeleton while there is more, else the footer.
  const count = rowCount ? rowCount + 1 : 0;
  const virtualizer = useVirtualizer({
    count,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => TASK_ROW_HEIGHT,
    overscan: 10,
  });
  const items = virtualizer.getVirtualItems();
  const start = items[0]?.index ?? 0;
  const stop = Math.min(items.at(-1)?.index ?? 0, Math.max(rowCount - (hasMore ? 0 : 1), 0));

  useEffect(() => onRangeChange(start, stop), [start, stop, onRangeChange]);
  useEffect(() => {
    scrollRef.current?.scrollTo({ top: 0 });
  }, [resetKey]);

  return (
    <Profiler
      id="task"
      onRender={(_id, _phase, actualDuration) => {
        metrics.renders.task++;
        metrics.renderMs.task.push(actualDuration);
        markTaskCommit();
      }}
    >
      <div className="list" ref={scrollRef}>
        <div style={{ height: virtualizer.getTotalSize(), position: 'relative' }}>
          {items.map((row) => {
            const task = row.index < rowCount ? getTask(row.index) : undefined;
            return (
              <div
                key={task ? task.id : `row-${row.index}`}
                className="virtual-row"
                style={{ transform: `translateY(${row.start}px)` }}
              >
                {task ? (
                  <TaskRow task={task} selected={task.id === selectedId} onSelect={onSelect} />
                ) : row.index < rowCount || hasMore ? (
                  <div className="task-row skeleton">#{row.index}</div>
                ) : (
                  <div className="list-footer">{footer}</div>
                )}
              </div>
            );
          })}
        </div>
      </div>
    </Profiler>
  );
});

const CommentRow = memo(function CommentRow({ comment, mine }: { comment: Comment; mine: boolean }) {
  const { ref, renders } = useRowRender('comment', comment);
  return (
    <div ref={ref} className={`msg ${mine ? 'out' : 'in'}`}>
      <div className="bubble">
        {comment.body}
        <span className="msg-meta">
          {comment.author?.name ?? `#${comment.author_id}`} · {timeLabel(comment.created_at)} · r{renders}
        </span>
      </div>
    </div>
  );
});

export const CommentList = memo(function CommentList({
  comments,
  me,
  onTopReached,
  header,
}: {
  comments: Comment[];
  me: number;
  onTopReached?: () => void;
  header?: ReactNode;
}) {
  const scroller = useRef<HTMLDivElement>(null);
  const pinned = useRef(true);
  const prev = useRef<{ oldest?: number; height: number }>({ height: 0 });
  // Newest first from the query; shown oldest at the top like a thread.
  const ordered = [...comments].reverse();
  const oldest = ordered[0]?.id;
  useLayoutEffect(() => {
    const el = scroller.current;
    if (!el) return;
    if (pinned.current) {
      el.scrollTop = el.scrollHeight;
    } else if (prev.current.oldest !== undefined && oldest !== prev.current.oldest) {
      // Older comments were prepended: keep what the user is looking at in place.
      el.scrollTop += el.scrollHeight - prev.current.height;
    }
    prev.current = { oldest, height: el.scrollHeight };
  }, [comments]);
  return (
    <Profiler
      id="comment"
      onRender={(_id, _phase, actualDuration) => {
        metrics.renders.comment++;
        metrics.renderMs.comment.push(actualDuration);
      }}
    >
      <div
        className="messages"
        ref={scroller}
        onScroll={(e) => {
          const el = e.currentTarget;
          pinned.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
          if (el.scrollTop < LOAD_AHEAD_PX) onTopReached?.();
        }}
      >
        {header && <div className="list-footer">{header}</div>}
        {ordered.map((comment) => (
          <CommentRow key={comment.id} comment={comment} mine={comment.author_id === me} />
        ))}
      </div>
    </Profiler>
  );
});
