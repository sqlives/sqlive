import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { Query } from '@sqlive/core';
import {
  buildTaskSelector,
  catalogOf,
  COMMENT_POPULATE,
  COMMENT_SORT,
  DEFAULT_LOAD,
  DEFAULT_PROJECT_ID,
  LOADS,
  markTaskEmission,
  ME,
  metrics,
  randomFilters,
  Simulator,
  simHooks,
} from '@sqlive/bench';
import type {
  Comment,
  CommentRow,
  Label,
  LoadConfig,
  Milestone,
  Project,
  TaskFilters,
  TaskRow,
  User,
} from '@sqlive/bench';
import { RANGE_DEBOUNCE_MS, useLiveQuery, useTaskWindow } from '@sqlive/bench/react';
import type { WindowMode } from '@sqlive/bench/react';
import type { OpenedDB } from './db';
import { FilterPanel } from './FilterPanel';
import { CommentList, TaskList, uiOptions } from './lists';
import { MetricsPanel } from './MetricsPanel';
import { SearchExamples } from './SearchExamples';
import { SearchResults } from './SearchPanel';
import { SettingsButton } from './SettingsDialog';
import type { SearchOrder } from '@sqlive/bench/react';

const MATCH_COUNT_CAP = 10_000;
const COMMENT_PAGE = 30;

const openTimings = ({ driver, openMs }: OpenedDB) => {
  const t = driver.info?.timings;
  return t
    ? `opened in ${openMs.toFixed(0)} ms (wasm ${t.initModuleMs.toFixed(0)}, vfs ${t.openMs.toFixed(0)}, ${t.attempts} attempt(s))`
    : `opened in ${openMs.toFixed(0)} ms`;
};

/** The project last open, per browser: a convenience, so a failed read just opens the default. */
const PROJECT_KEY = 'sqlive-example:project';
const savedProject = () => {
  try {
    return Number(localStorage.getItem(PROJECT_KEY)) || DEFAULT_PROJECT_ID;
  } catch {
    return DEFAULT_PROJECT_ID;
  }
};
const saveProject = (id: number) => {
  try {
    localStorage.setItem(PROJECT_KEY, String(id));
  } catch {
    // Storage blocked: the choice lasts until the page closes.
  }
};

const PROJECT_LIST: Query<Project> = { sort: [{ id: 'asc' }] };

const num = (v: string, fallback: number) => {
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
};

