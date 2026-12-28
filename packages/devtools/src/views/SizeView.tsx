import { useState } from 'react';
import type { DatabaseSize } from '@sqlive/core';
import type { Inspector } from '@sqlive/core/plugins';
import { formatBytes, formatMs } from '../format';

type Line = { label: string; bytes: number; head: boolean };

/** The lines of the size table: the file, then each collection with its parts, biggest first. */
const linesOf = (size: DatabaseSize): Line[] => {
  const lines: Line[] = [{ label: 'database', bytes: size.bytes, head: true }];
  let counted = 0;
  for (const [name, c] of Object.entries(size.collections || {}).sort((a, b) => b[1].bytes - a[1].bytes)) {
    counted += c.bytes;
    lines.push({ label: name, bytes: c.bytes, head: true });
    const parts: [string, number][] = [['documents', c.documents], ...Object.entries(c.indexes)];
    if (c.search.words !== undefined) parts.push(['search: words', c.search.words]);
    if (c.search.substring !== undefined) parts.push(['search: substring', c.search.substring]);
    parts.sort((a, b) => b[1] - a[1]).forEach(([label, bytes]) => lines.push({ label, bytes, head: false }));
  }
  lines.push({ label: 'free pages', bytes: size.freeBytes, head: true });
  if (size.collections) {
    lines.push({
      label: 'SQLite own (schema, meta)',
      bytes: Math.max(0, size.bytes - size.freeBytes - counted),
      head: true,
    });
  }
  return lines;
};

/** `db.size({ collections: true })`, read on demand: it reads every page of the file. */
export function SizeView({ inspector }: { inspector: Inspector }) {
  const [state, setState] = useState<
    { reading: true } | { size: DatabaseSize; ms: number } | { error: string } | undefined
  >();

  const read = async () => {
    setState({ reading: true });
    const started = performance.now();
    try {
      const size = await inspector.size({ collections: true });
      setState({ size, ms: performance.now() - started });
    } catch (err: any) {
      setState({ error: String(err?.message || err) });
    }
  };

  return (
    <>
      <div className="sqd-bar">
        <button className="sqd-primary" disabled={!!state && 'reading' in state} onClick={() => void read()}>
          Read sizes
        </button>
        <span className="sqd-note">Each collection, its indexes and search tables. Reads every page of the file.</span>
      </div>
      {state && 'reading' in state && <p className="sqd-note">Reading every page…</p>}
      {state && 'error' in state && <p className="sqd-error">{state.error}</p>}
      {state && 'size' in state && (
        <div className="sqd-detail">
          <p className="sqd-note">
            {`Read in ${formatMs(state.ms)}.`}
            {!state.size.collections && ' This SQLite build has no dbstat table: only the total is known.'}
          </p>
          <div className="sqd-grid">
            <table>
              <tbody>
                {linesOf(state.size).map((line, i) => (
                  <tr key={i} className={line.head ? 'sqd-head' : 'sqd-part'}>
                    <td>{line.label}</td>
                    <td className="sqd-number">{formatBytes(line.bytes)}</td>
                    <td className="sqd-number sqd-share">
                      {state.size.bytes ? `${((line.bytes / state.size.bytes) * 100).toFixed(1)}%` : '–'}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </>
  );
}
