import { useState } from 'react';
import type { ReactNode } from 'react';
import { cellKind } from './format';

/** Levels open at first; deeper objects start folded. */
const OPEN_DEPTH = 2;

const isBranch = (value: unknown): value is object => value !== null && typeof value === 'object';

function Leaf({ value }: { value: unknown }) {
  const kind = cellKind(value);
  return <span className={`sqd-j-${kind}`}>{typeof value === 'string' ? JSON.stringify(value) : String(value)}</span>;
}

function Node({ name, value, depth, open }: { name?: string; value: unknown; depth: number; open: number }) {
  const [shown, setShown] = useState(depth < open);
  const label = name !== undefined && <span className="sqd-j-key">{name}: </span>;
  if (!isBranch(value)) {
    return (
      <div className="sqd-j-row">
        {label}
        <Leaf value={value} />
      </div>
    );
  }
  const array = Array.isArray(value);
  const entries: [string, unknown][] = array ? value.map((v, i) => [String(i), v]) : Object.entries(value);
  const [start, end] = array ? ['[', ']'] : ['{', '}'];
  if (!entries.length) {
    return (
      <div className="sqd-j-row">
        {label}
        <span className="sqd-j-punct">{start + end}</span>
      </div>
    );
  }
  return (
    <div>
      <div className="sqd-j-row sqd-j-branch" onClick={() => setShown((s) => !s)}>
        <span className="sqd-j-toggle">{shown ? '▾' : '▸'}</span>
        {label}
        <span className="sqd-j-punct">{start}</span>
        {!shown && (
          <span className="sqd-j-more">
            {` ${entries.length} ${array ? (entries.length === 1 ? 'item' : 'items') : entries.length === 1 ? 'key' : 'keys'} `}
            <span className="sqd-j-punct">{end}</span>
          </span>
        )}
      </div>
      {shown && (
        <>
          <div className="sqd-j-children">
            {entries.map(([key, child]) => (
              <Node key={key} name={key} value={child} depth={depth + 1} open={open} />
            ))}
          </div>
          <div className="sqd-j-row sqd-j-punct">{end}</div>
        </>
      )}
    </div>
  );
}

/**
 * A pane with one JSON value as a tree that folds, beside a table: a document, or a cell that
 * holds JSON.
 */
export function JsonPane({
  title,
  note,
  value,
  actions,
  onClose,
}: {
  title: ReactNode;
  note?: ReactNode;
  value: unknown;
  /** Buttons before Copy and Close: Edit and Delete of a document. */
  actions?: ReactNode;
  onClose: () => void;
}) {
  // Remounting the tree with another depth opens or folds every level.
  const [open, setOpen] = useState({ depth: OPEN_DEPTH, n: 0 });
  return (
    <div className="sqd-detail">
      <div className="sqd-bar">
        <strong className="sqd-detail-title">{title}</strong>
        <span style={{ flex: 1 }} />
        <button title="Open every level" onClick={() => setOpen((o) => ({ depth: Infinity, n: o.n + 1 }))}>
          Expand
        </button>
        <button title="Fold to the first level" onClick={() => setOpen((o) => ({ depth: 1, n: o.n + 1 }))}>
          Collapse
        </button>
        {actions}
        <button onClick={() => void navigator.clipboard?.writeText(JSON.stringify(value, null, 2))}>Copy</button>
        <button onClick={onClose}>Close</button>
      </div>
      {note && <div className="sqd-note">{note}</div>}
      <div className="sqd-json">
        <Node key={open.n} value={value} depth={0} open={open.depth} />
      </div>
    </div>
  );
}
