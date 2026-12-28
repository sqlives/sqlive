import { useEffect, useMemo, useRef, useState } from 'react';
import type { Query } from '@sqlive/core';
import { SEEDED_MAX_ID } from '@sqlive/bench';
import type { Label, Milestone, Project, Simulator, User } from '@sqlive/bench';
import { useLiveQuery } from '@sqlive/bench/react';

type Section = 'projects' | 'users' | 'labels' | 'milestones';

const SECTIONS: { key: Section; label: string; hint: string }[] = [
  {
    key: 'projects',
    label: 'Projects',
    hint: 'Deleting a project is one remove: its labels and milestones go with it, and it leaves its members’ lists. Its tasks and their comments are removed after, in the background (deferred cascade), while the lists keep working.',
  },
  {
    key: 'users',
    label: 'Users',
    hint: 'Deleting a user unassigns their tasks and takes them off the watchers, in the background (deferred setNull). Their comments show no author.',
  },
  {
    key: 'labels',
    label: 'Labels',
    hint: 'Archived labels stay on their tasks (filters still match them) but are no longer shown. Deleting a label takes it out of its tasks in the background (deferred setNull).',
  },
  {
    key: 'milestones',
    label: 'Milestones',
    hint: 'Deleting a milestone takes it off its tasks in the background (deferred setNull).',
  },
];

const BY_ID = { sort: [{ id: 'asc' as const }] };

/**
 * A `Settings` button, and the dialog it opens: a menu of the collections on the right, the records
 * of the chosen one on the left, each editable in place. Every list is a live query, so an edit made
 * here (or by the "Edit labels & members" load) shows at once here and in the task list.
 */
