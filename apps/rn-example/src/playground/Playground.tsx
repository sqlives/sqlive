import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Pressable, StyleSheet, Text, TextInput, View } from 'react-native';
import {
  buildTaskSelector,
  catalogOf,
  createMetricsSampler,
  DEFAULT_PROJECT_ID,
  DEFAULT_LOAD,
  markTaskEmission,
  metrics,
  randomFilters,
  Simulator,
  simHooks,
  compactWithReport,
  sizeDetail,
  sizeSummary,
  startFrameMonitor,
} from '@sqlive/bench';
import type {
  Label,
  LoadConfig,
  MetricGroup,
  Milestone,
  Project,
  SizeDetail,
  TaskFilters,
  TaskRow,
  User,
} from '@sqlive/bench';
import { RANGE_DEBOUNCE_MS, useLiveQuery, useTaskWindow } from '@sqlive/bench/react';
import type { SearchOrder } from '@sqlive/bench/react';
import type { Mode, PlaygroundDB } from '../device';
import { colors, mono } from '../ui';
import { CommentSheet } from './CommentSheet';
import { ControlSheet } from './ControlSheet';
import type { SeedConfig, ViewOptions } from './ControlSheet';
import { FilterBar } from './FilterBar';
import { SearchResults } from './SearchResults';
import { TaskList, uiOptions } from './TaskList';

const MATCH_COUNT_CAP = 10_000;

/** The metrics worth watching while the list is on screen. */
const STRIP: Record<string, string> = {
  'events issued/s': 'events/s',
  'transactions/s': 'txns/s',
  'write → list emit p50 / p95': 'emit p50/p95',
  FPS: 'FPS',
  'max frame gap': 'max gap',
};

/**
 * The web playground on a phone: the task list under a live window, the open task's comments, and
 * the controls that load the database while it is on screen.
 */
