import React, { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef } from 'react';
import { Animated, FlatList, Pressable, StyleSheet, Text, View } from 'react-native';
import { markTaskCommit, metrics, PRIORITY_NAMES } from '@sqlive/bench';
import type { TaskRow as Task } from '@sqlive/bench';
import { colors, mono } from '../ui';

/** Read by every row: a toggle that does not re-render the list. */
export const uiOptions = { flash: true };

/** Fixed, so the list places rows without measuring them, and a range window can skip ahead. */
export const TASK_ROW_HEIGHT = 78;
/** Rows past the visible ones that the window loads too, like a virtualiser's overscan. */
const OVERSCAN = 10;

export const timeLabel = (ts: number) => {
  const d = new Date(ts);
  const two = (n: number) => String(n).padStart(2, '0');
  return `${two(d.getHours())}:${two(d.getMinutes())}:${two(d.getSeconds())}`;
};

/** Counts the renders of a row and flashes it from the second one on: a re-render shows up. */
export const useRowRender = (kind: 'task' | 'comment', dep: unknown, base: string) => {
  const count = useRef(0);
  const flash = useRef(new Animated.Value(0)).current;
  count.current++;
  metrics.rowRenders[kind]++;
  useEffect(() => {
    if (!uiOptions.flash || count.current < 2) return;
    flash.setValue(1);
    Animated.timing(flash, { toValue: 0, duration: 500, useNativeDriver: false }).start();
  }, [dep, flash]);
  const backgroundColor = flash.interpolate({ inputRange: [0, 1], outputRange: [base, colors.flash] });
  return { renders: count.current, backgroundColor };
};

const STATUS_COLORS: Record<string, string> = {
  open: '#2563eb',
  in_progress: '#d97706',
  review: '#7c3aed',
  done: '#16a34a',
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
  const { renders, backgroundColor } = useRowRender('task', task, colors.card);
  // Attached by the live query (`populate`): a renamed member or label re-renders this row.
  const assignee = task.assignee?.name;
  return (
    <Pressable onPress={() => onSelect(task.id)}>
      <Animated.View style={[s.row, { backgroundColor: selected ? colors.accentSoft : backgroundColor }]}>
        <View style={[s.avatar, { backgroundColor: STATUS_COLORS[task.status] }]}>
          <Text style={s.avatarText}>{assignee ? assignee[0] : '–'}</Text>
        </View>
        <View style={s.main}>
          <View style={s.line}>
            <Text style={[s.title, task.unread && s.unread]} numberOfLines={1}>
              {task.title}
            </Text>
            <Text style={s.time}>{timeLabel(task.updated_at)}</Text>
          </View>
          <View style={s.line}>
            <Text style={s.preview} numberOfLines={1}>
              {task.last_comment}
            </Text>
            {task.unread && <View style={s.dot} />}
          </View>
          <View style={s.chips}>
            <Text style={[s.chip, { color: STATUS_COLORS[task.status] }]}>{task.status}</Text>
            <Text style={s.chip}>{PRIORITY_NAMES[task.priority]}</Text>
            {task.milestone && <Text style={s.chip}>{task.milestone.name}</Text>}
            {task.labels.slice(0, 3).map((label) => (
              <Text key={label.id} style={[s.chip, s.label, { backgroundColor: label.color }]}>
                {label.name}
              </Text>
            ))}
            <Text style={s.renders}>
              #{task.id} · r{renders}
            </Text>
          </View>
        </View>
      </Animated.View>
    </Pressable>
  );
});

type Item = Task | { skeleton: number };
const isTask = (item: Item): item is Task => !('skeleton' in item);

