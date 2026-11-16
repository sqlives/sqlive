import { DATA_COLUMN, jsonPathLiteral, quoteIdent, toSqlValue } from './table';
import type { PathInfo, TableDef } from './table';
import { SqliveQueryError } from './types';
import type { Query, SqlStatement, SqlValue } from './types';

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
  const source = `json_each(${DATA}, ${jsonPathLiteral(info.arrayPath)})`;
  const element = info.elementPath.length ? `json_extract(value, ${jsonPathLiteral(info.elementPath)})` : 'value';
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
      params.push(toSqlValue(value));
      return `COALESCE(json_array_length(${DATA}, ${jsonPathLiteral(info.arrayPath)}), 0) = ?`;
  }
};

const nodeSql = (node: Node, params: SqlValue[]): string => {
  switch (node.type) {
    case 'and':
      return node.items.length ? `(${node.items.map((n) => nodeSql(n, params)).join(' AND ')})` : '1';
    case 'or':
      return node.items.length ? `(${node.items.map((n) => nodeSql(n, params)).join(' OR ')})` : '0';
    case 'nor':
      return node.items.length ? `NOT (${node.items.map((n) => nodeSql(n, params)).join(' OR ')})` : '1';
    case 'not':
      // NULL counts as "did not match", so a missing field satisfies $not as it does in Mongo.
      return `NOT COALESCE(${nodeSql(node.item, params)}, 0)`;
    case 'field':
      return node.info.kind === 'array'
        ? arraySql(node.info, node.op, node.value, params)
        : scalarSql(scalarExpr(node.info), node.op, node.value, params);
  }
};

// ---------------------------------------------------------------------------------------------
// JS — the same semantics, evaluated on the stored document
// ---------------------------------------------------------------------------------------------

const getPath = (value: any, path: string[]): any => {
  let current = value;
  for (const key of path) {
    if (current === null || current === undefined || typeof current !== 'object' || Array.isArray(current)) {
      return undefined;
    }
    current = current[key];
  }
  return current;
};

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

/** Elements the way json_each yields them: an array's items, an object's values, a scalar itself. */
const eachElement = (value: any): any[] => {
  if (value === undefined || value === null) return [];
  if (Array.isArray(value)) return value;
  if (typeof value === 'object') return Object.keys(value).map((k) => value[k]);
  return [value];
};

const arrayMatch = (doc: any, info: Extract<PathInfo, { kind: 'array' }>, op: Op, value: any): boolean => {
  const raw = getPath(doc, info.arrayPath);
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
  match: (doc: any) => boolean;
  /** Same order as the SQL ORDER BY, primary key last as the tie-break. */
  compare: (a: any, b: any) => number;
  /** The sort values of a document, primary key last: what `startAfter` takes to continue after it. */
  cursorOf: (doc: any) => unknown[];
};

export const compileSelector = (table: TableDef, selector: any) => {
  const node = parseSelector(table, selector);
  const params: SqlValue[] = [];
  const where = nodeSql(node, params);
  return { where, params, match: nodeMatcher(table, node) };
};

type SortPart = { isKey: boolean; expr: string; desc: boolean; read: (doc: any) => unknown };

/**
 * A cursor: rows that sort after (or at) the given values. With one direction throughout it is a
 * row-value comparison, `(a, b, pk) > (?, ?, ?)`, which SQLite turns into a range on an index that
 * leads with those columns. Mixed directions fall back to the equivalent chain of ORs.
 */
