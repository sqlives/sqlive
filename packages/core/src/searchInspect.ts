import { fold, indexedValue } from './search';
import type { SearchCleanup, SearchNormalize, SearchSync } from './search';
import { searchParts } from './searchQuery';
import { quoteIdent } from './table';
import type { TableDef } from './table';
import { SqliveError } from './types';
import type { SqlDriver } from './types';

/** A search field as the file records it. */
export type InspectedSearchField = {
  path: string;
  weight: number;
  words: boolean;
  substring: boolean;
  digits: boolean;
  normalize: SearchNormalize;
  cleanup?: Required<SearchCleanup>;
};

/** One FTS5 table of a collection's search, and what it holds. */
export type InspectedSearchTable = {
  kind: 'words' | 'substring';
  name: string;
  /** The `tokenize` option it was created with. */
  tokenizer: string;
  /** Rows of its `_docsize` table: the documents it holds an entry of. */
  documents: number;
  /** B-trees its index is made of. FTS5 merges them as it is written; see `db.optimizeSearch()`. */
  segments: number;
  /** Bytes of its shadow tables (`data`, `idx`, `docsize`, …), when SQLite has `dbstat`. */
  bytes?: Record<string, number>;
};

export type InspectedSearch = {
  collection: string;
  sync: SearchSync;
  fields: InspectedSearchField[];
  tables: InspectedSearchTable[];
};

/** A dictionary's terms of one kind, from FTS5's own vocabulary. */
export type SearchTermKind = 'letters' | 'letters+digits' | 'digits' | 'long';

export type SearchVocabulary = {
  /** Distinct terms: entries of the dictionary. */
  terms: number;
  /** Every occurrence of every term. */
  tokens: number;
  /** Terms that appear once in the whole index: ids, codes, typos. Most of a dictionary's growth. */
  hapax: number;
  kinds: { kind: SearchTermKind; terms: number; tokens: number; hapax: number }[];
  ms: number;
};

export type SearchTerm = { term: string; documents: number; count: number };

export type SearchTermsOptions = {
  /** Terms starting with this, folded as the table's fields fold text. */
  prefix?: string;
  /** Default `term`. */
  order?: 'term' | 'documents' | 'count';
  descending?: boolean;
  /** Only the terms that appear once. */
  hapax?: boolean;
  kind?: SearchTermKind;
  /** Default 100. */
  limit?: number;
  offset?: number;
};

/** One FTS5 query a search runs, and how many documents it matches on its own. */
export type SearchPart = {
  table: string;
  by: 'phrase' | 'words' | 'substring';
  match: string;
  hits: number;
};

/** Longer than this, a term is `long` whatever it is made of. */
const LONG_TERM = 20;
const KIND_SQL =
  `CASE WHEN length(term) > ${LONG_TERM} THEN 'long' ` +
  `WHEN term NOT GLOB '*[^0-9]*' THEN 'digits' ` +
  `WHEN term GLOB '*[0-9]*' THEN 'letters+digits' ELSE 'letters' END`;

const searchOf = (def: TableDef) => {
  if (!def.search) throw new SqliveError(`collection ${def.name} has no search`);
  return def.search;
};

const tablesOf = (def: TableDef) => {
  const search = searchOf(def);
  return [
    { kind: 'words' as const, name: search.wordTable, fields: search.fields.filter((f) => f.words) },
    { kind: 'substring' as const, name: search.substringTable, fields: search.fields.filter((f) => f.substring) },
  ].filter((t): t is { kind: 'words' | 'substring'; name: string; fields: typeof t.fields } => !!t.name);
};

const tableOf = (def: TableDef, kind: 'words' | 'substring') => {
  const table = tablesOf(def).find((t) => t.kind === kind);
  if (!table) throw new SqliveError(`collection ${def.name} has no ${kind} search table`);
  return table;
};

const count = async (driver: SqlDriver, sql: string, params: any[] = []): Promise<number> => {
  const [[row]] = await driver.execute([{ sql, params }]);
  return Number(row ? Object.values(row)[0] : 0) || 0;
};

/** The search of a collection: its fields, and for each FTS5 table its size and documents. */
export const inspectSearch = async (driver: SqlDriver, def: TableDef): Promise<InspectedSearch> => {
  const search = searchOf(def);
  const tables: InspectedSearchTable[] = [];
  for (const { kind, name } of tablesOf(def)) {
    const [[created]] = await driver.execute([{ sql: 'SELECT sql FROM sqlite_master WHERE name = ?', params: [name] }]);
    const tokenizer = /tokenize\s*=\s*('(?:[^']|'')*'|"(?:[^"]|"")*")/i.exec(String(created?.sql || ''))?.[1] ?? '';
    const table: InspectedSearchTable = {
      kind,
      name,
      tokenizer: tokenizer.slice(1, -1).replace(/''/g, "'"),
      documents: await count(driver, `SELECT COUNT(*) FROM ${quoteIdent(`${name}_docsize`)}`).catch(() => 0),
      segments: await count(driver, `SELECT COUNT(DISTINCT segid) FROM ${quoteIdent(`${name}_idx`)}`),
    };
    try {
      const [rows] = await driver.execute([
        {
          sql: 'SELECT name, pgsize AS bytes FROM dbstat WHERE aggregate = 1 AND name IN (?, ?, ?, ?, ?)',
          params: ['data', 'idx', 'docsize', 'config', 'content'].map((part) => `${name}_${part}`),
        },
      ]);
      table.bytes = Object.fromEntries(rows.map((row) => [String(row.name).slice(name.length + 1), Number(row.bytes)]));
    } catch {
      // dbstat is a compile-time option of SQLite.
    }
    tables.push(table);
  }
  return {
    collection: def.name,
    sync: search.sync,
    fields: search.fields.map((f) => ({
      path: f.path,
      weight: f.weight,
      words: f.words,
      substring: f.substring,
      digits: f.digits,
      normalize: f.normalize,
      ...(f.cleanup ? { cleanup: f.cleanup } : {}),
    })),
    tables,
  };
};

