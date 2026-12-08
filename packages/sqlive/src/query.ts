import {
  DATA_COLUMN,
  eachElement,
  getPath,
  jsonPathLiteral,
  quoteIdent,
  SIDE_KEY,
  SIDE_VALUE,
  sideOrderColumn,
  toSqlValue,
} from './table';
import type { MultiIndex, PathInfo, TableDef } from './table';
import { SqliveQueryError } from './types';
import type { Query, SqlRow, SqlStatement, SqlValue } from './types';

/**
 * Mango selector → SQL, plus a JS predicate and comparator with the same meaning.
 *
 * The JS half is what lets a live query answer most writes without asking the database: given the
 * document a write produced, it decides whether that document belongs in the result and where. That
 * only works if both halves agree on every case, so both are generated from one parsed tree, and
 * both decide "is this an array" from the schema rather than from the data.
 *
 * Supported: `$and $or $nor $not $eq $ne $gt $gte $lt $lte $in $nin $exists $size`, dotted paths,
 * and paths through one array the schema declares (`labels.id`, `label_ids`), matched the Mongo
 * way: true when any element matches. Not supported: `$regex`, `$elemMatch`, equality to a whole
 * array or object. Those throw rather than quietly mean something else.
 *
 * A logical operator nested under a field, `{author: {$or: [...]}}`, takes whole selectors with
 * absolute paths (`'author.id'`), not paths relative to `author`. RxDB's SQLite storage reads it
 * that way, and selectors written for it keep working.
 */

type Op = 'eq' | 'ne' | 'gt' | 'gte' | 'lt' | 'lte' | 'in' | 'nin' | 'exists' | 'size';

type Node =
  | { type: 'and' | 'or' | 'nor'; items: Node[] }
  | { type: 'not'; item: Node }
  | { type: 'field'; path: string; info: PathInfo; op: Op; value: any };

const COMPARISON_OPS: Record<string, Op> = {
  $eq: 'eq',
  $ne: 'ne',
  $gt: 'gt',
  $gte: 'gte',
  $lt: 'lt',
  $lte: 'lte',
  $in: 'in',
  $nin: 'nin',
  $exists: 'exists',
  $size: 'size',
};

const isPlainObject = (value: any): boolean =>
  value !== null && typeof value === 'object' && !Array.isArray(value) && !(value instanceof Date);

const isOperatorObject = (value: any): boolean => {
  if (!isPlainObject(value)) return false;
  const keys = Object.keys(value);
  return keys.length > 0 && keys.every((k) => k.startsWith('$'));
};

const parseSelector = (table: TableDef, selector: any): Node => {
  const items: Node[] = [];
  if (!selector) return { type: 'and', items };
  if (!isPlainObject(selector)) throw new SqliveQueryError('selector must be an object');
  Object.keys(selector).forEach((key) => {
    const value = selector[key];
    if (key === '$and' || key === '$or' || key === '$nor') {
      if (!Array.isArray(value)) throw new SqliveQueryError(`${key} needs an array`);
      items.push({
        type: key.substring(1) as 'and' | 'or' | 'nor',
        items: value.map((s: any) => parseSelector(table, s)),
      });
    } else if (key.startsWith('$')) {
      throw new SqliveQueryError(`operator ${key} is not allowed at the top level`);
    } else {
      items.push(parseField(table, key, value));
    }
  });
  return items.length === 1 ? items[0] : { type: 'and', items };
};

const parseField = (table: TableDef, path: string, value: any): Node => {
  if (isOperatorObject(value)) {
    const items: Node[] = [];
    Object.keys(value).forEach((op) => {
      const operand = value[op];
      if (op === '$or' || op === '$and' || op === '$nor') {
        // Absolute paths inside. See the file comment.
        if (!Array.isArray(operand)) throw new SqliveQueryError(`${op} needs an array`);
        items.push({
          type: op.substring(1) as 'and' | 'or' | 'nor',
          items: operand.map((s: any) => parseSelector(table, s)),
        });
      } else if (op === '$not') {
        items.push({ type: 'not', item: parseField(table, path, operand) });
      } else if (COMPARISON_OPS[op]) {
        items.push(fieldNode(table, path, COMPARISON_OPS[op], operand));
      } else {
        throw new SqliveQueryError(`operator ${op} is not supported`);
      }
    });
    return items.length === 1 ? items[0] : { type: 'and', items };
  }
  if (isPlainObject(value)) {
    // `{channel: {id: 1}}` → `channel.id = 1`. Looser than Mongo's whole-object equality, and the
    // only reading that is cheap on both sides.
    const keys = Object.keys(value);
    if (!keys.length) throw new SqliveQueryError(`empty object for ${path}`);
    const items = keys.map((k) => parseField(table, `${path}.${k}`, value[k]));
    return items.length === 1 ? items[0] : { type: 'and', items };
  }
  if (Array.isArray(value)) throw new SqliveQueryError(`equality to an array is not supported (${path})`);
  return fieldNode(table, path, 'eq', value);
};

