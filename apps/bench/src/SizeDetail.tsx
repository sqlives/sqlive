import { useRef, useState } from 'react';
import { formatBytes, sizeDetail } from '@sqlive/bench';
import type { SizeDetail } from '@sqlive/bench';
import type { BenchDB } from './db';

/**
 * A `Detail` link for the size row, and the dialog it opens: `db.size({ collections: true })` as
 * each collection with its documents, indexes and search tables, plus a button that compacts the
 * file. Reading the detail reads every page, so it runs when the dialog opens only.
 */
export function SizeDetailLink({ db }: { db: BenchDB }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [detail, setDetail] = useState<SizeDetail>();
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState<'reading' | 'compacting'>();
  const [compacted, setCompacted] = useState<string>();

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

  const compact = async () => {
    setBusy('compacting');
    setError(undefined);
    try {
      const before = await db.size();
      const start = performance.now();
      await db.compact();
      const ms = performance.now() - start;
      const after = await db.size();
      setCompacted(
        `Compacted in ${ms.toFixed(0)} ms: ${formatBytes(before.bytes)} → ${formatBytes(after.bytes)}, ` +
          `${formatBytes(Math.max(0, before.bytes - after.bytes))} given back.`
      );
    } catch (err: any) {
      setError(String(err?.message || err));
    }
    await read();
  };

  const free = detail?.lines.find((line) => line.label === 'free pages')?.bytes || 0;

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
          <span className="size-actions">
            <button
              type="button"
              disabled={!!busy || !free}
              title="db.compact(): gives the free pages back to the file system"
              onClick={() => void compact()}
            >
              {busy === 'compacting' ? 'Compacting…' : `Compact${free ? ` (${formatBytes(free)} free)` : ''}`}
            </button>
            <button type="button" onClick={() => dialog.current?.close()}>
              Close
            </button>
          </span>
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
