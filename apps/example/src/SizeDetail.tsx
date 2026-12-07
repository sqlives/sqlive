import { useEffect, useRef, useState } from 'react';
import { compactWithReport, formatBytes, freeBytesOf, sizeDetail } from '@sqlive/bench';
import type { SizeDetail } from '@sqlive/bench';
import { saveAutoCompact, savedAutoCompact } from './db';
import type { BenchDB } from './db';

const MB = 1024 * 1024;
/** What a step frees when "A step at a time" is on: the `autoCompact` default. */
const STEP_BYTES = MB;

/**
 * A `Detail` link for the size row, and the dialog it opens: `db.size({ collections: true })` as
 * each collection with its documents, indexes and search tables, plus the compaction controls:
 * `autoCompact` with its `minFreeBytes` and `keepFreeBytes`, and `db.compact()` with `keepFreeBytes`
 * and `stepBytes`. Reading the detail
 * reads every page, so it runs when the dialog opens, and after a compact.
 */
export function SizeDetailLink({ db }: { db: BenchDB }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [detail, setDetail] = useState<SizeDetail>();
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState<'reading' | 'compacting'>();
  const [compacted, setCompacted] = useState<string>();
  const [keepMb, setKeepMb] = useState('0');
  const [stepped, setStepped] = useState(true);
  const [steps, setSteps] = useState(0);
  // What the database opened with, and the form that changes it (applied with a reload).
  const [autoCompact] = useState(savedAutoCompact);
  const [autoMinMb, setAutoMinMb] = useState(String(autoCompact.minFreeMb));
  const [autoKeepMb, setAutoKeepMb] = useState(String(autoCompact.keepFreeMb));

  // The steps of a running compact, so a long one shows it is moving.
  useEffect(() => {
    if (busy !== 'compacting') return;
    const start = db.stats.compactSteps;
    const timer = setInterval(() => setSteps(db.stats.compactSteps - start), 250);
    return () => clearInterval(timer);
  }, [busy, db]);

  const read = async () => {
    setBusy('reading');
    setError(undefined);
    try {
      setDetail(await sizeDetail(db));
    } catch (err: any) {
      setError(String(err?.message || err));
    } finally {
      setBusy(undefined);
    }
  };

  const open = () => {
    setCompacted(undefined);
    dialog.current?.showModal();
    void read();
  };

  const keepFreeBytes = Math.max(0, Number(keepMb) || 0) * MB;

  const compact = async () => {
    setSteps(0);
    setBusy('compacting');
    setError(undefined);
    try {
      setCompacted(await compactWithReport(db, { keepFreeBytes, stepBytes: stepped ? STEP_BYTES : undefined }));
    } catch (err: any) {
      setError(String(err?.message || err));
    }
    await read();
  };

  const autoMin = Math.max(0, Number(autoMinMb) || 0);
  const autoKeep = Math.max(0, Number(autoKeepMb) || 0);
  // createDatabase throws on keepFreeBytes >= minFreeBytes: caught here instead.
  const autoInvalid = autoKeep >= autoMin;
  const autoChanged = autoMin !== autoCompact.minFreeMb || autoKeep !== autoCompact.keepFreeMb;

  const applyAutoCompact = (on: boolean) => {
    saveAutoCompact({ on, minFreeMb: autoMin, keepFreeMb: autoKeep });
    location.reload();
  };

  const free = freeBytesOf(detail);
  const call =
    `db.compact({ ${stepped ? 'stepBytes: 1 MB, ' : ''}keepFreeBytes: ${formatBytes(keepFreeBytes)} })` +
    (stepped
      ? ': one transaction per MB, reads and writes go in between'
      : ': one transaction, nothing else meanwhile');

  return (
    <>
      <a
        href="#size"
        className="metric-link"
        onClick={(e) => {
          e.preventDefault();
          open();
        }}
      >
        Detail
      </a>
      <dialog
        ref={dialog}
        className="examples size-detail"
        onClick={(e) => {
          if (e.target === dialog.current) dialog.current.close();
        }}
      >
        <div className="examples-head">
          <strong>Database size</strong>
          <button type="button" onClick={() => dialog.current?.close()}>
            Close
          </button>
        </div>
        <div className="size-compact">
          <div className="size-compact-row">
            <label className="check">
              <input
                type="checkbox"
                checked={autoCompact.on}
                disabled={!!busy || (!autoCompact.on && autoInvalid)}
                onChange={(e) => applyAutoCompact(e.target.checked)}
              />
              autoCompact
            </label>
            <label>
              Min free{' '}
              <input
                type="number"
                min={1}
                step={1}
                value={autoMinMb}
                disabled={!!busy}
                onChange={(e) => setAutoMinMb(e.target.value)}
              />{' '}
              MB
            </label>
            <label>
              Keep free{' '}
              <input
                type="number"
                min={0}
                step={1}
                value={autoKeepMb}
                disabled={!!busy}
                onChange={(e) => setAutoKeepMb(e.target.value)}
              />{' '}
              MB
            </label>
            <button
              type="button"
              disabled={!!busy || !autoChanged || autoInvalid}
              onClick={() => applyAutoCompact(autoCompact.on)}
            >
              Apply
            </button>
          </div>
          <p className={autoInvalid ? 'hint size-error' : 'hint'}>
            {autoInvalid
              ? 'Keep free must be below min free: autoCompact would start and have nothing to free.'
              : autoCompact.on
                ? `On: once ${autoCompact.minFreeMb} MB are free, frees 1 MB a step in the background until ${
                    autoCompact.keepFreeMb ? `${autoCompact.keepFreeMb} MB are` : 'none is'
                  } left.`
                : 'Off: free pages stay until you compact, and later writes fill them.'}{' '}
            These are options of createDatabase, so a change reloads the page.
          </p>
          <div className="size-compact-row">
            <label>
              Keep free{' '}
              <input
                type="number"
                min={0}
                step={1}
                value={keepMb}
                disabled={!!busy}
                onChange={(e) => setKeepMb(e.target.value)}
              />{' '}
              MB
            </label>
            <label className="check">
              <input
                type="checkbox"
                checked={stepped}
                disabled={!!busy}
                onChange={(e) => setStepped(e.target.checked)}
              />
              A step at a time
            </label>
            <button type="button" disabled={!!busy || free <= keepFreeBytes} onClick={() => void compact()}>
              {busy === 'compacting'
                ? `Compacting… ${steps ? `${steps} steps` : ''}`
                : `Compact${free ? ` (${formatBytes(free)} free)` : ''}`}
            </button>
          </div>
          <p className="hint">{call}</p>
        </div>
        {error && <p className="examples-intro size-error">{error}</p>}
        {compacted && <p className="examples-intro size-compacted">{compacted}</p>}
        {busy === 'reading' && !detail && <p className="examples-intro">Reading every page…</p>}
        {detail && (
          <>
            <p className="examples-intro">
              db.size({'{ collections: true }'}) read every page in {detail.ms.toFixed(0)} ms.
              {detail.note && ` ${detail.note}`}
            </p>
            <table className="size-table">
              <tbody>
                {detail.lines.map((line, i) => (
                  <tr key={i} className={line.depth ? 'size-part' : 'size-head'}>
                    <td>{line.label}</td>
                    <td>{formatBytes(line.bytes)}</td>
                    <td>{line.share}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </>
        )}
      </dialog>
    </>
  );
}
