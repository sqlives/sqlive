import { compileQuery } from './query';
import type { CompileOptions } from './query';
import { matchRanges, parseQuery, phraseQuery, substringQuery, substringText, textOf, wordsQuery } from './search';
import type { ColumnGroup, ParsedQuery, TextRange } from './search';
import { DATA_COLUMN, getPath, jsonPathLiteral, quoteIdent } from './table';
import type { SearchDef, SearchFieldDef, TableDef } from './table';
import { SqliveQueryError } from './types';
import type { Query, Selector, SqlRow, SqlStatement, SqlValue } from './types';

export type SearchOptions<Doc = any> = {
  /** Only documents that also match this selector. */
  selector?: Selector<Doc>;
  /**
   * Looks for the text only in these search fields (their paths, as the schema lists them: `name`,
   * `phones`), not in all of them. For a result per field: a contact found by name, then the ones
   * found by phone, each with its own `limit` and `skip`. The hits' `fields` and `ranges` are
   * those of these fields alone. A path that is not a search field is an error.
   */
  fields?: string[];
  /** Results to return. Default 50. */
  limit?: number;
  /** Results to leave out first, for the next page. */
  skip?: number;
  /**
   * Groups the matches by this field (a path that holds one value) and returns one result per
   * group: its best match, with `group` and `count`. Matching comments grouped by `task_id`, say.
   * Documents with no value there are left out.
   */
  groupBy?: (keyof Doc & string) | (string & {});
  /**
   * - `relevance` (the default): best match first. The query's words in a row in one field rank
   *   first, then all its words anywhere, then a substring match; within each, bm25 with the
   *   fields' weights decides. With `groupBy`, groups follow their best match the same way, but
   *   between groups whose best matches are alike (both words in a row, say) the one with more
   *   matches comes first, and only then bm25.
   * - `matches`: with `groupBy`, the groups with the most matches first, then by relevance.
   * - a sort, as a query takes it (`[{ created_at: 'desc' }]`): in that order. With `groupBy`,
   *   each group is represented by its first match in that order, and groups follow it too.
   */
  order?: 'relevance' | 'matches' | NonNullable<Query<Doc>['sort']>;
};

export type SearchHit<Doc = any> = {
  key: string | number;
  doc: Doc;
  /**
   * bm25 relevance: higher is better, comparable between hits of one search with the same `by`.
   * 0 when `order` is a sort.
   */
  score: number;
  /**
   * How the best match was found: `phrase`, the query's words in a row in one field; `words`, all
   * of them, anywhere; `substring`, only a substring. Each ranks above the next.
   */
  by: SearchBy;
  /** The search fields the query was found in, in schema order. */
  fields: string[];
  /**
   * Where in each of those fields, as offsets into its text: for `highlight` and `snippet`. A field
   * holding an array has one entry per item that matched, keyed by the field's path and the item's
   * index (`phones.1`), with offsets into that item.
   */
  ranges: Record<string, TextRange[]>;
  /** With `groupBy`: the group's value. */
  group?: unknown;
  /** With `groupBy`: how many documents of the group match. */
  count?: number;
};

export type SearchBy = 'phrase' | 'words' | 'substring';

/**
 * The gap between kinds of match: a phrase match scores `-TIER + bm25`, a word match `bm25`, a
 * substring match `TIER + bm25`. bm25 scores are small negative numbers, so the kind decides first,
 * and `ROUND(score / TIER)` gives it back: -1, 0 or 1.
 */
const TIER = 1_000_000;
const tierOf = (score: string) => `ROUND(${score} / ${TIER})`;

const MATCHES = '_sqm';
const BEST = '_sqb';
const PICKED = '_sqx';

export type CompiledSearch = {
  statement: SqlStatement;
  query: ParsedQuery;
  grouped: boolean;
  /** Ranked by bm25; otherwise the score column holds the tier alone. */
  scored: boolean;
  /** The search fields asked for (`SearchOptions.fields`); all of them when not set. */
  fields?: ReadonlySet<string>;
};

/** One FTS5 table's matches: its query, and how a match there scores. */
export type MatchPart = { table: string; match: string; score: string; tier: number };

