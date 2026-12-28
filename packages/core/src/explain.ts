import type { DriverCandidate } from './query';
import type { SqlRow, SqlValue } from './types';

/** How SQLite will run a query, from `collection.explain(query)`. */
export type Explanation = {
  sql: string;
  params: SqlValue[];
  /** `EXPLAIN QUERY PLAN`, one line per step, nested steps indented by two spaces. */
  plan: string[];
  /** The condition that drives a planned page, and every one that could have. */
  driver?: DriverCandidate;
  candidates: DriverCandidate[];
  /** Steps that read more than the page: a scan of a whole table, or a sort of every match. */
  warnings: string[];
};

/** Turns `EXPLAIN QUERY PLAN` rows into indented lines, in the order SQLite printed them. */
export const planLines = (rows: SqlRow[]): { depth: number; detail: string }[] => {
  const depth = new Map<number, number>([[0, -1]]);
  return rows.map((row) => {
    const d = (depth.get(Number(row.parent)) ?? -1) + 1;
    depth.set(Number(row.id), d);
    return { depth: d, detail: String(row.detail) };
  });
};

/**
 * The steps of a plan that make a query's cost grow with the table rather than with the page.
 *
 * - `SCAN x` with no index: every row of `x` is read. Scans of a subquery's own result (`CO-ROUTINE`,
 *   `MATERIALIZE`) are not counted; they read what the subquery produced.
 * - `USE TEMP B-TREE FOR ORDER BY`: every match is collected and sorted before the first row comes
 *   out. `planned` skips it at the top level, where a planned page merges its branches' pages
 *   (a few pages of rows, not every match).
 */
export const planWarnings = (lines: { depth: number; detail: string }[], planned: boolean): string[] => {
  const derived = new Set<string>();
  const warnings: string[] = [];
  lines.forEach(({ depth, detail }) => {
    const sub = /^(?:CO-ROUTINE|MATERIALIZE) (.+)$/.exec(detail);
    if (sub) derived.add(sub[1]);
    const scan = /^SCAN (\S+)$/.exec(detail);
    if (scan && !derived.has(scan[1])) {
      warnings.push(`${detail}: reads every row of ${scan[1]}; an index on the filtered fields avoids it`);
    }
    if (/USE TEMP B-TREE FOR (?:RIGHT PART OF |LAST TERM OF )?ORDER BY/.test(detail) && !(planned && depth === 0)) {
      warnings.push(`${detail}: sorts every match; an index ending with the sort fields avoids it`);
    }
  });
  return warnings;
};
