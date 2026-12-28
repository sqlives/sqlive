import React, { memo } from 'react';
import { Pressable, SectionList, StyleSheet, Text, View } from 'react-native';
import type { SearchHit, Selector, TextRange } from '@sqlive/core';
import { markParts } from '@sqlive/bench';
import type { Comment, CommentCollection, Task, TaskCollection, TaskRow } from '@sqlive/bench';
import { SEARCH_LIMIT, useSearch } from '@sqlive/bench/react';
import type { SearchOrder } from '@sqlive/bench/react';
import { colors, mono } from '../ui';

/** A field with its matches highlighted; with `length`, a snippet around the first one. */
const Marked = ({ text, ranges, length }: { text: string; ranges?: TextRange[]; length?: number }) => (
  <>
    {markParts(text, ranges, length).map((part, i) =>
      part.mark ? (
        <Text key={i} style={s.mark}>
          {part.text}
        </Text>
      ) : (
        part.text
      )
    )}
  </>
);

type Row = { kind: 'task'; hit: SearchHit<Task> } | { kind: 'group'; hit: SearchHit<Comment>; task?: TaskRow };

const HitRow = memo(function HitRow({
  row,
  selected,
  onSelect,
}: {
  row: Row;
  selected: boolean;
  onSelect: (id: number) => void;
}) {
  if (row.kind === 'task') {
    const { hit } = row;
    return (
      <Pressable style={[s.row, selected && s.selected]} onPress={() => onSelect(hit.doc.id)}>
        <View style={s.line}>
          <Text style={s.title} numberOfLines={1}>
            <Marked text={hit.doc.title} ranges={hit.ranges.title} />
          </Text>
          <Text style={s.meta}>
            {hit.by} · {hit.fields.join(', ')}
          </Text>
        </View>
        <Text style={s.preview} numberOfLines={1}>
          <Marked text={hit.doc.last_comment} ranges={hit.ranges.last_comment} length={60} />
        </Text>
      </Pressable>
    );
  }
  const { hit, task } = row;
  return (
    <Pressable style={[s.row, selected && s.selected]} onPress={() => onSelect(hit.doc.task_id)}>
      <View style={s.line}>
        <Text style={s.title} numberOfLines={1}>
          {task ? task.title : `#${hit.doc.task_id}`}
        </Text>
        <Text style={s.meta}>{hit.count} comments</Text>
      </View>
      <Text style={s.preview} numberOfLines={1}>
        <Marked text={hit.doc.body} ranges={hit.ranges.body} length={60} />
      </Text>
    </Pressable>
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
  if (error) return <Text style={s.error}>{error}</Text>;
  if (!results) return <Text style={s.empty}>Searching…</Text>;
  const sections = [
    {
      title: `Tasks · ${more(results.tasks.length)} · ${results.tasksMs.toFixed(1)} ms`,
      data: results.tasks.map((hit): Row => ({ kind: 'task', hit })),
    },
    {
      title: `By comments · ${more(results.groups.length)} · ${results.groupsMs.toFixed(1)} ms`,
      data: results.groups.map((hit): Row => ({
        kind: 'group',
        hit,
        task: results.groupTasks.get(hit.group as number),
      })),
    },
  ];
  return (
    <SectionList
      style={stale && s.stale}
      sections={sections}
      keyExtractor={(row) => `${row.kind}-${row.hit.key}`}
      keyboardShouldPersistTaps="handled"
      stickySectionHeadersEnabled
      renderSectionHeader={({ section }) => (
        <Text style={s.heading}>
          {section.title}
          {section.data.length ? '' : ' · nothing'}
        </Text>
      )}
      renderItem={({ item }) => (
        <HitRow
          row={item}
          selected={(item.kind === 'task' ? item.hit.doc.id : item.hit.group) === selectedId}
          onSelect={onSelect}
        />
      )}
    />
  );
}

const s = StyleSheet.create({
  stale: { opacity: 0.55 },
  heading: {
    fontSize: 12,
    fontWeight: '600',
    color: colors.text,
    fontFamily: mono,
    backgroundColor: colors.bg,
    paddingHorizontal: 12,
    paddingVertical: 6,
  },
  row: {
    gap: 2,
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderColor: colors.border,
    backgroundColor: colors.card,
  },
  selected: { backgroundColor: colors.accentSoft },
  line: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  title: { flex: 1, fontSize: 15, color: colors.text },
  meta: { fontSize: 11, color: colors.muted },
  preview: { fontSize: 13, color: colors.muted },
  mark: { backgroundColor: '#ffe27a', color: colors.text },
  error: { color: colors.danger, padding: 12 },
  empty: { textAlign: 'center', color: colors.muted, marginTop: 40 },
});
