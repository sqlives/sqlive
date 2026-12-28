import { useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import type { KeyboardEvent } from 'react';
import type { Explanation, SearchHit } from '@sqlive/core';
import type { InspectedCollection, Inspector } from '@sqlive/core/plugins';
import type { AppWriter, WriterState } from '../appWriter';
import { columnsOf, formatMs, parseLoose } from '../format';
import { Grid } from '../Grid';
import { JsonEditor } from '../JsonEditor';
import { JsonPane } from '../JsonView';

/** What the Data tab remembers per collection while another one is shown. */
export type DataState = { selector: string; sort: string; search: string; limit: number; skip: number };

const LIMITS = [25, 50, 100, 500];
const EMPTY: DataState = { selector: '', sort: '', search: '', limit: 50, skip: 0 };

type Page = {
  docs: any[];
  hits?: SearchHit<any>[];
  total?: number;
  ms: number;
  at: string;
};

const message = (err: any) => String(err?.message || err);

export type DataViewProps = {
  inspector: Inspector;
  info: InspectedCollection;
  /** Goes up when another tab wrote to this collection: the page is read again. */
  version: number;
  initial?: DataState;
  onState: (state: DataState) => void;
  /** Makes the Edit and Delete of a document, through the app's database. None when the page cannot reach the app. */
  writer?: AppWriter;
};

/** Documents of one collection, by selector, sort and page, or by full-text search. */
export function DataView({ inspector, info, version, initial, onState, writer }: DataViewProps) {
  const collection = inspector.collection(info.name);
  const pk = info.layout.pk;
  // What the boxes hold, and what the page on screen was read with.
  const [draft, setDraft] = useState<DataState>(initial || EMPTY);
  const [applied, setApplied] = useState<DataState>(initial || EMPTY);
  const [page, setPage] = useState<Page>();
  const [error, setError] = useState<string>();
  const [explanation, setExplanation] = useState<Explanation>();
  const [selected, setSelected] = useState<unknown>();
  // Run reads again even when nothing in the boxes changed.
  const [runs, setRuns] = useState(0);

  useEffect(() => {
    onState(applied);
  }, [applied, onState]);

  const parsed = useMemo(() => {
    try {
      return {
        selector: parseLoose<Record<string, unknown>>(applied.selector, {}),
        sort: parseLoose<Record<string, 'asc' | 'desc'>[] | undefined>(applied.sort, undefined),
      };
    } catch (err) {
      return { error: `Not JSON: ${message(err)}` };
    }
  }, [applied.selector, applied.sort]);

  // Reads can overlap (typing, paging, a write from another tab): only the latest one is shown.
  useEffect(() => {
    if ('error' in parsed) {
      setError(parsed.error);
      return;
    }
    let cancelled = false;
    const started = performance.now();
    const read = async (): Promise<Omit<Page, 'ms' | 'at'>> => {
      if (applied.search.trim()) {
        const hits = await collection.search(applied.search, {
          selector: parsed.selector,
          limit: applied.limit,
          skip: applied.skip,
        });
        return { docs: hits.map((hit) => hit.doc), hits };
      }
      const [docs, total] = await Promise.all([
        collection.find({ selector: parsed.selector, sort: parsed.sort, limit: applied.limit, skip: applied.skip }),
        collection.count({ selector: parsed.selector }),
      ]);
      return { docs, total };
    };
    read().then(
      (result) => {
        if (cancelled) return;
        setError(undefined);
        setPage({ ...result, ms: performance.now() - started, at: new Date().toLocaleTimeString() });
      },
      (err) => !cancelled && setError(message(err))
    );
    return () => {
      cancelled = true;
    };
  }, [collection, parsed, applied.search, applied.limit, applied.skip, version, runs]);

  const run = (next: Partial<DataState> = {}) => {
    setExplanation(undefined);
    setRuns((n) => n + 1);
    setApplied({ ...draft, ...next, skip: next.skip ?? 0 });
  };
  const turn = (skip: number) => setApplied((a) => ({ ...a, skip }));

  const explain = async () => {
    try {
      setError(undefined);
      setExplanation(
        await collection.explain({
          selector: parseLoose<Record<string, unknown>>(draft.selector, {}),
          sort: parseLoose<Record<string, 'asc' | 'desc'>[] | undefined>(draft.sort, undefined),
          limit: draft.limit,
        })
      );
    } catch (err) {
      setExplanation(undefined);
      setError(message(err));
    }
  };

  const onEnter = (event: KeyboardEvent) => event.key === 'Enter' && run();
  const edit = (field: keyof DataState) => (event: { target: { value: string } }) =>
    setDraft((d) => ({ ...d, [field]: event.target.value }));

  const docs = page?.docs || [];
  const columns = useMemo(() => columnsOf(docs, pk), [docs, pk]);
  const doc = selected === undefined ? undefined : docs.find((d) => d[pk] === selected);
  const hit = page?.hits?.find((h) => h.key === selected);
  const from = docs.length ? applied.skip + 1 : 0;

  return (
    <>
      <div className="sqd-bar">
        <input
          className="sqd-grow"
          value={draft.selector}
          onChange={edit('selector')}
          onKeyDown={onEnter}
          placeholder={`selector, e.g. { ${info.indexes[0]?.fields[0] || pk}: 1 }`}
          spellCheck={false}
        />
        <input
          className="sqd-grow"
          value={draft.sort}
          onChange={edit('sort')}
          onKeyDown={onEnter}
          placeholder={`sort, e.g. [{ ${pk}: 'desc' }]`}
          spellCheck={false}
        />
        <select
          value={draft.limit}
          onChange={(event) => {
            const limit = Number(event.target.value);
            setDraft((d) => ({ ...d, limit }));
            run({ limit });
          }}
        >
          {LIMITS.map((n) => (
            <option key={n} value={n}>
              {n} rows
            </option>
          ))}
        </select>
        <button className="sqd-primary" onClick={() => run()}>
          Run
        </button>
        <button onClick={() => void explain()} title="How SQLite answers this query">
          Explain
        </button>
      </div>
      {info.layout.search && (
        <div className="sqd-bar">
          <input
            className="sqd-grow"
            type="search"
            value={draft.search}
            onChange={edit('search')}
            onKeyDown={onEnter}
            placeholder="search text"
          />
          <span className="sqd-note">Full-text search, filtered by the selector above.</span>
        </div>
      )}
      {page && (
        <div className="sqd-bar sqd-note">
          <span>
            {page.total !== undefined
              ? `${page.total.toLocaleString()} match${page.total === 1 ? '' : 'es'} · rows ${from}–${applied.skip + docs.length}`
              : `${docs.length} hits from ${from}`}
            {` · ${formatMs(page.ms)} · read ${page.at}`}
          </span>
          <span style={{ flex: 1 }} />
          <button disabled={applied.skip === 0} onClick={() => turn(Math.max(0, applied.skip - applied.limit))}>
            ‹ Prev
          </button>
          <button
            disabled={
              page.total !== undefined ? applied.skip + applied.limit >= page.total : docs.length < applied.limit
            }
            onClick={() => turn(applied.skip + applied.limit)}
          >
            Next ›
          </button>
        </div>
      )}
      {error && <p className="sqd-error">{error}</p>}
      {explanation && <ExplainResult explanation={explanation} />}
      <div className={`sqd-split${doc ? ' sqd-open' : ''}`}>
        <Grid
          columns={columns}
          rows={docs}
          lead={page?.hits && { title: 'score', cell: (_, i) => page.hits![i].score.toFixed(2) }}
          rowKey={(row) => String(row[pk])}
          selected={selected === undefined ? undefined : String(selected)}
          onSelect={(row) => setSelected(row[pk])}
        />
        {doc && (
          <DocPane
            key={String(selected)}
            collection={info.name}
            pk={pk}
            doc={doc}
            note={hit && `score ${hit.score.toFixed(2)} · matched in ${hit.fields.join(', ')}`}
            writer={writer}
            onClose={() => setSelected(undefined)}
          />
        )}
      </div>
    </>
  );
}

const UNREACHABLE: WriterState = {
  ready: false,
  reason: 'Edits are made by the app, and this page cannot reach it (no stats port).',
};
const unreachable = () => UNREACHABLE;

const kindOf = (value: unknown) => (value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value);

/**
 * Fields whose kind of value the edit changed (a boolean now a string, say). SQLive does not check
 * the types of what it writes, so the page asks before writing one.
 */
const changedKinds = (before: Record<string, unknown>, after: Record<string, unknown>) =>
  Object.keys(after)
    .filter((field) => field in before && before[field] !== null && after[field] !== null)
    .filter((field) => kindOf(before[field]) !== kindOf(after[field]))
    .map((field) => `${field} was ${kindOf(before[field])}, now ${kindOf(after[field])}`);
const noSubscribe = () => () => undefined;

/**
 * One document: as a tree, or as JSON text to edit. Saving replaces the document and Delete
 * removes it, both made by the app's own database, so its live queries and search follow.
 */
function DocPane({
  collection,
  pk,
  doc,
  note,
  writer,
  onClose,
}: {
  collection: string;
  pk: string;
  doc: Record<string, unknown>;
  note?: string;
  writer?: AppWriter;
  onClose: () => void;
}) {
  const writes = useSyncExternalStore(writer?.subscribe ?? noSubscribe, writer?.get ?? unreachable);
  const key = doc[pk] as string | number;
  const [text, setText] = useState<string>();
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  // The text a type warning was shown for: saving it again writes it anyway.
  const [warned, setWarned] = useState<string>();

  const run = async (write: () => Promise<void>) => {
    setBusy(true);
    setError(undefined);
    try {
      await write();
      return true;
    } catch (err) {
      setError(message(err));
      return false;
    } finally {
      setBusy(false);
    }
  };

  const cancel = () => {
    setText(undefined);
    setError(undefined);
  };

  const save = async (current = text!) => {
    let edited: unknown;
    try {
      edited = JSON.parse(current);
    } catch (err) {
      setError(`Not JSON: ${message(err)}`);
      return;
    }
    if (!edited || typeof edited !== 'object' || Array.isArray(edited)) {
      setError('A document is a JSON object.');
      return;
    }
    const next = edited as Record<string, unknown>;
    if (next[pk] !== key) {
      setError(`${pk} cannot change here: it stays ${JSON.stringify(key)}.`);
      return;
    }
    const changed = changedKinds(doc, next);
    if (changed.length && warned !== current) {
      setWarned(current);
      setError(`${changed.join('; ')}. Save again to write it anyway.`);
      return;
    }
    if (await run(() => writer!.write({ op: 'upsert', collection, doc: next }))) setText(undefined);
  };

  const remove = async () => {
    if (await run(() => writer!.write({ op: 'remove', collection, key }))) onClose();
    else setConfirming(false);
  };

  const title = `${pk} ${String(key)}`;
  if (text !== undefined) {
    return (
      <div className="sqd-detail">
        <div className="sqd-bar">
          <strong className="sqd-detail-title">{`Editing ${title}`}</strong>
          <span style={{ flex: 1 }} />
          <button className="sqd-primary" disabled={busy} title="Replace the document (⌘S)" onClick={() => void save()}>
            Save
          </button>
          <button disabled={busy} title="Esc" onClick={cancel}>
            Cancel
          </button>
        </div>
        <div className="sqd-note">Saving replaces the whole document; the app works out its computed fields again.</div>
        {error && <p className="sqd-error">{error}</p>}
        <JsonEditor initial={text} onChange={setText} onSave={(current) => void save(current)} onCancel={cancel} />
      </div>
    );
  }

  const actions = confirming ? (
    <>
      <button className="sqd-danger sqd-primary" disabled={busy} onClick={() => void remove()}>
        {`Delete ${title}?`}
      </button>
      <button disabled={busy} onClick={() => setConfirming(false)}>
        Keep
      </button>
    </>
  ) : (
    <>
      <button
        disabled={!writes.ready}
        title={writes.ready ? 'Edit the document as JSON' : writes.reason}
        onClick={() => {
          setError(undefined);
          setText(JSON.stringify(doc, null, 2));
        }}
      >
        Edit
      </button>
      <button
        className="sqd-danger"
        disabled={!writes.ready}
        title={writes.ready ? 'Delete the document' : writes.reason}
        onClick={() => {
          setError(undefined);
          setConfirming(true);
        }}
      >
        Delete
      </button>
    </>
  );
  return (
    <JsonPane
      title={title}
      note={error ? <span className="sqd-error">{error}</span> : note}
      value={doc}
      actions={actions}
      onClose={onClose}
    />
  );
}

function ExplainResult({ explanation: e }: { explanation: Explanation }) {
  return (
    <div>
      <h4>Plan</h4>
      <pre>{e.plan.join('\n')}</pre>
      {e.warnings.map((w) => (
        <p key={w} className="sqd-warn">{`⚠ ${w}`}</p>
      ))}
      {!e.warnings.length && <p className="sqd-note">No full scan and no sort of every match.</p>}
      {e.driver && <p className="sqd-note">{`Driven by ${e.driver.path} through ${e.driver.source}.`}</p>}
      <h4>SQL</h4>
      <pre>{`${e.sql}\n\n-- params: ${JSON.stringify(e.params)}`}</pre>
    </div>
  );
}
