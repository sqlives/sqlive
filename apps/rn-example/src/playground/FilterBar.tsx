import React, { useState } from 'react';
import type { Dispatch, SetStateAction } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { activeFilterCount, FILTER_PRESETS, ME, PRIORITIES, PRIORITY_NAMES, STATUSES, toggle } from '@sqlive/bench';
import type { Label, Milestone, Project, ProjectCatalog, TaskFilters, User } from '@sqlive/bench';
import { Button, Chip, colors, mono, Select } from '../ui';

const PRESET_OPTIONS = FILTER_PRESETS.map((p) => ({ value: p.key, label: p.label }));

function ChipGroup<T extends string | number>({
  label,
  options,
  selected,
  onToggle,
}: {
  label: string;
  options: { value: T; label: string }[];
  selected: T[];
  onToggle: (value: T) => void;
}) {
  return (
    <View style={s.group}>
      <Text style={s.groupLabel}>{label}</Text>
      <View style={s.chips}>
        {options.map((o) => (
          <Chip
            key={String(o.value)}
            label={o.label}
            on={selected.includes(o.value)}
            onPress={() => onToggle(o.value)}
          />
        ))}
      </View>
    </View>
  );
}

const named = (items: { id: number; name: string }[]) => items.map((item) => ({ value: item.id, label: item.name }));

/**
 * The project, a preset dropdown, every filter behind "Filters", and what the current one matches.
 * The project's labels, milestones and members come from live queries of their collections.
 */
export function FilterBar({
  filters,
  onChange,
  selector,
  matchCount,
  firstResultMs,
  projects,
  projectId,
  onProject,
  catalog,
  labels,
  milestones,
  members,
}: {
  filters: TaskFilters;
  onChange: Dispatch<SetStateAction<TaskFilters>>;
  selector: unknown;
  matchCount?: { count: number; capped: boolean };
  firstResultMs?: number;
  projects: Project[];
  projectId: number;
  onProject: (id: number) => void;
  catalog: ProjectCatalog;
  labels: Label[];
  milestones: Milestone[];
  members: User[];
}) {
  const me = members.find((user) => user.id === ME);
  const [open, setOpen] = useState(false);
  const [showSelector, setShowSelector] = useState(false);
  const active = activeFilterCount(filters);
  // Functional update: two taps before a re-render must not build on the same stale filters.
  const set = (patch: (prev: TaskFilters) => Partial<TaskFilters>) => onChange((prev) => ({ ...prev, ...patch(prev) }));

  return (
    <View style={s.bar}>
      <View style={s.presets}>
        <Select
          options={projects.map((p) => ({ value: p.id, label: p.name }))}
          value={projectId}
          placeholder="Project…"
          onChange={(id) => id !== projectId && onProject(id)}
          style={s.select}
        />
        <Select
          options={PRESET_OPTIONS}
          value={FILTER_PRESETS.find((p) => JSON.stringify(p.filters(catalog)) === JSON.stringify(filters))?.key}
          placeholder="Preset…"
          onChange={(key) => {
            const preset = FILTER_PRESETS.find((p) => p.key === key);
            if (preset) onChange(preset.filters(catalog));
          }}
          style={s.select}
        />
        <Chip label={`Filters${active ? ` (${active})` : ''}`} on={open} onPress={() => setOpen(!open)} />
        <Button label="Clear" kind="plain" onPress={() => onChange({})} disabled={!active} style={s.clear} />
      </View>
      <Pressable onPress={() => setShowSelector(!showSelector)}>
        <Text style={s.summary}>
          {matchCount === undefined
            ? '…'
            : `${matchCount.capped ? '> ' : ''}${matchCount.count.toLocaleString()} matching tasks`}
          {firstResultMs !== undefined && ` · first result ${firstResultMs.toFixed(1)} ms`}
          {showSelector ? ' · hide selector' : ' · selector'}
        </Text>
      </Pressable>
      {showSelector && <Text style={s.selector}>{JSON.stringify(selector)}</Text>}
      {open && (
        <View style={s.body}>
          <ChipGroup
            label="Status"
            options={STATUSES.map((v) => ({ value: v, label: v }))}
            selected={filters.statuses || []}
            onToggle={(v) => set((f) => ({ statuses: toggle(f.statuses, v) }))}
          />
          <ChipGroup
            label="Priority"
            options={PRIORITIES.map((p) => ({ value: p as number, label: PRIORITY_NAMES[p] }))}
            selected={filters.priorities || []}
            onToggle={(v) => set((f) => ({ priorities: toggle(f.priorities, v) }))}
          />
          <ChipGroup
            label="Assignee"
            options={named(members)}
            selected={filters.assignees || []}
            onToggle={(v) => set((f) => ({ assignees: toggle(f.assignees, v) }))}
          />
          <ChipGroup
            label="Milestone"
            options={named(milestones)}
            selected={filters.milestones || []}
            onToggle={(v) => set((f) => ({ milestones: toggle(f.milestones, v) }))}
          />
          <ChipGroup
            label="Label"
            options={named(labels)}
            selected={filters.labels || []}
            onToggle={(v) => set((f) => ({ labels: toggle(f.labels, v) }))}
          />
          <ChipGroup
            label="Watcher"
            options={named(members)}
            selected={filters.watchers || []}
            onToggle={(v) => set((f) => ({ watchers: toggle(f.watchers, v) }))}
          />
          <ChipGroup
            label="Owner"
            options={[
              { value: 'mine' as const, label: `Mine (${me?.name ?? 'me'})` },
              { value: 'unassigned' as const, label: 'Unassigned' },
            ]}
            selected={filters.ownership || []}
            onToggle={(v) => set((f) => ({ ownership: toggle(f.ownership, v), me: ME }))}
          />
          <ChipGroup
            label="State"
            options={[
              { value: 'unread' as const, label: 'Unread only' },
              { value: 'archived' as const, label: 'Archived' },
            ]}
            selected={[
              ...(filters.unreadOnly ? ['unread' as const] : []),
              ...(filters.archived ? ['archived' as const] : []),
            ]}
            onToggle={(v) => set((f) => (v === 'unread' ? { unreadOnly: !f.unreadOnly } : { archived: !f.archived }))}
          />
        </View>
      )}
    </View>
  );
}

const s = StyleSheet.create({
  bar: {
    backgroundColor: colors.card,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderColor: colors.border,
    paddingVertical: 8,
    gap: 6,
  },
  presets: { flexDirection: 'row', alignItems: 'center', gap: 6, paddingHorizontal: 12 },
  select: { flex: 1 },
  clear: { paddingVertical: 5 },
  summary: { fontSize: 12, color: colors.muted, paddingHorizontal: 12 },
  selector: { fontSize: 11, fontFamily: mono, color: colors.text, paddingHorizontal: 12 },
  body: { paddingHorizontal: 12, gap: 8 },
  group: { gap: 4 },
  groupLabel: { fontSize: 12, fontWeight: '600', color: colors.muted },
  chips: { flexDirection: 'row', flexWrap: 'wrap', gap: 6 },
});