const fieldNode = (table: TableDef, path: string, op: Op, value: any): Node => {
  const info = table.resolvePath(path);
  if ((op === 'in' || op === 'nin') && !Array.isArray(value))
    throw new SqliveQueryError(`$${op} needs an array (${path})`);
  if (op === 'size' && (info.kind !== 'array' || info.elementPath.length)) {
    throw new SqliveQueryError(`$size needs a path to an array (${path})`);
  }
  if (value instanceof RegExp) throw new SqliveQueryError('$regex is not supported');
  // One value is an equality, which is what index planning looks for.
  if (op === 'in' && value.length === 1 && value[0] !== null && value[0] !== undefined) {
    return { type: 'field', path, info, op: 'eq', value: value[0] };
  }
  return { type: 'field', path, info, op, value };
};

// ---------------------------------------------------------------------------------------------
// SQL
// ---------------------------------------------------------------------------------------------

const DATA = quoteIdent(DATA_COLUMN);

const scalarExpr = (info: PathInfo): string => {
  if (info.kind === 'column') return quoteIdent(info.field);
  if (info.kind === 'json') return `json_extract(${DATA}, ${jsonPathLiteral(info.path)})`;
  throw new Error('array path has no scalar expression');
};

/** Condition on one scalar expression. `params` is appended to in placeholder order. */
const scalarSql = (expr: string, op: Op, value: any, params: SqlValue[]): string => {
  switch (op) {
    case 'eq':
      if (value === null || value === undefined) return `${expr} IS NULL`;
      params.push(toSqlValue(value));
      return `${expr} = ?`;
    case 'ne':
      if (value === null || value === undefined) return `${expr} IS NOT NULL`;
      params.push(toSqlValue(value));
      return `(${expr} IS NULL OR ${expr} != ?)`;
    case 'gt':
    case 'gte':
    case 'lt':
    case 'lte': {
      params.push(toSqlValue(value));
      const sign = { gt: '>', gte: '>=', lt: '<', lte: '<=' }[op];
      return `${expr} ${sign} ?`;
    }
    case 'in': {
      const values = (value as any[]).filter((v) => v !== null && v !== undefined);
      const hasNull = values.length !== (value as any[]).length;
      const parts: string[] = [];
      if (values.length) {
        values.forEach((v) => params.push(toSqlValue(v)));
        parts.push(`${expr} IN (${values.map(() => '?').join(', ')})`);
      }
      if (hasNull) parts.push(`${expr} IS NULL`);
      return parts.length ? `(${parts.join(' OR ')})` : '0';
    }
    case 'nin': {
      const values = (value as any[]).filter((v) => v !== null && v !== undefined);
      const hasNull = values.length !== (value as any[]).length;
      if (!values.length) return hasNull ? `${expr} IS NOT NULL` : '1';
      values.forEach((v) => params.push(toSqlValue(v)));
      const notIn = `${expr} NOT IN (${values.map(() => '?').join(', ')})`;
      return hasNull ? `(${expr} IS NOT NULL AND ${notIn})` : `(${expr} IS NULL OR ${notIn})`;
    }
    case 'exists':
      return value ? `${expr} IS NOT NULL` : `${expr} IS NULL`;
    default:
      throw new SqliveQueryError(`operator ${op} on a scalar`);
  }
};

