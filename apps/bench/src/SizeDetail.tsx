import { useRef, useState } from 'react';
import { formatBytes, sizeDetail } from '@sqlive/bench';
import type { SizeDetail } from '@sqlive/bench';
import type { BenchDB } from './db';

/**
 * A button that reads `db.size({ collections: true })` and shows it in a dialog: each collection
 * with its documents, indexes and search tables. It reads every page, so it runs on a press only.
 */
export function SizeDetailButton({ db }: { db: BenchDB }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [detail, setDetail] = useState<SizeDetail | { error: string }>();
  const [reading, setReading] = useState(false);
  const open = async () => {
    setReading(true);
    try {
      setDetail(await sizeDetail(db));
    } catch (err: any) {
      setDetail({ error: String(err?.message || err) });
    } finally {
      setReading(false);
    }
    dialog.current?.showModal();
  };
  return (
    <>
      <button type="button" disabled={reading} onClick={() => void open()}>
        {reading ? 'Reading size…' : 'Size detail (per collection and index)'}
      </button>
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
        {detail && 'error' in detail && <p className="examples-intro">{detail.error}</p>}
        {detail && 'lines' in detail && (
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