/**
 * The task list on a FlatList. Rows come from `getTask(index)`; an index the window does not cover
 * yet is a skeleton. The visible range (plus overscan) goes to `onRangeChange`, which moves the
 * window. Keys are task ids, so a task moving to the top keeps its row.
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
  footer: string;
}) {
  const renderStarted = performance.now();
  const list = useRef<FlatList<Item>>(null);
  // One extra row at the end: a skeleton while there is more, else the footer.
  const count = rowCount ? rowCount + 1 : 0;
  const data = useMemo(
    () => Array.from({ length: count }, (_, i): Item => (i < rowCount && getTask(i)) || { skeleton: i }),
    [count, rowCount, getTask]
  );

  // Render time and write → commit, measured here: React's Profiler reports nothing in a release build.
  useLayoutEffect(() => {
    metrics.renders.task++;
    metrics.renderMs.task.push(performance.now() - renderStarted);
    markTaskCommit();
  });

  useEffect(() => {
    list.current?.scrollToOffset({ offset: 0, animated: false });
  }, [resetKey]);

  const range = useRef({ rowCount, hasMore, onRangeChange });
  range.current = { rowCount, hasMore, onRangeChange };
  const onViewableItemsChanged = useRef(({ viewableItems }: { viewableItems: { index?: number | null }[] }) => {
    const indexes = viewableItems.map((v) => v.index ?? 0);
    if (!indexes.length) return;
    const { rowCount: rows, hasMore: more, onRangeChange: report } = range.current;
    const start = Math.max(0, Math.min(...indexes) - OVERSCAN);
    const stop = Math.min(Math.max(...indexes) + OVERSCAN, Math.max(rows - (more ? 0 : 1), 0));
    report(start, stop);
  }).current;

  const renderItem = useCallback(
    ({ item }: { item: Item }) =>
      isTask(item) ? (
        <TaskRow task={item} selected={item.id === selectedId} onSelect={onSelect} />
      ) : item.skeleton < rowCount || hasMore ? (
        <View style={[s.row, s.skeleton]}>
          <Text style={s.time}>#{item.skeleton}</Text>
        </View>
      ) : (
        <View style={[s.row, s.skeleton]}>
          <Text style={s.time}>{footer}</Text>
        </View>
      ),
    [selectedId, onSelect, rowCount, hasMore, footer]
  );

  return (
    <FlatList
      ref={list}
      data={data}
      renderItem={renderItem}
      keyExtractor={(item) => (isTask(item) ? `t${item.id}` : `s${item.skeleton}`)}
      getItemLayout={(_, index) => ({ length: TASK_ROW_HEIGHT, offset: TASK_ROW_HEIGHT * index, index })}
      onViewableItemsChanged={onViewableItemsChanged}
      viewabilityConfig={{ itemVisiblePercentThreshold: 1 }}
      initialNumToRender={12}
      windowSize={7}
      removeClippedSubviews
    />
  );
});

const s = StyleSheet.create({
  row: {
    height: TASK_ROW_HEIGHT,
    flexDirection: 'row',
    gap: 10,
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderColor: colors.border,
    backgroundColor: colors.card,
  },
  skeleton: { alignItems: 'center', justifyContent: 'center', backgroundColor: colors.bg },
  avatar: { width: 34, height: 34, borderRadius: 17, alignItems: 'center', justifyContent: 'center' },
  avatarText: { color: 'white', fontWeight: '700' },
  main: { flex: 1, gap: 2 },
  line: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  title: { flex: 1, fontSize: 15, color: colors.text },
  unread: { fontWeight: '700' },
  time: { fontSize: 12, color: colors.muted, fontVariant: ['tabular-nums'] },
  preview: { flex: 1, fontSize: 13, color: colors.muted },
  dot: { width: 8, height: 8, borderRadius: 4, backgroundColor: colors.accent },
  chips: { flexDirection: 'row', gap: 4, alignItems: 'center', overflow: 'hidden' },
  chip: {
    fontSize: 11,
    color: colors.muted,
    backgroundColor: colors.bg,
    paddingHorizontal: 5,
    paddingVertical: 1,
    borderRadius: 4,
    overflow: 'hidden',
  },
  label: { color: '#fff', borderColor: 'transparent', overflow: 'hidden' },
  renders: { marginLeft: 'auto', fontSize: 11, color: colors.muted, fontFamily: mono },
});
