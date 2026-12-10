import { columnResizingFeature, columnSizingFeature, tableFeatures, useTable } from '@tanstack/react-table';
import type { ColumnDef } from '@tanstack/react-table';
import { useVirtualizer } from '@tanstack/react-virtual';
import { useMemo, useRef } from 'react';
import type { ReactNode } from 'react';
import { cellKind, cellText, jsonOf } from './format';

type Row = Record<string, unknown>;

const features = tableFeatures({ columnSizingFeature, columnResizingFeature });

/** Rows past this many are drawn as they scroll into view. */
const VIRTUAL_FROM = 150;
const ROW_HEIGHT = 27;

export type GridProps = {
  columns: readonly string[];
  rows: readonly Row[];
  /** A column before the others, drawn by the caller (the score of a search hit). */
  lead?: { title: string; cell: (row: Row, index: number) => ReactNode };
  rowKey?: (row: Row, index: number) => string;
  selected?: string;
  onSelect?: (row: Row, index: number) => void;
  /**
   * Called for a click on a cell that holds JSON (an object, or text such as `_data`), instead of
   * `onSelect`. Such cells are marked so they look clickable.
   */
  onJson?: (column: string, json: object, row: Row, index: number) => void;
  /** The cell open in `onJson`'s viewer, as `rowKey:column`. */
  openCell?: string;
  /** First widths of some columns, in pixels; the others are guessed from the values. */
  widths?: Readonly<Record<string, number>>;
};

/** A first width for a column, from its name and the values on the page. */
const widthOf = (column: string, rows: readonly Row[]): number => {
  let chars = column.length;
  for (let i = 0; i < Math.min(rows.length, 50); i++) chars = Math.max(chars, cellText(rows[i][column]).length);
  return Math.min(360, Math.max(64, chars * 7.4 + 24));
};

/**
 * A table of values, one row per document or SQL row, with columns that resize by dragging the
 * edge of their header. Long results are virtualized: only the rows in view are in the DOM.
 */
export function Grid({ columns, rows, lead, rowKey, selected, onSelect, onJson, openCell, widths }: GridProps) {
  const scroller = useRef<HTMLDivElement>(null);
  const defs = useMemo<ColumnDef<typeof features, Row>[]>(
    () => [
      ...(lead ? [{ id: '\u0000lead', header: lead.title, size: 70, accessorFn: () => null }] : []),
      ...columns.map((column) => ({
        id: column,
        header: column,
        size: widths?.[column] ?? widthOf(column, rows),
        minSize: 40,
        accessorFn: (row: Row) => row[column],
      })),
    ],
    // Widths are guessed once per set of columns, not again on every page.
    [columns.join('\u0000'), !!lead]
  );
  const table = useTable({
    features,
    columns: defs,
    data: rows as Row[],
    columnResizeMode: 'onChange',
    getRowId: rowKey ? (row: Row, index: number) => rowKey(row, index) : undefined,
  });

  const virtual = rows.length > VIRTUAL_FROM;
  const virtualizer = useVirtualizer({
    count: virtual ? rows.length : 0,
    getScrollElement: () => scroller.current,
    estimateSize: () => ROW_HEIGHT,
    overscan: 12,
  });
  const all = table.getRowModel().rows;
  const items = virtual ? virtualizer.getVirtualItems() : undefined;
  const shown = items ? items.map((item) => all[item.index]) : all;
  const top = items?.[0]?.start ?? 0;
  const bottom = items?.length ? virtualizer.getTotalSize() - items[items.length - 1].end : 0;
  const span = defs.length;

  return (
    <div className="sqd-grid" ref={scroller}>
      <table className="sqd-fixed" style={{ width: table.getTotalSize() }}>
        <thead>
          {table.getHeaderGroups().map((group) => (
            <tr key={group.id}>
              {group.headers.map((header) => (
                <th key={header.id} style={{ width: header.getSize() }} title={String(header.column.id)}>
                  {header.column.id === '\u0000lead' ? lead?.title : header.column.id}
                  <div
                    className={`sqd-resize${header.column.getIsResizing() ? ' sqd-on' : ''}`}
                    onMouseDown={header.getResizeHandler()}
                    onTouchStart={header.getResizeHandler()}
                    onDoubleClick={() => header.column.resetSize()}
                  />
                </th>
              ))}
            </tr>
          ))}
        </thead>
        <tbody className={onSelect || onJson ? 'sqd-click' : undefined}>
          {top > 0 && (
            <tr className="sqd-spacer" style={{ height: top }}>
              <td colSpan={span} />
            </tr>
          )}
          {shown.map((row, i) => {
            const index = items ? items[i].index : i;
            return (
              <tr
                key={row.id}
                data-index={index}
                ref={virtual ? virtualizer.measureElement : undefined}
                className={selected !== undefined && row.id === selected ? 'sqd-on' : undefined}
                onClick={onSelect ? () => onSelect(row.original, index) : undefined}
              >
                {row.getAllCells().map((cell) => {
                  if (cell.column.id === '\u0000lead') {
                    return (
                      <td key={cell.id} className="sqd-number">
                        {lead?.cell(row.original, index)}
                      </td>
                    );
                  }
                  const value = cell.getValue();
                  const column = cell.column.id;
                  const json = onJson ? jsonOf(value) : undefined;
                  const kind = cellKind(value);
                  const className = json
                    ? `${kind} json${openCell === `${row.id}:${column}` ? ' sqd-open' : ''}`
                    : kind;
                  return (
                    <td
                      key={cell.id}
                      className={className}
                      title={json ? 'Click to open as JSON' : cellText(value, 2000)}
                      onClick={
                        json
                          ? (event) => {
                              event.stopPropagation();
                              onJson!(column, json, row.original, index);
                            }
                          : undefined
                      }
                    >
                      {cellText(value, 200)}
                    </td>
                  );
                })}
              </tr>
            );
          })}
          {bottom > 0 && (
            <tr className="sqd-spacer" style={{ height: bottom }}>
              <td colSpan={span} />
            </tr>
          )}
        </tbody>
      </table>
    </div>
  );
}