const arraySql = (info: Extract<PathInfo, { kind: 'array' }>, op: Op, value: any, params: SqlValue[]): string => {
  // An indexed array keeps its values in a small column of their own: far less to parse than the document.
  const column = info.multi && quoteIdent(info.multi.column);
  const source = column ? `json_each(${column})` : `json_each(${DATA}, ${jsonPathLiteral(info.arrayPath)})`;
  const element =
    !column && info.elementPath.length ? `json_extract(value, ${jsonPathLiteral(info.elementPath)})` : 'value';
  const any = (cond: string) => `EXISTS (SELECT 1 FROM ${source} WHERE ${cond})`;
  const none = (cond: string) => `NOT EXISTS (SELECT 1 FROM ${source} WHERE ${cond})`;
  const isNull = (v: any) => v === null || v === undefined;
  switch (op) {
    case 'eq':
      return isNull(value) ? none(`${element} IS NOT NULL`) : any(scalarSql(element, 'eq', value, params));
    case 'ne':
      return isNull(value) ? any(`${element} IS NOT NULL`) : none(scalarSql(element, 'eq', value, params));
    case 'gt':
    case 'gte':
    case 'lt':
    case 'lte':
      return any(scalarSql(element, op, value, params));
    case 'in': {
      const values = (value as any[]).filter((v) => !isNull(v));
      const parts: string[] = [];
      if (values.length) parts.push(any(scalarSql(element, 'in', values, params)));
      if (values.length !== (value as any[]).length) parts.push(none(`${element} IS NOT NULL`));
      return parts.length ? `(${parts.join(' OR ')})` : '0';
    }
    case 'nin': {
      const values = (value as any[]).filter((v) => !isNull(v));
      const parts: string[] = [];
      if (values.length) parts.push(none(scalarSql(element, 'in', values, params)));
      if (values.length !== (value as any[]).length) parts.push(any(`${element} IS NOT NULL`));
      return parts.length ? `(${parts.join(' AND ')})` : '1';
    }
    case 'exists':
      return value ? any(`${element} IS NOT NULL`) : none(`${element} IS NOT NULL`);
    case 'size':
      // The index column holds distinct values only; the length is the document's to say.
      if (info.multi?.compute) throw new SqliveQueryError('$size is not supported on a computed array');
      params.push(toSqlValue(value));
      return `COALESCE(json_array_length(${DATA}, ${jsonPathLiteral(info.arrayPath)}), 0) = ?`;
  }
};

type FieldNode = Extract<Node, { type: 'field' }>;

const notNull = (value: any): boolean => value !== null && value !== undefined;

/** The values of an `=` or `IN` condition when none of them is null: the forms an index can serve. */
const listedValues = (node: Node): any[] | undefined => {
  if (node.type !== 'field') return undefined;
  if (node.op === 'eq' && notNull(node.value)) return [node.value];
  if (node.op === 'in' && node.value.length && node.value.every(notNull)) return [...new Set<any>(node.value)];
  return undefined;
};

const multiOf = (node: Node): MultiIndex | undefined =>
  node.type === 'field' && node.info.kind === 'array' && listedValues(node) ? node.info.multi : undefined;

const conjunctsOf = (node: Node): Node[] => (node.type === 'and' ? node.items : [node]);

/**
 * `side` is one top-level condition on an indexed array, to be answered from the index's own table
 * instead of row by row. Only worth it when every match is wanted anyway (a count, an unlimited
 * find); a sorted, limited list is planned separately, see {@link planSelect}.
 */
const nodeSql = (node: Node, params: SqlValue[], table: TableDef, side?: Node): string => {
  const each = (items: Node[]) => items.map((n) => nodeSql(n, params, table, side));
  switch (node.type) {
    case 'and':
      return node.items.length ? `(${each(node.items).join(' AND ')})` : '1';
    case 'or':
      return node.items.length ? `(${each(node.items).join(' OR ')})` : '0';
    case 'nor':
      return node.items.length ? `NOT (${each(node.items).join(' OR ')})` : '1';
    case 'not':
      // NULL counts as "did not match", so a missing field satisfies $not as it does in Mongo.
      return `NOT COALESCE(${nodeSql(node.item, params, table)}, 0)`;
    case 'field': {
      const multi = node === side ? multiOf(node) : undefined;
      if (multi) {
        const values = listedValues(node)!;
        values.forEach((value) => params.push(toSqlValue(value)));
        return (
          `${quoteIdent(table.primaryPath)} IN (SELECT ${SIDE_KEY} FROM ${quoteIdent(multi.table)} ` +
          `WHERE ${SIDE_VALUE} IN (${values.map(() => '?').join(', ')}))`
        );
      }
      return node.info.kind === 'array'
        ? arraySql(node.info, node.op, node.value, params)
        : scalarSql(scalarExpr(node.info), node.op, node.value, params);
    }
  }
};