export function SettingsButton({
  sim,
  projectId,
  projects,
}: {
  sim: Simulator;
  projectId: number;
  projects: Project[];
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [open, setOpen] = useState(false);
  const [section, setSection] = useState<Section>('labels');

  return (
    <>
      <button
        className="settings-btn"
        title="Projects, users, labels and milestones"
        onClick={() => {
          setOpen(true);
          dialog.current?.showModal();
        }}
      >
        ⚙ Settings
      </button>
      <dialog ref={dialog} className="settings" onClose={() => setOpen(false)}>
        <div className="examples-head">
          <b>Settings</b>
          <button onClick={() => dialog.current?.close()}>Close</button>
        </div>
        <div className="settings-body">
          <div className="settings-content">
            <p className="hint">{SECTIONS.find((s) => s.key === section)!.hint}</p>
            {/* Mounted only while open: its live queries are not kept running behind a closed dialog. */}
            {open && <SectionList section={section} sim={sim} projectId={projectId} projects={projects} />}
          </div>
          <nav className="settings-menu">
            {SECTIONS.map((s) => (
              <button key={s.key} className={s.key === section ? 'active' : ''} onClick={() => setSection(s.key)}>
                {s.label}
              </button>
            ))}
          </nav>
        </div>
      </dialog>
    </>
  );
}

type ListProps = { section: Section; sim: Simulator; projectId: number; projects: Project[] };

function SectionList({ section, sim, projectId, projects }: ListProps) {
  const project = projects.find((p) => p.id === projectId);
  // Labels and milestones are of the open project; the settings list shows archived labels too.
  const ofProject = useMemo<Query<any>>(() => ({ selector: { project_id: projectId }, ...BY_ID }), [projectId]);
  const users = useLiveQuery<User>(sim.users, BY_ID, { enabled: section === 'users' });
  const labels = useLiveQuery<Label>(sim.labels, ofProject, { enabled: section === 'labels' });
  const milestones = useLiveQuery<Milestone>(sim.milestones, ofProject, { enabled: section === 'milestones' });
  const scope = section === 'labels' || section === 'milestones' ? ` of ${project?.name ?? 'this project'}` : '';

  let rows: JSX.Element[];
  if (section === 'projects') {
    rows = projects.map((p) => (
      <RecordRow
        key={p.id}
        id={p.id}
        name={p.name}
        color={p.color}
        note={p.id === projectId ? 'open' : undefined}
        onSave={(patch) => sim.projects.patch(p.id, patch)}
        onDelete={() => sim.removeProject(p.id)}
        deleteWarning={`Delete project “${p.name}” and its ${sim.taskCountOf(p.id).toLocaleString()} tasks?`}
      />
    ));
  } else if (section === 'users') {
    rows = users.docs.map((u) => (
      <RecordRow
        key={u.id}
        id={u.id}
        name={u.name}
        onSave={(patch) => sim.users.patch(u.id, patch)}
        onDelete={() => sim.users.remove(u.id)}
        deleteWarning={`Delete user “${u.name}”?`}
      >
        <span className="memberships">
          {projects.map((p) => {
            const member = u.project_ids.includes(p.id);
            return (
              <label key={p.id} className="check" title={`Member of ${p.name}`}>
                <input
                  type="checkbox"
                  checked={member}
                  onChange={() =>
                    void sim.users.patch(u.id, {
                      project_ids: member ? u.project_ids.filter((id) => id !== p.id) : [...u.project_ids, p.id],
                    })
                  }
                />
                {p.name}
              </label>
            );
          })}
        </span>
      </RecordRow>
    ));
  } else if (section === 'labels') {
    rows = labels.docs.map((l) => (
      <RecordRow
        key={l.id}
        id={l.id}
        name={l.name}
        color={l.color}
        archived={l.archived}
        onSave={(patch) => sim.labels.patch(l.id, patch)}
        onArchive={() => sim.labels.patch(l.id, { archived: !l.archived })}
        onDelete={() => sim.labels.remove(l.id)}
        deleteWarning={`Delete label “${l.name}”?`}
      />
    ));
  } else {
    rows = milestones.docs.map((m) => (
      <RecordRow
        key={m.id}
        id={m.id}
        name={m.name}
        onSave={(patch) => sim.milestones.patch(m.id, patch)}
        onDelete={() => sim.milestones.remove(m.id)}
        deleteWarning={`Delete milestone “${m.name}”?`}
      />
    ));
  }

  // The highest id of the collection plus one, and never a seeded id: tasks and comments may still
  // hold the id of a seeded record that was deleted (`SEEDED_MAX_ID`).
  const nextId = async (collection: { find: (q: Query<any>) => Promise<{ id: number }[]> }, seededMax: number) => {
    const [last] = await collection.find({ sort: [{ id: 'desc' }], limit: 1 });
    return Math.max(last?.id ?? 0, seededMax) + 1;
  };
  const add = async ({ name, color }: { name: string; color: string }) => {
    if (section === 'projects') {
      await sim.projects.insert({ id: await nextId(sim.projects, SEEDED_MAX_ID.projects), name, color });
    } else if (section === 'users') {
      // A new user joins the open project.
      const id = await nextId(sim.users, SEEDED_MAX_ID.users);
      await sim.users.insert({ id, name, project_ids: [projectId] });
    } else if (section === 'labels') {
      const id = await nextId(sim.labels, SEEDED_MAX_ID.labels);
      await sim.labels.insert({ id, project_id: projectId, name, color, archived: false });
    } else {
      const id = await nextId(sim.milestones, SEEDED_MAX_ID.milestones);
      await sim.milestones.insert({ id, project_id: projectId, name });
    }
  };
  const withColor = section === 'projects' || section === 'labels';
  const noun = { projects: 'project', users: 'user', labels: 'label', milestones: 'milestone' }[section];

  return (
    <>
      <AddForm key={`add-${section}`} noun={noun} withColor={withColor} onAdd={add} />
      <div className="section-title">
        {SECTIONS.find((s) => s.key === section)!.label}
        {scope} · {rows.length}
      </div>
      {rows.length ? (
        // Keyed by section: user #1 and project #1 are different records, not one row to reuse.
        <div className="records" key={`records-${section}`}>
          {rows}
        </div>
      ) : (
        <div className="hint">Nothing here.</div>
      )}
    </>
  );
}

const NEW_COLOR = '#2563eb';

/** A name (and a color) for a new record. The form clears once the record is written. */
function AddForm({
  noun,
  withColor,
  onAdd,
}: {
  noun: string;
  withColor: boolean;
  onAdd: (record: { name: string; color: string }) => Promise<unknown>;
}) {
  const [name, setName] = useState('');
  const [color, setColor] = useState(NEW_COLOR);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!name.trim()) return;
    setBusy(true);
    setError(undefined);
    try {
      await onAdd({ name: name.trim(), color });
      setName('');
    } catch (err: any) {
      setError(String(err?.message || err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <form className="record add-form" onSubmit={submit}>
      <div className="record-main">
        <span className="record-id">new</span>
        {withColor && (
          <input
            type="color"
            className="record-color"
            value={color}
            onChange={(e) => setColor(e.target.value)}
            title="Color"
          />
        )}
        <input
          className="record-name"
          placeholder={`New ${noun} name`}
          value={name}
          onChange={(e) => setName(e.target.value)}
        />
        <button type="submit" className="active" disabled={busy || !name.trim()}>
          Add {noun}
        </button>
      </div>
      {error && <div className="error">{error}</div>}
    </form>
  );
}

type RowProps = {
  id: number;
  name: string;
  color?: string;
  /** Set for records that can be archived. */
  archived?: boolean;
  note?: string;
  onSave: (patch: { name: string; color?: string }) => Promise<unknown>;
  onArchive?: () => Promise<unknown>;
  onDelete: () => Promise<unknown>;
  deleteWarning: string;
  children?: React.ReactNode;
};

/** One record: its name (and color) edited in place and saved together, plus archive and delete. */
function RecordRow({
  id,
  name,
  color,
  archived,
  note,
  onSave,
  onArchive,
  onDelete,
  deleteWarning,
  children,
}: RowProps) {
  const [draftName, setDraftName] = useState(name);
  const [draftColor, setDraftColor] = useState(color);
  const [busy, setBusy] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [error, setError] = useState<string>();
  // A change from elsewhere (another tab, a load) replaces the draft.
  useEffect(() => setDraftName(name), [name]);
  useEffect(() => setDraftColor(color), [color]);

  const dirty = draftName.trim() !== name || draftColor !== color;
  const act = async (action: () => Promise<unknown>) => {
    setBusy(true);
    setError(undefined);
    try {
      await action();
    } catch (err: any) {
      setError(String(err?.message || err));
    } finally {
      setBusy(false);
    }
  };
  const save = () =>
    draftName.trim() &&
    void act(() =>
      onSave(color === undefined ? { name: draftName.trim() } : { name: draftName.trim(), color: draftColor })
    );

  return (
    <div className={`record${archived ? ' archived' : ''}`}>
      <div className="record-main">
        <span className="record-id">#{id}</span>
        {color !== undefined && (
          <input
            type="color"
            className="record-color"
            value={draftColor}
            onChange={(e) => setDraftColor(e.target.value)}
            title="Color"
          />
        )}
        <input
          className="record-name"
          value={draftName}
          onChange={(e) => setDraftName(e.target.value)}
          onKeyDown={(e) => e.key === 'Enter' && dirty && save()}
        />
        {note && <span className="chip">{note}</span>}
        {archived && <span className="chip">archived</span>}
        <button disabled={busy || !dirty || !draftName.trim()} onClick={save}>
          Save
        </button>
        {onArchive && (
          <button disabled={busy} onClick={() => void act(onArchive)}>
            {archived ? 'Unarchive' : 'Archive'}
          </button>
        )}
        {/* Asked in the row, not with `confirm()`: embedded browsers and sandboxed frames answer it with false at once. */}
        {confirming ? (
          <>
            <button className="danger active" disabled={busy} onClick={() => void act(onDelete)}>
              Confirm delete
            </button>
            <button disabled={busy} onClick={() => setConfirming(false)}>
              Cancel
            </button>
          </>
        ) : (
          <button className="danger" disabled={busy} onClick={() => setConfirming(true)}>
            Delete
          </button>
        )}
      </div>
      {confirming && <div className="hint">{deleteWarning}</div>}
      {children}
      {error && <div className="error">{error}</div>}
    </div>
  );
}
