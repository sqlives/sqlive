/** Formatting the panel needs, kept free of the DOM so it can be tested in Node. */

export const formatBytes = (bytes: number): string =>
  bytes >= 1024 * 1024
    ? `${(bytes / 1024 / 1024).toFixed(1)} MB`
    : bytes >= 1024
      ? `${Math.round(bytes / 1024)} KB`
      : `${bytes} B`;

export const formatMs = (ms: number): string => (ms < 10 ? `${ms.toFixed(1)} ms` : `${Math.round(ms)} ms`);

/** A value as one line of a table cell: objects as compact JSON, long text cut. */
export const cellText = (value: unknown, max = 80): string => {
  let text: string;
  if (value === undefined) text = '';
  else if (value === null) text = 'null';
  else if (typeof value === 'string') text = value;
  else if (value instanceof Uint8Array) text = `<${value.length} bytes>`;
  else if (typeof value === 'object') text = JSON.stringify(value);
  else text = String(value);
  text = text.replace(/\s+/g, ' ');
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
};

/** What kind of value a cell holds, for its colour. */
export const cellKind = (value: unknown): 'null' | 'number' | 'boolean' | 'string' | 'object' | 'empty' =>
  value === undefined
    ? 'empty'
    : value === null
      ? 'null'
      : typeof value === 'number' || typeof value === 'bigint'
        ? 'number'
        : typeof value === 'boolean'
          ? 'boolean'
          : typeof value === 'string'
            ? 'string'
            : 'object';

/**
 * The columns of a page of documents: the primary key first, then each top-level field in the
 * order it first appears.
 */
export const columnsOf = (docs: readonly Record<string, unknown>[], primaryKey: string): string[] => {
  const seen = new Set<string>([primaryKey]);
  for (const doc of docs) for (const key of Object.keys(doc)) seen.add(key);
  return [...seen];
};

/**
 * JSON typed into a box. Empty text is `fallback`. Keys may be left unquoted, as one writes a
 * selector in code: `{ project_id: 1, 'labels.id': { $in: [1, 2] } }`.
 */
export const parseLoose = <T>(text: string, fallback: T): T => {
  const trimmed = text.trim();
  if (!trimmed) return fallback;
  try {
    return JSON.parse(trimmed);
  } catch {
    // Quote bare keys and turn single-quoted strings into JSON strings, outside double quotes.
    const json = trimmed
      .replace(/'((?:[^'\\]|\\.)*)'/g, (_, body: string) => JSON.stringify(body.replace(/\\'/g, "'")))
      .replace(/([{,]\s*)([A-Za-z_$][\w$.]*)\s*:/g, '$1"$2":')
      .replace(/,\s*([}\]])/g, '$1');
    return JSON.parse(json);
  }
};

/**
 * The JSON a cell holds, to show as a tree: an object or array, or text that is one (`_data`,
 * a `json_object(...)` column). Anything else is `undefined`.
 */
export const jsonOf = (value: unknown): object | undefined => {
  if (value !== null && typeof value === 'object' && !(value instanceof Uint8Array)) return value;
  if (typeof value !== 'string') return undefined;
  const text = value.trim();
  if (!(text.startsWith('{') && text.endsWith('}')) && !(text.startsWith('[') && text.endsWith(']'))) return undefined;
  try {
    const parsed = JSON.parse(text);
    return parsed !== null && typeof parsed === 'object' ? parsed : undefined;
  } catch {
    return undefined;
  }
};

/** The table a statement reads or writes first, for a column of the log. */
export const tableOf = (sql: string): string => {
  const match = /\b(?:FROM|INTO|UPDATE|JOIN|TABLE(?: IF NOT EXISTS| IF EXISTS)?)\s+"?([\w$]+)"?/i.exec(sql);
  return match ? match[1] : '';
};

/** A time of day to the millisecond: `14:03:07.042`. */
export const timeOf = (at: number): string => {
  const date = new Date(at);
  const two = (n: number) => String(n).padStart(2, '0');
  return `${two(date.getHours())}:${two(date.getMinutes())}:${two(date.getSeconds())}.${String(date.getMilliseconds()).padStart(3, '0')}`;
};

const literal = (value: unknown): string =>
  value === null || value === undefined
    ? 'NULL'
    : typeof value === 'number' || typeof value === 'bigint'
      ? String(value)
      : `'${String(value).replace(/'/g, "''")}'`;

/**
 * The statement with its `?` replaced by the values, to run again in the Query tab. Quoted text
 * and comments are left alone. A value the log cut short stays cut.
 */
export const inlineParams = (sql: string, params: readonly unknown[] = []): string => {
  let out = '';
  let next = 0;
  for (let i = 0; i < sql.length; i++) {
    const char = sql[i];
    if (char === "'" || char === '"' || char === '`') {
      const end = sql.indexOf(char, i + 1);
      const stop = end < 0 ? sql.length : end + 1;
      out += sql.slice(i, stop);
      i = stop - 1;
    } else if (char === '-' && sql[i + 1] === '-') {
      const end = sql.indexOf('\n', i);
      const stop = end < 0 ? sql.length : end;
      out += sql.slice(i, stop);
      i = stop - 1;
    } else if (char === '?' && !/\d/.test(sql[i + 1] || '')) {
      out += next < params.length ? literal(params[next++]) : '?';
    } else {
      out += char;
    }
  }
  return out;
};
