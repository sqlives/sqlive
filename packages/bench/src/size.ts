import type { CompactOptions, Database, DatabaseSize } from '@sqlive/core';

export const formatBytes = (bytes: number): string =>
  bytes >= 1024 * 1024 ? `${(bytes / 1024 / 1024).toFixed(1)} MB` : `${Math.round(bytes / 1024)} KB`;

/** The size row of the metrics panels: `20.1 MB · 4 KB free`. Cheap, so it can be refreshed often. */
export const sizeSummary = (size: DatabaseSize): string =>
  size.freeBytes ? `${formatBytes(size.bytes)} · ${formatBytes(size.freeBytes)} free` : formatBytes(size.bytes);

/** Runs `db.compact(options)` and says what it gave back, in how many steps. */
export async function compactWithReport(db: Database<any>, options?: CompactOptions): Promise<string> {
  const before = await db.size();
  const steps = db.stats.compactSteps;
  const start = performance.now();
  await db.compact(options);
  const ms = performance.now() - start;
  const after = await db.size();
  const done = db.stats.compactSteps - steps;
  return (
    `Compacted in ${ms.toFixed(0)} ms, ${done} step${done === 1 ? '' : 's'}: ` +
    `${formatBytes(before.bytes)} → ${formatBytes(after.bytes)}, ` +
    `${formatBytes(Math.max(0, before.bytes - after.bytes))} given back, ${formatBytes(after.freeBytes)} left free.`
  );
}

/** Free pages in a size detail, 0 when there are none. */
export const freeBytesOf = (detail: SizeDetail | undefined): number =>
  detail?.lines.find((line) => line.label === 'free pages')?.bytes || 0;

/** One line of the size detail. `depth` 1 is a part of the collection above it. */
export type SizeLine = { label: string; bytes: number; depth: 0 | 1; share: string };

export type SizeDetail = { lines: SizeLine[]; ms: number; note?: string };

/**
 * `db.size({ collections: true })` as lines: each collection, then its documents, indexes and
 * search tables, biggest first. It reads every page of the file, so it only runs on a button press.
 */
export async function sizeDetail(db: Database<any>): Promise<SizeDetail> {
  const start = performance.now();
  const size = await db.size({ collections: true });
  const ms = performance.now() - start;
  const share = (bytes: number) => (size.bytes ? `${((bytes / size.bytes) * 100).toFixed(1)}%` : '–');
  const line = (label: string, bytes: number, depth: 0 | 1): SizeLine => ({ label, bytes, depth, share: share(bytes) });
  const lines: SizeLine[] = [line('database', size.bytes, 0)];
  if (!size.collections) return { lines, ms, note: 'This SQLite build has no dbstat table: only the total is known.' };
  let counted = 0;
  for (const [name, c] of Object.entries(size.collections).sort((a, b) => b[1].bytes - a[1].bytes)) {
    counted += c.bytes;
    lines.push(line(name, c.bytes, 0));
    const parts: [string, number][] = [['documents', c.documents]];
    for (const [index, bytes] of Object.entries(c.indexes)) {
      // idx_<collection>_<fields> for column indexes, <collection>__<path> for array indexes.
      const label = index.startsWith(`idx_${name}_`)
        ? `index ${index.slice(`idx_${name}_`.length)}`
        : index.startsWith(`${name}__`)
          ? `array index ${index.slice(name.length + 2)}`
          : index;
      parts.push([label, bytes]);
    }
    if (c.search.words !== undefined) parts.push(['search: words', c.search.words]);
    if (c.search.substring !== undefined) parts.push(['search: substring', c.search.substring]);
    for (const [label, bytes] of parts.sort((a, b) => b[1] - a[1])) lines.push(line(label, bytes, 1));
  }
  lines.push(line('free pages', size.freeBytes, 0));
  lines.push(line('SQLite own (schema, meta)', Math.max(0, size.bytes - size.freeBytes - counted), 0));
  return { lines, ms };
}
