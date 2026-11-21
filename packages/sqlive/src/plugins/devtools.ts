import { planLines, planWarnings } from '../explain';
import type { Plugin, QueryEvent } from '../plugin';
import type { SqlDriver } from '../types';

/** A query whose plan has steps that grow with the table. */
export type QueryReport = QueryEvent & { plan: string[]; warnings: string[] };

export type DevtoolsOptions = {
  /** Called once per distinct statement whose plan has warnings. Default: `console.warn`. */
  onWarning?: (report: QueryReport) => void;
  /** Distinct statements remembered, so each is explained once. Default 500. */
  maxStatements?: number;
};

/**
 * Checks the plan of every query the collections compile, while developing.
 *
 * Each distinct statement is explained once (`EXPLAIN QUERY PLAN`, off the query's own path) and
 * reported when SQLite would scan a whole table or sort every match to answer it: the two usual
 * reasons a list that was quick with test data gets slow with real data. The fix is nearly always
 * an index; the warning says which step needs one.
 *
 * Not for production: explaining costs a round trip per new statement.
 */
export const devtools = (options: DevtoolsOptions = {}): Plugin => {
  const max = options.maxStatements ?? 500;
  const onWarning =
    options.onWarning ||
    ((report: QueryReport) =>
      console.warn(
        `[sqlive] ${report.collection} ${report.kind}: ${report.warnings.join('; ')}\n  ${report.statement.sql}`
      ));
  const seen = new Set<string>();
  let driver: SqlDriver | undefined;

  return {
    name: 'devtools',
    onOpen(context) {
      driver = context.driver;
    },
    onQuery(event) {
      const key = `${event.collection}\n${event.statement.sql}`;
      if (!driver || seen.has(key)) return;
      if (seen.size >= max) seen.delete(seen.values().next().value!);
      seen.add(key);
      const { sql, params } = event.statement;
      driver
        .execute([{ sql: `EXPLAIN QUERY PLAN ${sql}`, params }])
        .then(([rows]) => {
          const lines = planLines(rows);
          // A planned page merges its branches' pages at the top; that sort is expected.
          const warnings = planWarnings(lines, !!event.driver);
          if (!warnings.length) return;
          onWarning({
            ...event,
            plan: lines.map(({ depth, detail }) => `${'  '.repeat(depth)}${detail}`),
            warnings,
          });
        })
        .catch(() => undefined);
    },
  };
};