// ---------------------------------------------------------------------------------------------
// JS — the same semantics, evaluated on the stored document
// ---------------------------------------------------------------------------------------------

/** What SQLite would see: booleans as 0/1, missing as NULL, objects as their JSON text. */
const normalize = (value: any): any => {
  if (value === undefined || value === null) return null;
  if (typeof value === 'boolean') return value ? 1 : 0;
  if (typeof value === 'object') return JSON.stringify(value);
  return value;
};

/** SQLite's cross-type order: NULL < numbers < text. */
const typeRank = (value: any): number => (value === null ? 0 : typeof value === 'number' ? 1 : 2);

/** Three-way compare of two normalized values in SQLite order (BINARY collation for text). */
export const compareSqlValues = (a: any, b: any): number => {
  const ra = typeRank(a);
  const rb = typeRank(b);
  if (ra !== rb) return ra - rb;
  if (ra === 0) return 0;
  return a < b ? -1 : a > b ? 1 : 0;
};

const scalarMatch = (actual: any, op: Op, value: any): boolean => {
  switch (op) {
    case 'eq':
      if (value === null || value === undefined) return actual === null;
      return actual !== null && compareSqlValues(actual, normalize(value)) === 0;
    case 'ne':
      if (value === null || value === undefined) return actual !== null;
      return actual === null || compareSqlValues(actual, normalize(value)) !== 0;
    case 'gt':
    case 'gte':
    case 'lt':
    case 'lte': {
      // Any comparison with NULL is NULL in SQL, so false on either side.
      const expected = normalize(value);
      if (actual === null || expected === null) return false;
      const c = compareSqlValues(actual, expected);
      return op === 'gt' ? c > 0 : op === 'gte' ? c >= 0 : op === 'lt' ? c < 0 : c <= 0;
    }
    case 'in':
      return (value as any[]).some((v) => scalarMatch(actual, 'eq', v));
    case 'nin':
      return !(value as any[]).some((v) => scalarMatch(actual, 'eq', v));
    case 'exists':
      return value ? actual !== null : actual === null;
    default:
      return false;
  }
};

const arrayMatch = (doc: any, info: Extract<PathInfo, { kind: 'array' }>, op: Op, value: any): boolean => {
  const compute = info.multi?.compute;
  const raw = compute ? compute(doc) : getPath(doc, info.arrayPath);
  const elements = eachElement(raw).map((e) => normalize(info.elementPath.length ? getPath(e, info.elementPath) : e));
  const isNull = (v: any) => v === null || v === undefined;
  const anyNotNull = elements.some((e) => e !== null);
  switch (op) {
    case 'eq':
      return isNull(value) ? !anyNotNull : elements.some((e) => scalarMatch(e, 'eq', value));
    case 'ne':
      return isNull(value) ? anyNotNull : !elements.some((e) => scalarMatch(e, 'eq', value));
    case 'gt':
    case 'gte':
    case 'lt':
    case 'lte':
      return elements.some((e) => scalarMatch(e, op, value));
    case 'in': {
      const values = (value as any[]).filter((v) => !isNull(v));
      const hit = values.length > 0 && elements.some((e) => scalarMatch(e, 'in', values));
      const nullHit = values.length !== (value as any[]).length && !anyNotNull;
      return hit || nullHit;
    }
    case 'nin': {
      const values = (value as any[]).filter((v) => !isNull(v));
      const clear = !values.length || !elements.some((e) => scalarMatch(e, 'in', values));
      const nullClear = values.length === (value as any[]).length || anyNotNull;
      return clear && nullClear;
    }
    case 'exists':
      return value ? anyNotNull : !anyNotNull;
    case 'size':
      return (Array.isArray(raw) ? raw.length : 0) === value;
  }
};

/** Reads a scalar path from a document: a column (which may be computed) or a JSON path. */
const reader = (table: TableDef, info: Exclude<PathInfo, { kind: 'array' }>): ((doc: any) => unknown) => {
  if (info.kind === 'json') return (doc) => getPath(doc, info.path);
  const field = info.field;
  return (doc) => table.columnValue(doc, field);
};