const compileCursor = (parts: SortPart[], values: unknown[], inclusive: boolean) => {
  if (values.length > parts.length) {
    throw new SqliveQueryError(`cursor has ${values.length} values for ${parts.length} sort terms`);
  }
  if (!values.length) return undefined;
  const used = parts.slice(0, values.length);
  const expected = values.map(normalize);
  const params: SqlValue[] = [];
  let sql: string;
  if (used.every((part) => part.desc === used[0].desc)) {
    const sign = `${used[0].desc ? '<' : '>'}${inclusive ? '=' : ''}`;
    const exprs = used.map((part) => part.expr).join(', ');
    sql = used.length === 1 ? `${exprs} ${sign} ?` : `(${exprs}) ${sign} (${used.map(() => '?').join(', ')})`;
    expected.forEach((value) => params.push(toSqlValue(value)));
  } else {
    const branches = used.map((part, i) => {
      const terms = used.slice(0, i).map((prefix, j) => {
        params.push(toSqlValue(expected[j]));
        return `${prefix.expr} = ?`;
      });
      params.push(toSqlValue(expected[i]));
      const last = i === used.length - 1;
      terms.push(`${part.expr} ${part.desc ? '<' : '>'}${last && inclusive ? '=' : ''} ?`);
      return `(${terms.join(' AND ')})`;
    });
    sql = `(${branches.join(' OR ')})`;
  }
  // A null on either side makes the comparison null in SQL, which is "no match".
  const match = (doc: any): boolean => {
    for (let i = 0; i < used.length; i++) {
      const actual = normalize(used[i].read(doc));
      if (actual === null || expected[i] === null) return false;
      const c = compareSqlValues(actual, expected[i]);
      if (c !== 0) return used[i].desc ? c < 0 : c > 0;
    }
    return inclusive;
  };
  return { sql, params, match };
};

export const compileQuery = (table: TableDef, query: Query): CompiledQuery => {
  const selector = compileSelector(table, query.selector);
  let { where, match } = selector;
  const params = selector.params;
  const sortParts: SortPart[] = [];
  (query.sort || []).forEach((entry: any) => {
    Object.keys(entry).forEach((field) => {
      const info = table.resolvePath(field);
      if (info.kind === 'array') throw new SqliveQueryError(`cannot sort by a path through an array (${field})`);
      sortParts.push({
        isKey: info.kind === 'column' && info.field === table.primaryPath,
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
    sortParts.push({ isKey: true, expr: quoteIdent(key), desc, read: (doc) => doc[key] });
  }
  if (query.startAfter && query.startAt) throw new SqliveQueryError('use startAfter or startAt, not both');
  const cursorValues = query.startAfter || query.startAt;
  const cursor = cursorValues && compileCursor(sortParts, cursorValues, !!query.startAt);
  if (cursor) {
    where = `${where} AND ${cursor.sql}`;
    cursor.params.forEach((param) => params.push(param));
    const matchSelector = match;
    match = (doc) => matchSelector(doc) && cursor.match(doc);
  }
  const orderBy = sortParts.map((p) => `${p.expr} ${p.desc ? 'DESC' : 'ASC'}`).join(', ');
  const compare = (a: any, b: any): number => {
    for (const part of sortParts) {
      const c = compareSqlValues(normalize(part.read(a)), normalize(part.read(b)));
      if (c !== 0) return part.desc ? -c : c;
    }
    return 0;
  };
  return {
    where,
    params,
    orderBy,
    limit: query.limit === undefined || query.limit === null ? undefined : query.limit,
    skip: query.skip || 0,
    match,
    compare,
    cursorOf: (doc) => sortParts.map((part) => part.read(doc)),
  };
};

/** Rows come back as `{k: primary key, d: document JSON}`. */
export const selectStatement = (table: TableDef, compiled: CompiledQuery): SqlStatement => {
  let sql =
    `SELECT ${quoteIdent(table.primaryPath)} AS k, ${DATA} AS d FROM ${quoteIdent(table.name)} ` +
    `WHERE ${compiled.where} ORDER BY ${compiled.orderBy}`;
  const params = compiled.params.slice();
  if (compiled.limit !== undefined || compiled.skip) {
    sql += ' LIMIT ? OFFSET ?';
    params.push(compiled.limit === undefined ? -1 : compiled.limit, compiled.skip);
  }
  return { sql, params };
};