/** Fields of one table, grouped by how they compare a query: how they normalise, how they clean. */
const groupsOf = (fields: SearchFieldDef[], column: (f: SearchFieldDef) => string): ColumnGroup[] => {
  const groups = new Map<string, ColumnGroup>();
  for (const field of fields) {
    const key = `${field.normalize} ${JSON.stringify(field.cleanup ?? null)}`;
    let group = groups.get(key);
    if (!group) {
      group = { normalize: field.normalize, columns: [], ...(field.cleanup ? { cleanup: field.cleanup } : {}) };
      groups.set(key, group);
    }
    group.columns.push(column(field));
  }
  return [...groups.values()];
};

/**
 * The FTS5 queries a search runs: on the word table, the substring table, or both. With `only`, the
 * match looks in the columns of those fields; the scores still list the weights of every column of
 * the table, as bm25 reads them by position.
 */
const matchParts = (search: SearchDef, query: ParsedQuery, only?: ReadonlySet<string>): MatchPart[] => {
  const parts: MatchPart[] = [];
  const inScope = (field: SearchFieldDef) => !only || only.has(field.path);
  const words = search.fields.filter((f) => f.wordColumn);
  const groups = groupsOf(words.filter(inScope), (f) => f.wordColumn!);
  const match = wordsQuery(groups, query);
  if (search.wordTable && match) {
    const fts = quoteIdent(search.wordTable);
    const bm25 = `bm25(${fts}, ${words.map((f) => f.weight).join(', ')})`;
    const phrase = phraseQuery(groups, query);
    if (phrase) parts.push({ table: fts, match: phrase, score: `${-TIER} + ${bm25}`, tier: -TIER });
    parts.push({ table: fts, match, score: bm25, tier: 0 });
  }
  const substrings = search.fields.filter((f) => f.substringColumn);
  // One alternative per way of comparing: folded, digits, accents off, as typed; and per cleanup.
  const kinds = new Map<string, SearchFieldDef[]>();
  for (const field of substrings.filter(inScope)) {
    const key = `${field.normalize} ${field.digits} ${JSON.stringify(field.cleanup ?? null)}`;
    kinds.set(key, [...(kinds.get(key) ?? []), field]);
  }
  const alternatives = [...kinds.values()]
    .map((fields) => {
      const { normalize, digits, cleanup } = fields[0];
      return substringQuery(
        fields.map((f) => f.substringColumn!),
        substringText(query, normalize, digits, cleanup)
      );
    })
    .filter((q): q is string => !!q);
  if (search.substringTable && alternatives.length) {
    const fts = quoteIdent(search.substringTable);
    parts.push({
      table: fts,
      match: alternatives.map((q) => `(${q})`).join(' OR '),
      score: `${TIER} + bm25(${fts}, ${substrings.map((f) => f.weight).join(', ')})`,
      tier: TIER,
    });
  }
  return parts;
};

/** The FTS5 queries a search for `text` runs, best tier first: for the devtools' Search tab. */
export const searchParts = (search: SearchDef, text: string, only?: ReadonlySet<string>): MatchPart[] =>
  matchParts(search, parseQuery(text), only);

/** The fields a search is limited to, checked against the schema's search fields. `undefined`: all of them. */
const scopeOf = (table: TableDef, fields: string[] | undefined): ReadonlySet<string> | undefined => {
  if (!fields) return undefined;
  const known = table.search!.fields.map((field) => field.path);
  if (!fields.length) throw new SqliveQueryError(`search fields of ${table.name} are empty: name at least one`);
  const unknown = fields.filter((path) => !known.includes(path));
  if (unknown.length) {
    throw new SqliveQueryError(
      `${unknown.join(', ')} is not a search field of ${table.name} (search fields: ${known.join(', ')})`
    );
  }
  return new Set(fields);
};

/**
 * One statement for a search: the FTS5 matches, joined to the collection's rows, filtered by the
 * selector, ordered, and grouped when asked. Only rowids and scores travel through the ordering
 * and the grouping; documents are read for the returned rows alone. `undefined` when the text
 * holds nothing to search.
 *
 * FTS5 refuses `bm25()` inside an aggregate or a window function, so a grouping that ranks by it,
 * like matches from two tables (which must be merged), first materialises the scores.
 */