const nodeMatcher = (table: TableDef, node: Node): ((doc: any) => boolean) => {
  switch (node.type) {
    case 'and': {
      const parts = node.items.map((item) => nodeMatcher(table, item));
      return (doc) => parts.every((p) => p(doc));
    }
    case 'or': {
      const parts = node.items.map((item) => nodeMatcher(table, item));
      return (doc) => parts.some((p) => p(doc));
    }
    case 'nor': {
      const parts = node.items.map((item) => nodeMatcher(table, item));
      return (doc) => !parts.some((p) => p(doc));
    }
    case 'not': {
      const inner = nodeMatcher(table, node.item);
      return (doc) => !inner(doc);
    }
    case 'field': {
      const { info, op, value } = node;
      if (info.kind === 'array') return (doc) => arrayMatch(doc, info, op, value);
      const read = reader(table, info);
      return (doc) => scalarMatch(normalize(read(doc)), op, value);
    }
  }
};

// ---------------------------------------------------------------------------------------------
// Compiled query
// ---------------------------------------------------------------------------------------------

export type CompiledQuery = {
  where: string;
  params: SqlValue[];
  orderBy: string;
  limit?: number;
  skip: number;
  /** A statement that answers the query faster than the plain `WHERE ... ORDER BY ... LIMIT`. */
  plan?: SqlStatement;
  /** The condition that drives `plan`, and every one that could have. */
  driver?: DriverCandidate;
  candidates?: DriverCandidate[];
  match: (doc: any) => boolean;
  /** Same order as the SQL ORDER BY, primary key last as the tie-break. */
  compare: (a: any, b: any) => number;
  /** The sort values of a document, primary key last: what `startAfter` takes to continue after it. */
  cursorOf: (doc: any) => unknown[];
  /** A row of the query's statement as reads return it: see `TableDef.parse`. */
  parse: (row: SqlRow) => any;
};

export const compileSelector = (table: TableDef, selector: any) => {
  const node = parseSelector(table, selector);
  const params: SqlValue[] = [];
  const where = nodeSql(node, params, table, conjunctsOf(node).find(multiOf));
  return { where, params, match: nodeMatcher(table, node) };
};

type SortPart = {
  isKey: boolean;
  /** Set when the term is a column. */
  field?: string;
  expr: string;
  desc: boolean;
  read: (doc: any) => unknown;
};

type Cursor = { parts: SortPart[]; expected: any[]; inclusive: boolean };

/**
 * A cursor: rows that sort after (or at) the given values. With one direction throughout it is a
 * row-value comparison, `(a, b, pk) > (?, ?, ?)`, which SQLite turns into a range on an index that
 * leads with those columns. Mixed directions fall back to the equivalent chain of ORs.
 */
const cursorSql = (cursor: Cursor, params: SqlValue[], exprOf: (part: SortPart) => string): string => {
  const { parts, expected, inclusive } = cursor;
  if (parts.every((part) => part.desc === parts[0].desc)) {
    const sign = `${parts[0].desc ? '<' : '>'}${inclusive ? '=' : ''}`;
    const exprs = parts.map(exprOf).join(', ');
    expected.forEach((value) => params.push(toSqlValue(value)));
    return parts.length === 1 ? `${exprs} ${sign} ?` : `(${exprs}) ${sign} (${parts.map(() => '?').join(', ')})`;
  }
  const branches = parts.map((part, i) => {
    const terms = parts.slice(0, i).map((prefix, j) => {
      params.push(toSqlValue(expected[j]));
      return `${exprOf(prefix)} = ?`;
    });
    params.push(toSqlValue(expected[i]));
    const last = i === parts.length - 1;
    terms.push(`${exprOf(part)} ${part.desc ? '<' : '>'}${last && inclusive ? '=' : ''} ?`);
    return `(${terms.join(' AND ')})`;
  });
  return `(${branches.join(' OR ')})`;
};

// A null on either side makes the comparison null in SQL, which is "no match".
const cursorMatch =
  ({ parts, expected, inclusive }: Cursor) =>
  (doc: any): boolean => {
    for (let i = 0; i < parts.length; i++) {
      const actual = normalize(parts[i].read(doc));
      if (actual === null || expected[i] === null) return false;
      const c = compareSqlValues(actual, expected[i]);
      if (c !== 0) return parts[i].desc ? c < 0 : c > 0;
    }
    return inclusive;
  };