export function Playground({
  db,
  mode,
  onMode,
  openMs,
}: {
  db: PlaygroundDB;
  mode: Mode;
  onMode: (mode: Mode) => void;
  openMs: number;
}) {
  const [selectedId, setSelectedId] = useState<number>();
  const [filters, setFilters] = useState<TaskFilters>({});
  const [searchText, setSearchText] = useState('');
  const [searchOrder, setSearchOrder] = useState<SearchOrder>('relevance');
  const searching = searchText.trim().length > 0;
  const [matchCount, setMatchCount] = useState<{ count: number; capped: boolean }>();
  const [firstResultMs, setFirstResultMs] = useState<number>();
  const [view, setView] = useState<ViewOptions>({
    pageSize: 20,
    windowMode: 'range',
    throttleMs: 0,
    filterChurn: false,
    verify: false,
    flash: true,
    showComments: true,
  });
  const [load, setLoad] = useState<LoadConfig>(DEFAULT_LOAD);
  const [seed, setSeed] = useState<SeedConfig>({ tasks: 20000, withComments: 300, perTask: 50 });
  const [controls, setControls] = useState(false);
  const [log, setLog] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [counts, setCounts] = useState('…');
  const [size, setSize] = useState<SizeDetail>();
  const [groups, setGroups] = useState<MetricGroup[]>([]);
  // Bumped when the data is replaced, so the match count is taken again.
  const [dataVersion, setDataVersion] = useState(0);
  const [, forceRender] = useState(0);

  const visibleIds = useRef<number[]>([]);
  const selectedRef = useRef<number | undefined>(undefined);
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
  const [projectId, setProjectId] = useState(DEFAULT_PROJECT_ID);
  sim.projectId = projectId;

  /** Another project is another workspace: its own list, filters, members and labels. */
  const openProject = useCallback(
    (id: number) => {
      setProjectId(id);
      sim.setProject(id);
      setFilters({});
      setSelectedId(undefined);
      setSearchText('');
    },
    [sim]
  );
  const catalog = useMemo(() => catalogOf(projectId), [projectId]);
  const ofProject = useMemo(
    () => ({
      projects: { sort: [{ id: 'asc' as const }] },
      labels: { selector: { project_id: projectId, archived: false }, sort: [{ id: 'asc' as const }] },
      milestones: { selector: { project_id: projectId }, sort: [{ id: 'asc' as const }] },
      members: { selector: { project_ids: { $in: [projectId] } }, sort: [{ id: 'asc' as const }] },
    }),
    [projectId]
  );
  const { docs: projects } = useLiveQuery<Project>(sim.projects, ofProject.projects);
  const { docs: labels } = useLiveQuery<Label>(sim.labels, ofProject.labels);
  const { docs: milestones } = useLiveQuery<Milestone>(sim.milestones, ofProject.milestones);
  const { docs: members } = useLiveQuery<User>(sim.users, ofProject.members);

  const addLog = useCallback((line: string) => {
    setLog((prev) => [`${new Date().toLocaleTimeString()}  ${line}`, ...prev].slice(0, 30));
  }, []);

  useEffect(() => {
    startFrameMonitor();
    sim.onChange = () => forceRender((n) => n + 1);
    void sim
      .restore()
      .then(() =>
        addLog(`Database open (${mode}): ${sim.totalTasks.toLocaleString()} tasks found · ${openMs.toFixed(0)} ms`)
      );
    return () => sim.stopAll();
  }, [sim, addLog, mode, openMs]);

  // Load progress only, while a load runs.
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
      `${p.toLocaleString()} in project · ${i.toLocaleString()} tasks · ${m.toLocaleString()} comments ` +
        `(${(performance.now() - t).toFixed(0)} ms)`
    );
  }, [sim, projectId]);

  useEffect(() => {
    const timer = setTimeout(() => void refreshCounts(), 2000);
    return () => clearTimeout(timer);
  }, [refreshCounts]);

  // The panel's numbers, once a second. The sampler drains what the hot paths collected.
  const countsRef = useRef(counts);
  countsRef.current = counts;
  // Two numbers from the file header: cheap enough to read every time the panel refreshes.
  const sizeRef = useRef('…');
  useEffect(() => {
    let stopped = false;
    let timer: ReturnType<typeof setTimeout>;
    const read = async () => {
      try {
        sizeRef.current = sizeSummary(await db.size());
      } catch {
        // Closed while reading.
      }
      if (!stopped) timer = setTimeout(read, 1000);
    };
    void read();
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, [db]);
  useEffect(() => {
    const sample = createMetricsSampler(db, {
      db: () => [
        ['rows', countsRef.current],
        ['size', sizeRef.current],
      ],
    });
    const timer = setInterval(() => setGroups(sample()), 1000);
    return () => clearInterval(timer);
  }, [db]);

  useEffect(() => {
    uiOptions.flash = view.flash;
  }, [view.flash]);

  const taskSelector = useMemo(() => buildTaskSelector(projectId, filters), [projectId, filters]);

  useEffect(() => {
    if (view.filterChurn) {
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
  }, [sim, taskSelector, view.filterChurn, dataVersion]);

  useEffect(() => {
    if (!view.filterChurn) return;
    const timer = setInterval(() => setFilters(randomFilters(catalog)), 500);
    return () => clearInterval(timer);
  }, [view.filterChurn, catalog]);

  const taskWindow = useTaskWindow({
    sim,
    baseSelector: taskSelector,
    pageSize: view.pageSize,
    mode: view.windowMode,
    live: {
      throttleMs: view.throttleMs,
      verify: view.verify,
      onFirstResult: (ms) => {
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

  // In range mode the window moves once scrolling settles; grow mode extends at once.
  const moveTaskWindow = taskWindow.moveTo;
  const rangeTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const onTaskRange = useCallback(
    (start: number, stop: number) => {
      clearTimeout(rangeTimer.current);
      if (view.windowMode === 'grow') void moveTaskWindow(start, stop);
      else rangeTimer.current = setTimeout(() => void moveTaskWindow(start, stop), RANGE_DEBOUNCE_MS);
    },
    [view.windowMode, moveTaskWindow]
  );

  const onSelect = useCallback(
    (id: number) => {
      setSelectedId(id);
      void sim.ensureComments(id, 40);
    },
    [sim]
  );

  const run = (label: string, action: () => Promise<string>) => async () => {
    setBusy(true);
    try {
      addLog(`${label}: ${await action()}`);
    } catch (err: any) {
      addLog(`${label} failed: ${err?.message || err}`);
    } finally {
      setBusy(false);
    }
  };

  // The size section's button: gives the free pages back, then reads the detail again.
  const compact = run('Compact', async () => {
    const report = await compactWithReport(sim.db);
    setSize(await sizeDetail(sim.db));
    return report;
  });

  const actions = [
    {
      label: 'Clear & seed',
      run: run('Seed', async () => {
        sim.stopAll();
        const r = await sim.seed(seed.tasks, seed.withComments, seed.perTask, (done) =>
          setCounts(`seeding ${done.toLocaleString()} / ${seed.tasks.toLocaleString()}…`)
        );
        void refreshCounts();
        setDataVersion((n) => n + 1);
        return `${r.tasks} tasks + ${r.comments} comments in ${r.ms.toFixed(0)} ms`;
      }),
    },
    {
      label: 'Replay 1000 tasks',
      run: run('Replay 1000 tasks', async () => `${(await sim.replay(1000)).toFixed(0)} ms (one bulkUpsert)`),
    },
    {
      label: 'Mark all read',
      run: run('Mark all read', async () => {
        const r = await sim.markAllRead();
        return `${r.changed} tasks in ${r.ms.toFixed(0)} ms (update)`;
      }),
    },
    { label: 'Count rows', run: () => void refreshCounts() },
    {
      label: 'Size detail',
      run: run('Size detail', async () => {
        const detail = await sizeDetail(sim.db);
        setSize(detail);
        return `${detail.ms.toFixed(0)} ms${detail.note ? ` · ${detail.note}` : ''}`;
      }),
    },
    {
      label: 'find x100',
      run: run('Query x100', async () => {
        const t = performance.now();
        for (let i = 0; i < 100; i++) await sim.tasks.find(taskQuery);
        return `find task list ${((performance.now() - t) / 100).toFixed(2)} ms each`;
      }),
    },
  ];

  const running = sim.states();
  const strip = groups.flatMap((g) => g.rows).filter(([label]) => label in STRIP);

  return (
    <View style={s.screen}>
      <View style={s.searchBar}>
        <TextInput
          style={s.searchInput}
          placeholder="Search tasks and comments"
          placeholderTextColor={colors.muted}
          value={searchText}
          onChangeText={setSearchText}
          autoCapitalize="none"
          autoCorrect={false}
          clearButtonMode="while-editing"
        />
        <Pressable onPress={() => setSearchOrder((o) => (o === 'relevance' ? 'newest' : 'relevance'))}>
          <Text style={s.searchOrder}>{searchOrder === 'relevance' ? 'best match' : 'newest'}</Text>
        </Pressable>
      </View>
      <FilterBar
        filters={filters}
        onChange={setFilters}
        selector={taskSelector}
        matchCount={matchCount}
        firstResultMs={firstResultMs}
        projects={projects}
        projectId={projectId}
        onProject={openProject}
        catalog={catalog}
        labels={labels}
        milestones={milestones}
        members={members}
      />
      {taskError && <Text style={s.error}>{taskError}</Text>}
      {searching ? (
        <View style={s.list}>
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
        </View>
      ) : (
        <>
          <Text style={s.status} numberOfLines={1}>
            {view.windowMode} · pages {win.firstPage}–{win.firstPage + win.pageCount - 1} · limit {taskQuery.limit} ·{' '}
            {win.after
              ? `${win.after.inclusive ? 'startAt' : 'startAfter'} ${JSON.stringify(win.after.cursor)}`
              : 'live head'}
          </Text>
          <View style={s.list}>
            {taskWindow.rowCount === 0 && !taskWindow.loading ? (
              <Text style={s.empty}>No tasks. Open Controls and seed the database.</Text>
            ) : (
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
            )}
          </View>
        </>
      )}

      <Pressable style={s.dock} onPress={() => setControls(true)}>
        <View style={s.stripRow}>
          {strip.map(([label, value, warn]) => (
            <View key={label} style={s.stripItem}>
              <Text style={s.stripLabel} numberOfLines={1}>
                {STRIP[label]}
              </Text>
              <Text style={[s.stripValue, warn && s.warn]} numberOfLines={1}>
                {value}
              </Text>
            </View>
          ))}
        </View>
        <Text style={s.dockText}>
          {running.length ? running.map((r) => `${r.kind} ${r.done}/${r.total}`).join(' · ') : `${mode} · ${counts}`} ·
          Controls ›
        </Text>
      </Pressable>

      <ControlSheet
        visible={controls}
        onClose={() => setControls(false)}
        mode={mode}
        onMode={(next) => {
          setControls(false);
          if (next !== mode) onMode(next);
        }}
        busy={busy}
        seed={seed}
        onSeedConfig={setSeed}
        actions={actions}
        load={load}
        onLoadConfig={setLoad}
        running={running}
        onToggleLoad={(kind) => (running.some((r) => r.kind === kind) ? sim.stop(kind) : sim.start(kind, load))}
        onStopAll={() => sim.stopAll()}
        view={view}
        onView={setView}
        groups={groups}
        size={size}
        onCompact={compact}
        log={log}
      />
      <CommentSheet
        sim={sim}
        taskId={selectedId}
        task={tasks.find((t) => t.id === selectedId)}
        enabled={view.showComments}
        live={{ throttleMs: view.throttleMs, verify: view.verify }}
        onClose={() => setSelectedId(undefined)}
      />
    </View>
  );
}

const s = StyleSheet.create({
  screen: { flex: 1, backgroundColor: colors.bg },
  searchBar: { flexDirection: 'row', alignItems: 'center', gap: 8, paddingHorizontal: 12, paddingTop: 8 },
  searchInput: {
    flex: 1,
    fontSize: 15,
    color: colors.text,
    backgroundColor: colors.card,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.border,
    borderRadius: 8,
    paddingHorizontal: 10,
    paddingVertical: 7,
  },
  searchOrder: { fontSize: 13, color: colors.accent },
  error: { color: colors.danger, padding: 8, fontSize: 12 },
  status: { fontSize: 11, color: colors.muted, fontFamily: mono, paddingHorizontal: 12, paddingVertical: 4 },
  list: { flex: 1 },
  empty: { textAlign: 'center', color: colors.muted, marginTop: 40, paddingHorizontal: 24 },
  dock: {
    backgroundColor: colors.card,
    borderTopWidth: StyleSheet.hairlineWidth,
    borderColor: colors.border,
    paddingHorizontal: 12,
    paddingVertical: 8,
    gap: 4,
  },
  stripRow: { flexDirection: 'row', gap: 8 },
  stripItem: { flexGrow: 1 },
  stripLabel: { fontSize: 10, color: colors.muted },
  stripValue: { fontSize: 13, fontFamily: mono, color: colors.text },
  warn: { color: colors.warn, fontWeight: '700' },
  dockText: { fontSize: 12, color: colors.accent },
});