/** FTS5's vocabulary of a table, as a temp table of the connection: created once, read many times. */
const vocabulary = async (driver: SqlDriver, table: string): Promise<string> => {
  const vocab = quoteIdent(`sqv_${table}`);
  await driver.execute([
    { sql: `CREATE VIRTUAL TABLE IF NOT EXISTS temp.${vocab} USING fts5vocab('main', ${quoteIdent(table)}, 'row')` },
  ]);
  return `temp.${vocab}`;
};

/** How big the dictionary of one search table is, and what its terms are made of. Reads it all. */
export const searchVocabulary = async (
  driver: SqlDriver,
  def: TableDef,
  kind: 'words' | 'substring'
): Promise<SearchVocabulary> => {
  const vocab = await vocabulary(driver, tableOf(def, kind).name);
  const started = performance.now();
  const [rows] = await driver.execute([
    {
      sql:
        `SELECT ${KIND_SQL} AS kind, COUNT(*) AS terms, SUM(cnt) AS tokens, SUM(cnt = 1) AS hapax ` +
        `FROM ${vocab} GROUP BY kind`,
    },
  ]);
  const kinds = rows
    .map((row) => ({
      kind: String(row.kind) as SearchTermKind,
      terms: Number(row.terms),
      tokens: Number(row.tokens) || 0,
      hapax: Number(row.hapax) || 0,
    }))
    .sort((a, b) => b.terms - a.terms);
  const sum = (key: 'terms' | 'tokens' | 'hapax') => kinds.reduce((total, k) => total + k[key], 0);
  return { terms: sum('terms'), tokens: sum('tokens'), hapax: sum('hapax'), kinds, ms: performance.now() - started };
};

/** A page of the dictionary of one search table. */
export const searchTerms = async (
  driver: SqlDriver,
  def: TableDef,
  kind: 'words' | 'substring',
  options: SearchTermsOptions = {}
): Promise<SearchTerm[]> => {
  const table = tableOf(def, kind);
  const vocab = await vocabulary(driver, table.name);
  const where: string[] = [];
  const params: (string | number)[] = [];
  let prefix = (options.prefix ?? '').toLowerCase();
  if (table.fields.every((f) => f.normalize === 'fold')) prefix = fold(prefix);
  if (prefix) {
    // A range FTS5's vocabulary reads without going through every term.
    where.push('term >= ? AND term < ?');
    params.push(prefix, `${prefix}￿`);
  }
  if (options.hapax) where.push('cnt = 1');
  if (options.kind) {
    where.push(`${KIND_SQL} = ?`);
    params.push(options.kind);
  }
  const column = options.order === 'documents' ? 'doc' : options.order === 'count' ? 'cnt' : 'term';
  const direction = options.descending ? 'DESC' : 'ASC';
  const [rows] = await driver.execute([
    {
      sql:
        `SELECT term, doc, cnt FROM ${vocab}${where.length ? ` WHERE ${where.join(' AND ')}` : ''} ` +
        `ORDER BY ${column} ${direction}${column === 'term' ? '' : ', term'} LIMIT ? OFFSET ?`,
      params: [...params, options.limit ?? 100, options.offset ?? 0],
    },
  ]);
  return rows.map((row) => ({ term: String(row.term), documents: Number(row.doc), count: Number(row.cnt) }));
};

/** The FTS5 queries a search for `text` runs, best tier first, with the documents each matches. */
export const explainSearchText = async (driver: SqlDriver, def: TableDef, text: string): Promise<SearchPart[]> => {
  const parts: SearchPart[] = [];
  for (const part of searchParts(searchOf(def), text)) {
    const hits = await count(driver, `SELECT COUNT(*) FROM ${part.table} WHERE ${part.table} MATCH ?`, [part.match]);
    parts.push({
      table: part.table.replace(/^"|"$/g, '').replace(/""/g, '"'),
      by: part.tier < 0 ? 'phrase' : part.tier > 0 ? 'substring' : 'words',
      match: part.match,
      hits,
    });
  }
  return parts;
};

/** What a field's word and substring tables would hold for `text`, cleaned and normalised as it is indexed. */
export const indexedSearchText = (
  def: TableDef,
  path: string,
  text: string
): { words: string | null; substring: string | null } => {
  const field = searchOf(def).fields.find((f) => f.path === path);
  if (!field) throw new SqliveError(`collection ${def.name} does not search ${path}`);
  return {
    words: field.words ? indexedValue(text, field, 'words') : null,
    substring: field.substring ? indexedValue(text, field, 'substring') : null,
  };
};