/**
 * One way to read a sorted page: the condition at `path` drives, through the index or index table
 * `source`. `pinned` is how many leading columns of it the query fixes for each of the `values`
 * branches, which is what its statistics are keyed by.
 */
export type DriverCandidate = { path: string; source: string; pinned: number; values: number };

export type CompileOptions = {
  /** Picks among several candidates (their index); the first one is used when it returns nothing. */
  chooseDriver?: (candidates: DriverCandidate[]) => number | undefined;
};

/** Above this many values an `IN` is left to a single scan: the branches would cost more than they save. */
const MAX_BRANCHES = 16;

const sameList = (a: string[], b: string[]): boolean => a.length === b.length && a.every((v, i) => v === b[i]);

/**
 * A faster statement for a sorted, limited list, when the selector allows one.
 *
 * SQLite reads a page in index order and stops at LIMIT only when one index covers the equalities
 * and the sort together. Two common filters break that: "any of these values" (`IN`) in front of
 * the sort column, and a condition on an array. Both are answered here the same way: one ordered,
 * limited read per value, each stopping after a page, merged and cut to a page again. So the cost
 * follows the page size and the number of values, not the number of matching rows.
 *
 * - An `IN` on a column: one branch per value over the collection's own index, when an index
 *   exists of the form (equalities..., that column, equalities..., sort...).
 * - A condition on an indexed array: branches over the array index's table, when its `orderBy` is
 *   (equalities..., sort...). The remaining conditions are checked on each row it yields.
 *
 * When several conditions qualify, the first in the order the selector lists them drives the query,
 * unless `choose` (the optimizer plugin, with statistics) picks another.
 */
