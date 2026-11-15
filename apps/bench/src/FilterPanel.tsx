import { Dispatch, SetStateAction, useState } from 'react';
import { LABELS, MILESTONES, PRIORITIES, PRIORITY_NAMES, STATUSES, USERS } from './data';
import { FILTER_PRESETS, ME } from './filters';
import type { TaskFilters } from './filters';

const toggle = <T,>(list: T[] | undefined, value: T): T[] => {
  const current = list || [];
  return current.includes(value) ? current.filter((v) => v !== value) : [...current, value];
};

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
    <div className="chip-group">
      <span className="chip-group-label">{label}</span>
      {options.map((o) => (
        <button
          key={String(o.value)}
          className={`chip-btn${selected.includes(o.value) ? ' active' : ''}`}
          onClick={() => onToggle(o.value)}
        >
          {o.label}
        </button>
      ))}
    </div>
  );
}

const named = (items: { id: number; name: string }[]) => items.map((item) => ({ value: item.id, label: item.name }));

export function FilterPanel({
  filters,
  onChange,
  selector,
  matchCount,
  firstResultMs,
}: {
  filters: TaskFilters;
  onChange: Dispatch<SetStateAction<TaskFilters>>;
  selector: unknown;
  matchCount?: { count: number; capped: boolean };
  firstResultMs?: number;
}) {
  const [open, setOpen] = useState(false);
  const [showSelector, setShowSelector] = useState(false);
  const activeCount =
    (filters.statuses?.length || 0) +
    (filters.priorities?.length || 0) +
    (filters.assignees?.length || 0) +
    (filters.milestones?.length || 0) +
    (filters.labels?.length || 0) +
    (filters.watchers?.length || 0) +
    (filters.ownership?.length || 0) +
    (filters.unreadOnly ? 1 : 0) +
    (filters.archived ? 1 : 0);

  // Functional update: two clicks before a re-render must not build on the same stale filters.
  const set = (patch: (prev: TaskFilters) => Partial<TaskFilters>) => onChange((prev) => ({ ...prev, ...patch(prev) }));

  return (
    <div className="filter-panel">
      <div className="filter-bar">
        <select
          value=""
          onChange={(e) => {
            const preset = FILTER_PRESETS[Number(e.target.value)];
            if (preset) onChange(preset.filters);
          }}
        >
          <option value="">Preset…</option>
          {FILTER_PRESETS.map((p, i) => (
            <option key={p.key} value={i}>
              {p.label}
            </option>
          ))}
        </select>
        <button className={open ? 'active' : ''} onClick={() => setOpen(!open)}>
          Filters{activeCount ? ` (${activeCount})` : ''}
        </button>
        <button onClick={() => onChange({})} disabled={!activeCount}>
          Clear
        </button>
      </div>
      <div className="filter-summary">
        {matchCount === undefined
          ? '…'
          : `${matchCount.capped ? '> ' : ''}${matchCount.count.toLocaleString()} matching tasks`}
        {firstResultMs !== undefined && ` · first result ${firstResultMs.toFixed(1)} ms`}
        <button className="link" onClick={() => setShowSelector(!showSelector)}>
          {showSelector ? 'hide selector' : 'show selector'}
        </button>
      </div>
      {showSelector && <pre className="selector">{JSON.stringify(selector, null, 1)}</pre>}
      {open && (
        <div className="filter-body">
          <ChipGroup
            label="Status"
            options={STATUSES.map((s) => ({ value: s, label: s }))}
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
            options={named(USERS)}
            selected={filters.assignees || []}
            onToggle={(v) => set((f) => ({ assignees: toggle(f.assignees, v) }))}
          />
          <ChipGroup
            label="Milestone"
            options={named(MILESTONES)}
            selected={filters.milestones || []}
            onToggle={(v) => set((f) => ({ milestones: toggle(f.milestones, v) }))}
          />
          <ChipGroup
            label="Label"
            options={named(LABELS)}
            selected={filters.labels || []}
            onToggle={(v) => set((f) => ({ labels: toggle(f.labels, v) }))}
          />
          <ChipGroup
            label="Watcher"
            options={named(USERS)}
            selected={filters.watchers || []}
            onToggle={(v) => set((f) => ({ watchers: toggle(f.watchers, v) }))}
          />
          <ChipGroup
            label="Ownership"
            options={[
              { value: 'mine' as const, label: `Mine (${USERS[0].name})` },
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
        </div>
      )}
    </div>
  );
}