export const compileSearch = (
  table: TableDef,
  text: string,
  options: SearchOptions,
  compileOptions: CompileOptions = {}
): CompiledSearch | undefined => {
  const search = table.search;
  if (!search) throw new SqliveQueryError(`collection ${table.name} declares no search fields`);
  const query = parseQuery(text);
  const only = scopeOf(table, options.fields);
  const parts = matchParts(search, query, only);
  if (!parts.length) return undefined;
  const order = options.order || 'relevance';
  const sorted = Array.isArray(order);
  if (order === 'matches' && !options.groupBy) throw new SqliveQueryError("order 'matches' needs groupBy");
  if (!sorted && order !== 'relevance' && order !== 'matches') {
    throw new SqliveQueryError(`unknown search order ${String(order)}`);
  }
  const compiled = compileQuery(
    table,
    { selector: options.selector, sort: sorted ? order : undefined },
    compileOptions
  );
  const main = quoteIdent(table.name);
  const rowid = `${main}.rowid`;
  const limit = options.limit ?? 50;
  const skip = options.skip || 0;
  const grouped = !!options.groupBy;
  // A sorted search never ranks, so it skips bm25 altogether: its score is the tier alone.
  const scored = !sorted;
  const filtered = compiled.where !== '1';

  // `source` is a FROM ... WHERE over the matching rows, with `score` (0 when not scored) and
  // `row`, the main table's rowid; `ctes` what it needs first.
  let ctes = '';
  let source: string;
  let score: string;
  let row = rowid;
  const params: SqlValue[] = [];
  if (parts.length === 1 && !(grouped && scored)) {
    const [part] = parts;
    params.push(part.match);
    score = scored ? part.score : String(part.tier);
    if (!filtered && !sorted && !grouped) {
      // Nothing to read from the main table until the page is known.
      source = `FROM ${part.table} WHERE ${part.table} MATCH ?`;
      row = `${part.table}.rowid`;
    } else {
      source = `FROM ${part.table} CROSS JOIN ${main} ON ${rowid} = ${part.table}.rowid WHERE ${part.table} MATCH ? AND ${compiled.where}`;
    }
  } else {
    parts.forEach((part) => params.push(part.match));
    const selects = parts.map(
      (part, i) =>
        `SELECT rowid${i ? '' : ' AS _sqr'}, ${scored ? part.score : part.tier}${i ? '' : ' AS _sqscore'} FROM ${part.table} WHERE ${part.table} MATCH ?`
    );
    ctes =
      `WITH ${MATCHES} AS MATERIALIZED (${selects.join(' UNION ALL ')}), ` +
      (parts.length > 1
        ? `${BEST} AS (SELECT _sqr, MIN(_sqscore) AS _sqscore FROM ${MATCHES} GROUP BY _sqr)`
        : `${BEST} AS (SELECT _sqr, _sqscore FROM ${MATCHES})`);
    if (!filtered && !sorted && !grouped) {
      source = `FROM ${BEST}`;
      row = `${BEST}._sqr`;
    } else {
      source = `FROM ${BEST} CROSS JOIN ${main} ON ${rowid} = ${BEST}._sqr WHERE ${compiled.where}`;
    }
    score = `${BEST}._sqscore`;
  }
  params.push(...compiled.params);
  const head =
    `SELECT ${main}.${quoteIdent(table.primaryPath)} AS k, ${main}.${quoteIdent(DATA_COLUMN)} AS d` +
    table.resultColumns(main);

  if (!grouped) {
    const inner = sorted ? compiled.orderBy : '_sqscore, _sqr';
    const outer = sorted ? compiled.orderBy : `${PICKED}._sqscore, ${PICKED}._sqr`;
    return {
      statement: {
        sql:
          `${ctes} ${head}, ${PICKED}._sqscore AS s FROM (SELECT ${row} AS _sqr, ${score} AS _sqscore ${source} ` +
          `ORDER BY ${inner} LIMIT ? OFFSET ?) AS ${PICKED} CROSS JOIN ${main} ON ${rowid} = ${PICKED}._sqr ORDER BY ${outer}`,
        params: [...params, limit, skip],
      },
      query,
      grouped: false,
      scored,
      fields: only,
    };
  }

  const info = table.resolvePath(options.groupBy!);
  if (info.kind === 'array') throw new SqliveQueryError(`cannot group by a path through an array (${options.groupBy})`);
  const pathExpr = (path: Exclude<typeof info, { kind: 'array' }>) =>
    path.kind === 'column'
      ? `${main}.${quoteIdent(path.field)}`
      : `json_extract(${main}.${quoteIdent(DATA_COLUMN)}, ${jsonPathLiteral(path.path)})`;
  const group = pathExpr(info);
  const terms = sorted ? (order as Record<string, string>[]).flatMap((entry) => Object.entries(entry)) : [];
  let picked: string;
  let groupOrder: (at: string) => string;
  if (!sorted || terms.length === 1) {
    // One pass of GROUP BY. With exactly one min() or max() in a query, SQLite takes the bare
    // columns (the rowid here) from the row that holds it: the group's best match, or its first
    // under a one-field sort.
    let pick: string;
    if (sorted) {
      const [path, direction] = terms[0];
      const sortInfo = table.resolvePath(path);
      if (sortInfo.kind === 'array') throw new SqliveQueryError(`cannot sort by a path through an array (${path})`);
      const desc = String(direction).toLowerCase() === 'desc';
      pick = `${desc ? 'MAX' : 'MIN'}(${pathExpr(sortInfo)}) AS _sqo, ${score} AS _sqscore`;
      groupOrder = (at) => `${at}_sqo ${desc ? 'DESC' : 'ASC'}, ${at}_sqg`;
    } else {
      pick = `MIN(${score}) AS _sqscore`;
      // `relevance`: the kind of the best match, then how many match, then bm25.
      groupOrder =
        order === 'matches'
          ? (at) => `${at}_sqn DESC, ${at}_sqscore, ${at}_sqg`
          : (at) => `${tierOf(`${at}_sqscore`)}, ${at}_sqn DESC, ${at}_sqscore, ${at}_sqg`;
    }
    picked =
      `SELECT ${group} AS _sqg, COUNT(*) AS _sqn, ${pick}, ${rowid} AS _sqr ${source} AND ${group} IS NOT NULL ` +
      `GROUP BY _sqg ORDER BY ${groupOrder('')} LIMIT ? OFFSET ?`;
  } else {
    // A sort on several fields: each group's first row by a window over the matches.
    groupOrder = (at) => `${at}_sqo`;
    picked =
      `SELECT * FROM (SELECT ${rowid} AS _sqr, ${score} AS _sqscore, ${group} AS _sqg, ` +
      `COUNT(*) OVER (PARTITION BY ${group}) AS _sqn, ` +
      `ROW_NUMBER() OVER (PARTITION BY ${group} ORDER BY ${compiled.orderBy}) AS _sqi, ` +
      `ROW_NUMBER() OVER (ORDER BY ${compiled.orderBy}) AS _sqo ` +
      `${source} AND ${group} IS NOT NULL) WHERE _sqi = 1 ORDER BY _sqo LIMIT ? OFFSET ?`;
  }
  return {
    statement: {
      sql:
        `${ctes} ${head}, ${PICKED}._sqscore AS s, ${PICKED}._sqg AS g, ${PICKED}._sqn AS n ` +
        `FROM (${picked}) AS ${PICKED} CROSS JOIN ${main} ON ${rowid} = ${PICKED}._sqr ORDER BY ${groupOrder(`${PICKED}.`)}`,
      params: [...params, limit, skip],
    },
    query,
    grouped: true,
    scored,
    fields: only,
  };
};