const planSelect = (
  table: TableDef,
  conjuncts: Node[],
  sortParts: SortPart[],
  cursor: Cursor | undefined,
  limit: number,
  skip: number,
  choose?: (candidates: DriverCandidate[]) => number | undefined
): { statement: SqlStatement; driver: DriverCandidate; candidates: DriverCandidate[] } | undefined => {
  const desc = sortParts[0].desc;
  if (!sortParts[sortParts.length - 1].isKey) return undefined;
  if (!sortParts.every((part) => part.field !== undefined && part.desc === desc)) return undefined;
  const sortFields = sortParts.slice(0, -1).map((part) => part.field!);
  const equal = new Map<string, FieldNode>();
  conjuncts.forEach((node) => {
    if (node.type !== 'field' || node.info.kind !== 'column' || node.op !== 'eq' || !notNull(node.value)) return;
    if (!equal.has(node.info.field)) equal.set(node.info.field, node);
  });
  /** How many leading fields equalities pin, such that the fields after them are exactly the sort. */
  const pinned = (fields: string[]): number | undefined => {
    for (let j = 0; j <= fields.length; j++) {
      if (sameList(fields.slice(j), sortFields)) return j;
      if (!equal.has(fields[j])) return undefined;
    }
    return undefined;
  };
  const main = quoteIdent(table.name);
  const key = quoteIdent(table.primaryPath);
  const dir = desc ? 'DESC' : 'ASC';
  const page = limit + skip;

  type Branch = { sql: string; params: SqlValue[] };
  /** Merges the pages of every branch and fetches the documents of the rows that make the cut. */
  const merge = (branches: Branch[], distinct: boolean): SqlStatement => {
    const union = branches.map((b) => `SELECT * FROM (${b.sql})`).join(distinct ? ' UNION ' : ' UNION ALL ');
    const order = sortParts.map((part, i) => `${part.isKey ? 'u.k' : `u.s${i}`} ${dir}`).join(', ');
    return {
      sql:
        `SELECT t.${key} AS k, t.${DATA} AS d${table.resultColumns('t')} FROM (${union}) AS u ` +
        `CROSS JOIN ${main} AS t ON t.${key} = u.k ` +
        `ORDER BY ${order} LIMIT ? OFFSET ?`,
      params: [...branches.flatMap((b) => b.params), limit, skip],
    };
  };

  const options: { candidate: DriverCandidate; build: () => SqlStatement }[] = [];
  for (const driver of conjuncts) {
    const values = listedValues(driver);
    if (driver.type !== 'field' || !values || values.length > MAX_BRANCHES) continue;
    const multi = multiOf(driver);
    if (multi) {
      const pins = pinned(multi.orderBy);
      if (pins === undefined) continue;
      const pinNodes = multi.orderBy.slice(0, pins).map((field) => equal.get(field)!);
      const rest = conjuncts.filter((node) => node !== driver && !pinNodes.includes(node as FieldNode));
      const side = quoteIdent(multi.table);
      const exprOf = (part: SortPart) =>
        `s.${part.isKey ? SIDE_KEY : sideOrderColumn(multi.orderBy.indexOf(part.field!))}`;
      const order = sortParts.map((part) => `${exprOf(part)} ${dir}`).join(', ');
      const single = values.length === 1;
      const joined = single || rest.length > 0;
      const candidate: DriverCandidate = {
        path: driver.path,
        source: multi.table,
        pinned: 1 + pins,
        values: values.length,
      };
      options.push({ candidate, build: () => (single ? branches()[0] : merge(branches(), true)) });
      const from = `${side} AS s${joined ? ` CROSS JOIN ${main} AS t ON t.${key} = s.${SIDE_KEY}` : ''}`;
      const branches = () =>
        values.map((value): Branch => {
          const params: SqlValue[] = [toSqlValue(value)];
          const terms = [`s.${SIDE_VALUE} = ?`];
          pinNodes.forEach((node, i) => {
            params.push(toSqlValue(node.value));
            terms.push(`s.${sideOrderColumn(i)} = ?`);
          });
          if (cursor) terms.push(cursorSql(cursor, params, exprOf));
          rest.forEach((node) => terms.push(nodeSql(node, params, table)));
          const columns = single
            ? `t.${key} AS k, t.${DATA} AS d${table.resultColumns('t')}`
            : sortParts.map((part, i) => `${exprOf(part)} AS ${part.isKey ? 'k' : `s${i}`}`).join(', ');
          const tail = single ? 'LIMIT ? OFFSET ?' : 'LIMIT ?';
          params.push(...(single ? [limit, skip] : [page]));
          return {
            sql: `SELECT ${columns} FROM ${from} WHERE ${terms.join(' AND ')} ORDER BY ${order} ${tail}`,
            params,
          };
        });
      // (merged with UNION: a document holding two of the values comes out of two branches)
      continue;
    }
    if (driver.info.kind !== 'column' || driver.op !== 'in' || values.length < 2) continue;
    const field = driver.info.field;
    // Equalities may stand on either side of the `IN` column: each branch fixes it like the others.
    let pinnedAfter = 0;
    const index = table.indexes.find((fields) => {
      const at = fields.indexOf(field);
      if (at < 0 || at >= fields.length - 1 || !fields.slice(0, at).every((f) => equal.has(f))) return false;
      const after = pinned(fields.slice(at + 1, -1));
      if (after === undefined) return false;
      pinnedAfter = after;
      return true;
    });
    if (!index) continue;
    const rest = conjuncts.filter((node) => node !== driver);
    const order = sortParts.map((part) => `${part.expr} ${dir}`).join(', ');
    const columns = sortParts.map((part, i) => `${part.expr} AS ${part.isKey ? 'k' : `s${i}`}`).join(', ');
    const branches = () =>
      values.map((value): Branch => {
        const params: SqlValue[] = [toSqlValue(value)];
        const terms = [`${quoteIdent(field)} = ?`];
        rest.forEach((node) => terms.push(nodeSql(node, params, table)));
        if (cursor) terms.push(cursorSql(cursor, params, (part) => part.expr));
        params.push(page);
        return { sql: `SELECT ${columns} FROM ${main} WHERE ${terms.join(' AND ')} ORDER BY ${order} LIMIT ?`, params };
      });
    options.push({
      candidate: {
        path: driver.path,
        source: table.indexName(index),
        pinned: index.indexOf(field) + 1 + pinnedAfter,
        values: values.length,
      },
      build: () => merge(branches(), false),
    });
  }
  if (!options.length) return undefined;
  const candidates = options.map((option) => option.candidate);
  const picked = options[(options.length > 1 && choose?.(candidates)) || 0] || options[0];
  return { statement: picked.build(), driver: picked.candidate, candidates };
};