export function App({ opened }: { opened: OpenedDB }) {
  const { db, driver } = opened;
  const [projectId, setProjectId] = useState(savedProject);
  const [selectedId, setSelectedId] = useState<number>();
  const [filters, setFilters] = useState<TaskFilters>({});
  const [searchText, setSearchText] = useState('');
  const [searchOrder, setSearchOrder] = useState<SearchOrder>('relevance');
  const searching = searchText.trim().length > 0;
  const [matchCount, setMatchCount] = useState<{ count: number; capped: boolean }>();
  const [firstResultMs, setFirstResultMs] = useState<number>();
  const [filterChurn, setFilterChurn] = useState(false);
  const [pageSize, setPageSize] = useState(20);
  const [windowMode, setWindowMode] = useState<WindowMode>('range');
  // Older comments = a bigger LIMIT on the same live query.
  const [commentPages, setCommentPages] = useState(1);
  const [throttleMs, setThrottleMs] = useState(0);
  const [verify, setVerify] = useState(false);
  const [flash, setFlash] = useState(true);
  const [showComments, setShowComments] = useState(true);
  const [config, setConfig] = useState<LoadConfig>(DEFAULT_LOAD);
  const [seedConfig, setSeedConfig] = useState({ tasks: 20000, withComments: 300, perTask: 50 });
  const [log, setLog] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [counts, setCounts] = useState('…');
  // Bumped when the data is replaced, so the match count is taken again.
  const [dataVersion, setDataVersion] = useState(0);
  const [, forceRender] = useState(0);

  const visibleIds = useRef<number[]>([]);
  const selectedRef = useRef<number>();
  selectedRef.current = selectedId;

  const sim = useMemo(
    () =>
      new Simulator(
        db,
        { getOpenTask: () => selectedRef.current, getVisibleTaskIds: () => visibleIds.current },
        simHooks
      ),
    [db]
  );
  // Before any effect reads it: the loads and the counts are of the open project.
  sim.projectId = projectId;

  /**
   * Opening another project is opening another workspace: its own list, filters, members, labels
   * and search. Nothing of the previous one stays selected.
   */
  const openProject = useCallback(
    (id: number) => {
      saveProject(id);
      setProjectId(id);
      sim.setProject(id);
      setFilters({});
      setSelectedId(undefined);
      setSearchText('');
    },
    [sim]
  );

  // The projects and what the open one is made of. Small collections held in memory, except the
  // milestones, which a live query reads once and then follows from the writes.
  const catalog = useMemo(() => catalogOf(projectId), [projectId]);
  const { docs: projects } = useLiveQuery<Project>(sim.projects, PROJECT_LIST);
  const ofProject = useMemo(
    () => ({
      labels: { selector: { project_id: projectId, archived: false }, sort: [{ id: 'asc' as const }] },
      milestones: { selector: { project_id: projectId }, sort: [{ id: 'asc' as const }] },
      members: { selector: { project_ids: { $in: [projectId] } }, sort: [{ id: 'asc' as const }] },
    }),
    [projectId]
  );
  const { docs: labels } = useLiveQuery<Label>(sim.labels, ofProject.labels);
  const { docs: milestones } = useLiveQuery<Milestone>(sim.milestones, ofProject.milestones);
  const { docs: members } = useLiveQuery<User>(sim.users, ofProject.members);
  const project = projects.find((p) => p.id === projectId);
  // The open project was deleted (in settings, or by another tab): open the first one left.
  useEffect(() => {
    if (projects.length && !project) openProject(projects[0].id);
  }, [projects, project, openProject]);

  const addLog = useCallback((line: string) => {
    setLog((prev) => [`${new Date().toLocaleTimeString()}  ${line}`, ...prev].slice(0, 30));
  }, []);

  useEffect(() => {
    // Console access for ad-hoc measurements: __bench.db.stats, __bench.sim.tasks.find(...)
    (window as any).__bench = { db, driver, sim, metrics };
    sim.onChange = () => forceRender((n) => n + 1);
    void sim.restore().then(() => {
      addLog(`Database open: ${sim.totalTasks.toLocaleString()} tasks found · ${openTimings(opened)}`);
      forceRender((n) => n + 1);
    });
    return () => sim.stopAll();
  }, [sim, addLog]);

  // Load progress only. Row counts are not polled: COUNT(*) over a million rows takes ~0.8 s in the
  // worker, and polling it would queue every write and query behind it.
  useEffect(() => {
    const timer = setInterval(() => {
      if (sim.states().length) forceRender((n) => n + 1);
    }, 500);
    return () => clearInterval(timer);
  }, [sim]);

  const refreshCounts = useCallback(async () => {
    setCounts('…');
    const t = performance.now();
    const [p, i, m] = await Promise.all([
      sim.tasks.count({ selector: { project_id: projectId } }),
      sim.tasks.count(),
      sim.comments.count(),
    ]);
    setCounts(
      `${p.toLocaleString()} in this project · ${i.toLocaleString()} tasks · ${m.toLocaleString()} comments ` +
        `(${(performance.now() - t).toFixed(0)} ms)`
    );
  }, [sim, projectId]);

  // Deferred: the worker runs one request at a time, and an 0.8 s COUNT queued at mount would hold
  // back the list's first result.
  useEffect(() => {
    const timer = setTimeout(() => void refreshCounts(), 2000);
    return () => clearTimeout(timer);
  }, [refreshCounts]);

  useEffect(() => {
    uiOptions.flash = flash;
  }, [flash]);

  const taskSelector = useMemo(() => buildTaskSelector(projectId, filters), [projectId, filters]);
  useEffect(() => setCommentPages(1), [selectedId]);

  // Matching rows in the whole table, capped, counted once per filter change. Skipped while filters
  // churn: a filter the index cannot narrow costs a full walk, and those would pile up in the worker.
  useEffect(() => {
    if (filterChurn) {
      setMatchCount(undefined);
      return;
    }
    let alive = true;
    setMatchCount(undefined);
    sim.countTasksCapped(taskSelector, MATCH_COUNT_CAP).then(
      (r) => alive && setMatchCount(r),
      () => alive && setMatchCount(undefined)
    );
    return () => {
      alive = false;
    };
  }, [sim, taskSelector, filterChurn, dataVersion]);

  // Switches to a random filter combination every 500 ms: subscribe/unsubscribe cost under load.
  useEffect(() => {
    if (!filterChurn) return;
    const timer = setInterval(() => setFilters(randomFilters(catalog)), 500);
    return () => clearInterval(timer);
  }, [filterChurn, catalog]);

  const taskWindow = useTaskWindow({
    sim,
    baseSelector: taskSelector,
    pageSize,
    mode: windowMode,
    live: {
      throttleMs,
      verify,
      onFirstResult: (ms) => {
        // Time since navigation start of the first task list result, for measuring cold start.
        (window as any).__firstListAt ??= performance.now();
        metrics.firstResult.push(ms);
        setFirstResultMs(ms);
      },
      onEmit: (docs) => {
        markTaskEmission();
        visibleIds.current = (docs as TaskRow[]).map((d) => d.id);
      },
    },
  });
  const { query: taskQuery, tasks, error: taskError, win } = taskWindow;

  const commentQuery = useMemo<Query<Comment>>(
    () => ({
      selector: { task_id: selectedId ?? -1 },
      sort: COMMENT_SORT,
      limit: COMMENT_PAGE * commentPages,
    }),
    [selectedId, commentPages]
  );

  const {
    docs: comments,
    error: commentError,
    loading: commentLoading,
  } = useLiveQuery<CommentRow>(sim.comments, commentQuery, {
    throttleMs,
    verify,
    populate: COMMENT_POPULATE,
    enabled: selectedId !== undefined && showComments,
    onEmit: () => metrics.emissions.comment++,
    onFirstResult: (ms) => {
      if (commentPages > 1) metrics.lastLoadMore.comment = { ms, limit: commentQuery.limit! };
    },
  });

  // In range mode the window moves once scrolling settles; grow mode extends at once.
  const moveTaskWindow = taskWindow.moveTo;
  const rangeTimer = useRef<ReturnType<typeof setTimeout>>();
  const onTaskRange = useCallback(
    (start: number, stop: number) => {
      clearTimeout(rangeTimer.current);
      if (windowMode === 'grow') void moveTaskWindow(start, stop);
      else rangeTimer.current = setTimeout(() => void moveTaskWindow(start, stop), RANGE_DEBOUNCE_MS);
    },
    [windowMode, moveTaskWindow]
  );

  // A filled limit means there may be more. Nothing is requested while the bigger limit is in
  // flight, so a fast scroll does not skip pages.
  const commentHasMore = !commentLoading && comments.length >= commentQuery.limit!;
  const loadOlderComments = useCallback(() => {
    if (commentHasMore) setCommentPages((n) => n + 1);
  }, [commentHasMore]);

  const onSelect = useCallback(
    (id: number) => {
      setSelectedId(id);
      void sim.ensureComments(id, 40);
    },
    [sim]
  );

  const run = async (label: string, action: () => Promise<string>) => {
    setBusy(true);
    try {
      addLog(`${label}: ${await action()}`);
    } catch (err: any) {
      addLog(`${label} failed: ${err?.message || err}`);
      console.error(err);
    } finally {
      setBusy(false);
    }
  };

  const selected = tasks.find((task) => task.id === selectedId);
  const running = sim.states();

  return (
    <div className="app">
      <aside className="sidebar">
        <h1>
          SQLive example{' '}
          <a className="devtools-link" href="devtools.html" target="sqlive-devtools" title="Open the devtools page">
            DevTools ↗
          </a>
        </h1>
        <section>
          <div className="section-title section-title-row">
            Project
            <SettingsButton sim={sim} projectId={projectId} projects={projects} />
          </div>
          {projects.length ? (
            <div className="projects">
              {projects.map((p) => (
                <button
                  key={p.id}
                  className={`project-btn${p.id === projectId ? ' active' : ''}`}
                  onClick={() => p.id !== projectId && openProject(p.id)}
                >
                  <span className="project-dot" style={{ background: p.color }} />
                  {p.name}
                  <span className="count">{sim.taskCountOf(p.id).toLocaleString()} tasks</span>
                </button>
              ))}
            </div>
          ) : (
            <div className="hint">No projects yet: “Clear & seed” creates them.</div>
          )}
        </section>
        <section>
          <div className="section-title">Data</div>
          <div className="grid3">
            <label>
              Tasks
              <input
                value={seedConfig.tasks}
                onChange={(e) => setSeedConfig({ ...seedConfig, tasks: num(e.target.value, 0) })}
              />
            </label>
            <label>
              With comments
              <input
                value={seedConfig.withComments}
                onChange={(e) => setSeedConfig({ ...seedConfig, withComments: num(e.target.value, 0) })}
              />
            </label>
            <label>
              Comments/task
              <input
                value={seedConfig.perTask}
                onChange={(e) => setSeedConfig({ ...seedConfig, perTask: num(e.target.value, 0) })}
              />
            </label>
          </div>
          <div className="buttons">
            <button
              disabled={busy}
              onClick={() =>
                run('Seed', async () => {
                  sim.stopAll();
                  const r = await sim.seed(seedConfig.tasks, seedConfig.withComments, seedConfig.perTask, (done) =>
                    setCounts(`seeding ${done.toLocaleString()} / ${seedConfig.tasks.toLocaleString()}…`)
                  );
                  void refreshCounts();
                  setDataVersion((n) => n + 1);
                  return `${r.tasks} tasks + ${r.comments} comments in ${r.ms.toFixed(0)} ms`;
                })
              }
            >
              Clear & seed
            </button>
            <button
              disabled={busy}
              onClick={() =>
                run('Replay 1000 tasks', async () => `${(await sim.replay(1000)).toFixed(0)} ms (one bulkUpsert)`)
              }
            >
              Replay 1000 tasks
            </button>
            <button
              disabled={busy}
              onClick={() =>
                run('Mark all read', async () => {
                  const r = await sim.markAllRead();
                  return `${r.changed} tasks in ${r.ms.toFixed(0)} ms (update)`;
                })
              }
            >
              Mark all read (update)
            </button>
            <button onClick={() => void refreshCounts()}>Count rows (COUNT over both tables)</button>
            <button
              disabled={busy}
              onClick={() =>
                run('Query x100', async () => {
                  const t = performance.now();
                  for (let i = 0; i < 100; i++) await sim.tasks.find(taskQuery);
                  return `find task list ${((performance.now() - t) / 100).toFixed(2)} ms each`;
                })
              }
            >
              find x100
            </button>
          </div>
        </section>

        <section>
          <div className="section-title">Sustained load</div>
          <div className="grid3">
            <label>
              Events/s
              <input value={config.rate} onChange={(e) => setConfig({ ...config, rate: num(e.target.value, 1) })} />
            </label>
            <label>
              Seconds
              <input
                value={config.seconds}
                onChange={(e) => setConfig({ ...config, seconds: num(e.target.value, 1) })}
              />
            </label>
            <label>
              Hot tasks
              <input
                value={config.hotTasks}
                onChange={(e) => setConfig({ ...config, hotTasks: num(e.target.value, 1) })}
              />
            </label>
          </div>
          <label className="check">
            <input
              type="checkbox"
              checked={config.awaitWrites}
              onChange={(e) => setConfig({ ...config, awaitWrites: e.target.checked })}
            />
            await every write (off = fire and forget, group commit)
          </label>
          <div className="loads">
            {LOADS.map((load) => {
              const state = running.find((s) => s.kind === load.kind);
              return (
                <button
                  key={load.kind}
                  className={state ? 'active' : ''}
                  title={load.hint}
                  onClick={() => (state ? sim.stop(load.kind) : sim.start(load.kind, config))}
                >
                  {state ? `■ ${load.label} ${state.done}/${state.total}` : `▶ ${load.label}`}
                </button>
              );
            })}
            <button className="danger" onClick={() => sim.stopAll()} disabled={!running.length}>
              Stop all
            </button>
          </div>
        </section>

        <section>
          <div className="section-title">Live query / render</div>
          <div className="grid3">
            <label>
              Page size
              <select value={pageSize} onChange={(e) => setPageSize(Number(e.target.value))}>
                {[20, 50, 100, 200].map((n) => (
                  <option key={n}>{n}</option>
                ))}
              </select>
            </label>
            <label>
              Task list
              <select value={windowMode} onChange={(e) => setWindowMode(e.target.value as WindowMode)}>
                <option value="range">range</option>
                <option value="grow">grow</option>
              </select>
            </label>
            <label>
              throttleMs
              <select value={throttleMs} onChange={(e) => setThrottleMs(Number(e.target.value))}>
                {[0, 16, 50, 100, 250].map((n) => (
                  <option key={n}>{n}</option>
                ))}
              </select>
            </label>
          </div>
          <label className="check">
            <input type="checkbox" checked={filterChurn} onChange={(e) => setFilterChurn(e.target.checked)} />
            random filter every 500 ms
          </label>
          <label className="check">
            <input type="checkbox" checked={verify} onChange={(e) => setVerify(e.target.checked)} />
            verify (compare the fast path with SQL, slower)
          </label>
          <label className="check">
            <input type="checkbox" checked={flash} onChange={(e) => setFlash(e.target.checked)} />
            flash rows that re-render
          </label>
          <label className="check">
            <input type="checkbox" checked={showComments} onChange={(e) => setShowComments(e.target.checked)} />
            subscribe to the comment list
          </label>
        </section>

        <MetricsPanel db={db} driver={driver} counts={counts} />

        <section>
          <div className="section-title">Log</div>
          <div className="log">
            {log.map((line, i) => (
              <div key={i}>{line}</div>
            ))}
          </div>
        </section>
      </aside>

      <main className="task-pane">
        <div className="search-bar">
          <input
            type="search"
            placeholder="Search tasks and comments (cache, echeance, dang nhap, 登录…)"
            value={searchText}
            onChange={(e) => setSearchText(e.target.value)}
          />
          <select value={searchOrder} onChange={(e) => setSearchOrder(e.target.value as SearchOrder)}>
            <option value="relevance">best match</option>
            <option value="newest">newest</option>
          </select>
          <SearchExamples onPick={setSearchText} />
        </div>
        <FilterPanel
          filters={filters}
          onChange={setFilters}
          selector={taskSelector}
          matchCount={matchCount}
          firstResultMs={firstResultMs}
          catalog={catalog}
          labels={labels}
          milestones={milestones}
          members={members}
        />
        {taskError && <div className="error">{taskError}</div>}
        {searching ? (
          <SearchResults
            text={searchText}
            order={searchOrder}
            tasks={sim.tasks}
            comments={sim.comments}
            selector={taskSelector}
            projectId={projectId}
            selectedId={selectedId}
            onSelect={onSelect}
          />
        ) : (
          <>
            <div className="window-status" title={JSON.stringify(win.after?.cursor ?? null)}>
              {windowMode} · pages {win.firstPage}–{win.firstPage + win.pageCount - 1} · limit {taskQuery.limit} ·{' '}
              {win.after
                ? `${win.after.inclusive ? 'startAt' : 'startAfter'} ${JSON.stringify(win.after.cursor)}`
                : 'from the top (live head)'}
            </div>
            <TaskList
              rowCount={taskWindow.rowCount}
              getTask={taskWindow.getTask}
              hasMore={taskWindow.hasMore}
              selectedId={selectedId}
              onSelect={onSelect}
              onRangeChange={onTaskRange}
              resetKey={taskWindow.resetKey}
              footer={`End · ${taskWindow.rowCount.toLocaleString()} tasks`}
            />
          </>
        )}
      </main>

      <section className="chat-pane">
        <div className="chat-header">
          {selected ? (
            <>
              <b>{selected.title}</b> · {project?.name} #{selected.id} · {comments.length} comments (limit{' '}
              {commentQuery.limit})
            </>
          ) : selectedId !== undefined ? (
            <>#{selectedId} (no longer in the current page)</>
          ) : (
            'Select a task'
          )}
        </div>
        {commentError && <div className="error">{commentError}</div>}
        <CommentList
          comments={comments}
          me={ME}
          onTopReached={loadOlderComments}
          header={
            !comments.length
              ? undefined
              : commentLoading
                ? 'Loading older comments…'
                : commentHasMore
                  ? 'Scroll up for older comments'
                  : 'Start of the thread'
          }
        />
        <div className="composer">
          <button
            className="active"
            disabled={selectedId === undefined}
            onClick={() => selectedId !== undefined && void sim.commentEvent(selectedId)}
          >
            Add a comment
          </button>
        </div>
      </section>
    </div>
  );
}
