import { Dispatch, SetStateAction, useState } from 'react';
import { activeFilterCount, FILTER_PRESETS, ME, PRIORITIES, PRIORITY_NAMES, STATUSES, toggle } from '@sqlive/bench';
import type { Label, Milestone, ProjectCatalog, TaskFilters, User } from '@sqlive/bench';

function ChipGroup<T extends string | number>({
  label,
  options,
  selected,
  onToggle,
}: {
  label: string;
  options: { value: T; label: string; color?: string }[];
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
          style={o.color ? { borderColor: o.color } : undefined}
          onClick={() => onToggle(o.value)}
        >
          {o.label}
        </button>
      ))}
    </div>
  );
}

const named = (items: { id: number; name: string; color?: string }[]) =>
  items.map((item) => ({ value: item.id, label: item.name, color: item.color }));

/**
 * The filters of the open project. Its labels, milestones and members come from live queries of
 * their collections, so a renamed label shows here as well as on the rows.
 */
export function FilterPanel({
  filters,
  onChange,
  selector,
  matchCount,
  firstResultMs,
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
  catalog: ProjectCatalog;
  labels: Label[];
  milestones: Milestone[];
  members: User[];
}) {
  const [open, setOpen] = useState(false);
  const [showSelector, setShowSelector] = useState(false);
  const activeCount = activeFilterCount(filters);
  const me = members.find((user) => user.id === ME);

  // Functional update: two clicks before a re-render must not build on the same stale filters.
  const set = (patch: (prev: TaskFilters) => Partial<TaskFilters>) => onChange((prev) => ({ ...prev, ...patch(prev) }));

  return (
    <div className="filter-panel">
      <div className="filter-bar">
        <select
          value=""
          onChange={(e) => {
            const preset = FILTER_PRESETS[Number(e.target.value)];
            if (preset) onChange(preset.filters(catalog));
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
            label="Ownership"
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
        </div>
      )}
    </div>
  );
}