/** Turns the rows of a search into hits, finding where each one matched. */
export const searchHits = <Doc>(table: TableDef, compiled: CompiledSearch, rows: SqlRow[]): SearchHit<Doc>[] => {
  const fields = table.search!.fields;
  return rows.map((row) => {
    const doc = table.parse(row);
    const raw = Number(row.s);
    const tier = Math.round(raw / TIER);
    const score = compiled.scored ? -(raw - tier * TIER) || 0 : 0;
    const hit: SearchHit<Doc> = {
      key: row.k,
      doc,
      score,
      by: tier < 0 ? 'phrase' : tier > 0 ? 'substring' : 'words',
      fields: [],
      ranges: {},
    };
    for (const field of fields) {
      if (compiled.fields && !compiled.fields.has(field.path)) continue;
      const value = getPath(doc, field.segments);
      if (Array.isArray(value)) {
        // Each item on its own, as it is indexed: `phones.1` for the second item.
        let found = false;
        value.forEach((item, index) => {
          const text = textOf(item);
          const ranges = text === undefined ? [] : matchRanges(text, compiled.query, field);
          if (!ranges.length) return;
          found = true;
          hit.ranges[`${field.path}.${index}`] = ranges;
        });
        if (found) hit.fields.push(field.path);
        continue;
      }
      const text = textOf(value);
      if (text === undefined) continue;
      const ranges = matchRanges(text, compiled.query, field);
      if (!ranges.length) continue;
      hit.fields.push(field.path);
      hit.ranges[field.path] = ranges;
    }
    if (compiled.grouped) {
      hit.group = row.g;
      hit.count = Number(row.n);
    }
    return hit;
  });
};