export const compileQuery = (table: TableDef, query: Query, options: CompileOptions = {}): CompiledQuery => {
  const node = parseSelector(table, query.selector);
  const conjuncts = conjunctsOf(node);
  const limit = query.limit === undefined || query.limit === null ? undefined : query.limit;
  const skip = query.skip || 0;
  const params: SqlValue[] = [];
  // With no limit every match is read anyway, so an array condition can start from its index.
  let where = nodeSql(node, params, table, limit === undefined ? conjuncts.find(multiOf) : undefined);
  let match = nodeMatcher(table, node);
  const sortParts: SortPart[] = [];
  (query.sort || []).forEach((entry: any) => {
    Object.keys(entry).forEach((field) => {
      const info = table.resolvePath(field);
      if (info.kind === 'array') throw new SqliveQueryError(`cannot sort by a path through an array (${field})`);
      sortParts.push({
        isKey: info.kind === 'column' && info.field === table.primaryPath,
        field: info.kind === 'column' ? info.field : undefined,
        expr: scalarExpr(info),
        desc: String(entry[field]).toLowerCase() === 'desc',
        read: reader(table, info),
      });
    });
  });
  if (!sortParts.some((part) => part.isKey)) {
    // Same direction as the last term, so an index ending in the primary key (every index does,
    // see TableDef) satisfies the whole ORDER BY in either direction and LIMIT can stop early.
    // A mixed direction here would force SQLite to collect every match and sort it.
    const desc = sortParts.length ? sortParts[sortParts.length - 1].desc : false;
    const key = table.primaryPath;
    sortParts.push({ isKey: true, field: key, expr: quoteIdent(key), desc, read: (doc) => doc[key] });
  }
  if (query.startAfter && query.startAt) throw new SqliveQueryError('use startAfter or startAt, not both');
  const cursorValues = query.startAfter || query.startAt;
  let cursor: Cursor | undefined;
  if (cursorValues && cursorValues.length) {
    if (cursorValues.length > sortParts.length) {
      throw new SqliveQueryError(`cursor has ${cursorValues.length} values for ${sortParts.length} sort terms`);
    }
    cursor = {
      parts: sortParts.slice(0, cursorValues.length),
      expected: cursorValues.map(normalize),
      inclusive: !!query.startAt,
    };
    where = `${where} AND ${cursorSql(cursor, params, (part) => part.expr)}`;
    const matchSelector = match;
    const matchCursor = cursorMatch(cursor);
    match = (doc) => matchSelector(doc) && matchCursor(doc);
  }
  const orderBy = sortParts.map((p) => `${p.expr} ${p.desc ? 'DESC' : 'ASC'}`).join(', ');
  const compare = (a: any, b: any): number => {
    for (const part of sortParts) {
      const c = compareSqlValues(normalize(part.read(a)), normalize(part.read(b)));
      if (c !== 0) return part.desc ? -c : c;
    }
    return 0;
  };
  // A cursor on a prefix of the sort is rare and would need its own handling in every branch.
  const plannable = limit !== undefined && (!cursor || cursor.parts.length === sortParts.length);
  const plan = plannable
    ? planSelect(table, conjuncts, sortParts, cursor, limit, skip, options.chooseDriver)
    : undefined;
  return {
    where,
    params,
    orderBy,
    limit,
    skip,
    plan: plan?.statement,
    driver: plan?.driver,
    candidates: plan?.candidates,
    match,
    compare,
    cursorOf: (doc) => sortParts.map((part) => part.read(doc)),
    parse: (row) => table.parse(row),
  };
};

/**
 * Rows come back as `{k: primary key, d: document JSON}`, plus the columns of the `inResult`
 * fields: `compiled.parse` turns one into the document.
 */
export const selectStatement = (table: TableDef, compiled: CompiledQuery): SqlStatement => {
  if (compiled.plan) return compiled.plan;
  let sql =
    `SELECT ${quoteIdent(table.primaryPath)} AS k, ${DATA} AS d${table.resultColumns()} FROM ${quoteIdent(table.name)} ` +
    `WHERE ${compiled.where} ORDER BY ${compiled.orderBy}`;
  const params = compiled.params.slice();
  if (compiled.limit !== undefined || compiled.skip) {
    sql += ' LIMIT ? OFFSET ?';
    params.push(compiled.limit === undefined ? -1 : compiled.limit, compiled.skip);
  }
  return { sql, params };
};
