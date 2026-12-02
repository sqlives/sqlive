/**
 * Full-text search: how text is normalised before SQLite's FTS5 indexes it, how a typed query
 * becomes an FTS5 query, and where a query matched in the original text.
 *
 * Normalising happens in JavaScript, on write, and the FTS tables index the result. SQLite's own
 * `remove_diacritics` does not fold `đ` into `d` (it is a letter, not a letter with a mark), and a
 * driver cannot be asked to register a function, so the folding cannot be left to SQL.
 */

/** How a field is matched. */
export type SearchMatch = 'words' | 'substring' | 'both';

export type SearchFieldOptions = {
  /** Relative importance in the ranking (bm25 weight). Default 1. */
  weight?: number;
  /**
   * - `words` (the default): whole words, each typed word matching the start of one, in any order.
   *   `muller zoe` finds "Zoë Müller", `dang nhap` finds "đăng nhập".
   * - `substring`: any run of 3 or more characters, separators ignored. `guyen`, `myname448`.
   * - `both`: either. Ranked as a word match when it is one.
   *
   * Default `words`, or `substring` with `digits`.
   */
  match?: SearchMatch;
  /** Keep the digits only, for phone numbers: `0377 443 58` is stored and searched as `037744358`. */
  digits?: boolean;
};

/** A searchable field: its weight, or its options. */
export type SearchField = number | SearchFieldOptions;

/** `[start, end)` offsets into a field's original text. */
export type TextRange = [number, number];

/**
 * How stored search text is made. Part of a search field's layout: when it changes, the text
 * stored by an older version no longer matches what a query looks for, and the collection is
 * rewritten (or rebuilt).
 */
export const SEARCH_TEXT_VERSION = 2;

/**
 * The combining accents of Latin, Greek and Cyrillic, which folding removes. The marks of other
 * scripts are kept: in Thai, Lao or Khmer they are vowels and tones, and in Japanese they turn
 * `か` into `が`; removing them would make different words the same.
 */
const ACCENTS = /[\u0300-\u036f\u1ab0-\u1aff\u1dc0-\u1dff\u20d0-\u20ff\ufe20-\ufe2f]/gu;
/** A word: letters, digits, and the marks that belong to them. */
const WORD = /[\p{L}\p{N}\p{M}]+/gu;
const NOT_WORD = /[^\p{L}\p{N}\p{M}]/u;
const NOT_WORD_ALL = /[^\p{L}\p{N}\p{M}]/gu;
const ASCII = /^[\x00-\x7f]*$/;
const RECOMPOSE = /[\p{M}\u1100-\u11ff]/u;

/**
 * Scripts written without spaces between words: Chinese, Japanese kana, Thai, Lao, Khmer, Myanmar.
 * A word tokenizer sees a whole sentence of them as one word, so their text is also indexed as
 * pairs of characters (see {@link spacedOut}). Korean puts spaces between words and is not here.
 *
 * As code point ranges, not `\p{Script=…}`: Hermes, React Native's engine, rejects script
 * properties in a regular expression. Only the letters and marks of these ranges count.
 */
const SPACELESS_RANGES =
  '\\u0e00-\\u0eff' + // Thai, Lao
  '\\u1000-\\u109f\\ua9e0-\\ua9ff\\uaa60-\\uaa7f' + // Myanmar
  '\\u1780-\\u17ff\\u19e0-\\u19ff' + // Khmer
  '\\u3005-\\u3007\\u3040-\\u30ff\\u31f0-\\u31ff\\uff66-\\uff9f' + // 々〆〇, kana
  '\\u3400-\\u4dbf\\u4e00-\\u9fff\\uf900-\\ufaff\\u{20000}-\\u{3134f}'; // ideographs
const SPACELESS_ONE = `(?=[\\p{L}\\p{M}])[${SPACELESS_RANGES}]`;
const SPACELESS_CHAR = new RegExp(SPACELESS_ONE, 'u');
const SPACELESS_RUN = new RegExp(`(?:${SPACELESS_ONE})+`, 'gu');
/** A cheap first look, on UTF-16 code units: Latin, Greek and Cyrillic text never gets past it. */
const MAYBE_SPACELESS =
  /[\u0e00-\u0eff\u1000-\u109f\u1780-\u17ff\u19e0-\u19ff\u3005-\u9fff\ua9e0-\uaa7f\uf900-\ufaff\uff66-\uff9f\ud840-\ud88f]/;
const hasSpaceless = (text: string) => MAYBE_SPACELESS.test(text) && SPACELESS_CHAR.test(text);
/** A letter and the marks after it: one character as a reader counts them. */
const CLUSTER = /\P{M}\p{M}*|\p{M}+/gu;

/**
 * Lowercase, without Latin, Greek or Cyrillic accents, `đ` as `d`. Length can change: use
 * {@link foldMapped} for offsets.
 */
export const fold = (text: string): string => {
  const lower = text.toLowerCase();
  if (ASCII.test(lower)) return lower;
  const bare = lower.normalize('NFD').replace(ACCENTS, '');
  // Composed again only when something is left to compose: the marks of other scripts, or the
  // jamo NFD splits a Korean syllable into. Latin text never needs it.
  return (RECOMPOSE.test(bare) ? bare.normalize('NFC') : bare).replace(/đ/g, 'd');
};

const clustersOf = (run: string): string[] => run.match(CLUSTER) || [];

/** The pairs of characters a run of spaceless text is indexed and searched by. */
const pairsOf = (clusters: string[]): string[] => {
  const pairs: string[] = [];
  for (let i = 0; i + 1 < clusters.length; i++) pairs.push(clusters[i] + clusters[i + 1]);
  return pairs;
};

/**
 * Folded text as a word column stores it. Each run of spaceless text of two characters or more is
 * replaced by its overlapping pairs (`登录错误` → `登录 录错 错误`), so a word inside a sentence is
 * found like a word between spaces, and the pairs of a query in a row make a phrase. The last
 * character of each run goes at the end, so that a single typed character is the start of some
 * word. Text without such runs is returned as it is.
 */
export const spacedOut = (folded: string): string => {
  if (!hasSpaceless(folded)) return folded;
  const lasts: string[] = [];
  const out = folded.replace(SPACELESS_RUN, (run) => {
    const clusters = clustersOf(run);
    if (clusters.length < 2) return ` ${run} `;
    lasts.push(clusters[clusters.length - 1]);
    return ` ${pairsOf(clusters).join(' ')} `;
  });
  return lasts.length ? `${out} ${lasts.join(' ')}` : out;
};

/** A typed word as the words a word column is searched by: spaceless runs become their pairs. */
const queryWords = (word: string): string[] => {
  if (!hasSpaceless(word)) return [word];
  const words: string[] = [];
  let at = 0;
  for (const found of word.matchAll(SPACELESS_RUN)) {
    const index = found.index as number;
    if (index > at) words.push(word.slice(at, index));
    const clusters = clustersOf(found[0]);
    words.push(...(clusters.length < 2 ? clusters : pairsOf(clusters)));
    at = index + found[0].length;
  }
  if (at < word.length) words.push(word.slice(at));
  return words;
};

const foldCache = new Map<string, string>();
const foldChar = (ch: string): string => {
  let folded = foldCache.get(ch);
  if (folded === undefined) {
    folded = fold(ch);
    if (foldCache.size < 4096) foldCache.set(ch, folded);
  }
  return folded;
};

/**
 * A normalised text and, for each of its characters, where it came from in the original:
 * `start[i]` to `end[i]`. What makes a match found in normalised text a range of the original.
 */
type Mapped = { text: string; start: number[]; end: number[] };

const mapped = (text: string, keep: (ch: string) => string): Mapped => {
  let out = '';
  const start: number[] = [];
  const end: number[] = [];
  for (let i = 0; i < text.length;) {
    const size = (text.codePointAt(i) as number) > 0xffff ? 2 : 1;
    const piece = keep(text.slice(i, i + size));
    for (let j = 0; j < piece.length; j++) {
      start.push(i);
      end.push(i + size);
    }
    out += piece;
    i += size;
  }
  return { text: out, start, end };
};

export const foldMapped = (text: string): Mapped => mapped(text, foldChar);

/** Folded, letters and digits only: what a substring field stores and is searched by. */
const compactMapped = (text: string): Mapped =>
  mapped(text, (ch) => {
    const folded = foldChar(ch);
    return NOT_WORD.test(folded) ? folded.replace(NOT_WORD_ALL, '') : folded;
  });

const digitsMapped = (text: string): Mapped => mapped(text, (ch) => (ch >= '0' && ch <= '9' ? ch : ''));

const compact = (text: string): string => fold(text).replace(NOT_WORD_ALL, '');
const digitsOf = (text: string): string => text.replace(/[^0-9]/g, '');

/** A field's value as text, or undefined when it holds none. */
export const textOf = (value: unknown): string | undefined => {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return undefined;
};

/** What a field's word column stores. */
export const wordsValue = (value: unknown, digits: boolean): string | null => {
  const text = textOf(value);
  if (text === undefined) return null;
  const stored = digits ? digitsOf(text) : spacedOut(fold(text));
  return stored || null;
};

/** What a field's substring column stores. */
export const substringValue = (value: unknown, digits: boolean): string | null => {
  const text = textOf(value);
  if (text === undefined) return null;
  const stored = digits ? digitsOf(text) : compact(text);
  return stored || null;
};

/** Shortest substring FTS5's trigram tokenizer can look up. */
export const MIN_SUBSTRING = 3;

/** A typed query, split the ways the two kinds of field compare it. */
export type ParsedQuery = {
  /** Folded words, each matched as the start of a word; spaceless text as its pairs. */
  words: string[];
  /** The words made of digits only: the ones a `digits` field can match. */
  digitWords: string[];
  /** The whole query folded and without separators, for substring fields. */
  substring: string;
  /** The digits of the query, for `digits` substring fields. */
  digits: string;
};

export const parseQuery = (text: string): ParsedQuery => {
  const folded = fold(text);
  const typed = folded.match(WORD) || [];
  return {
    words: typed.flatMap(queryWords),
    digitWords: typed.filter((word) => /^[0-9]+$/.test(word)),
    substring: folded.replace(NOT_WORD_ALL, ''),
    digits: digitsOf(text),
  };
};

/**
 * An FTS5 query: every word must start a word of some column. Words hold only letters, digits and
 * marks, so quoting them is all the escaping FTS5 syntax needs.
 */
export const wordsQuery = (columns: string[], words: string[]): string | undefined => {
  if (!columns.length || !words.length) return undefined;
  return `{${columns.map(ftsColumn).join(' ')}} : (${words.map((w) => `"${w}"*`).join(' AND ')})`;
};

/**
 * An FTS5 query for the words in a row, in order, inside one column, the last one half typed. Only
 * for two words or more: for one, it is the words query.
 */
export const phraseQuery = (columns: string[], words: string[]): string | undefined => {
  if (!columns.length || words.length < 2) return undefined;
  return `{${columns.map(ftsColumn).join(' ')}} : "${words.join(' ')}" *`;
};

/** An FTS5 query on a trigram table: the text appears in one of the columns. */
export const substringQuery = (columns: string[], text: string): string | undefined => {
  if (!columns.length || text.length < MIN_SUBSTRING) return undefined;
  return `{${columns.map(ftsColumn).join(' ')}} : "${text}"`;
};

/** A column name inside an FTS5 query. Ours hold no double quote. */
const ftsColumn = (name: string): string => `"${name}"`;

const mergeRanges = (ranges: TextRange[]): TextRange[] => {
  if (ranges.length < 2) return ranges;
  const sorted = ranges.slice().sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const merged: TextRange[] = [sorted[0].slice() as TextRange];
  for (const range of sorted.slice(1)) {
    const last = merged[merged.length - 1];
    if (range[0] <= last[1]) last[1] = Math.max(last[1], range[1]);
    else merged.push(range.slice() as TextRange);
  }
  return merged;
};

const toOriginal = (map: Mapped, from: number, to: number): TextRange => [map.start[from], map.end[to - 1]];

/** Words of `text` that a query word starts. */
const wordRanges = (text: string, words: string[], digits: boolean): TextRange[] => {
  if (!words.length) return [];
  const map = digits ? digitsMapped(text) : foldMapped(text);
  const ranges: TextRange[] = [];
  if (digits) {
    // A digits field is one word: its digits.
    if (words.some((word) => map.text.startsWith(word))) {
      const longest = Math.max(...words.filter((w) => map.text.startsWith(w)).map((w) => w.length));
      ranges.push(toOriginal(map, 0, longest));
    }
    return ranges;
  }
  // A pair or a character of spaceless text is found anywhere in it: the column holds every pair.
  const spaceless = words.filter(hasSpaceless);
  const others = spaceless.length ? words.filter((word) => !hasSpaceless(word)) : words;
  for (const word of spaceless) {
    for (let at = map.text.indexOf(word); at !== -1; at = map.text.indexOf(word, at + 1)) {
      ranges.push(toOriginal(map, at, at + word.length));
    }
  }
  if (!others.length) return ranges;
  for (const found of map.text.matchAll(WORD)) {
    const token = found[0];
    const at = found.index as number;
    let longest = 0;
    for (const word of others) if (word.length > longest && token.startsWith(word)) longest = word.length;
    if (longest) ranges.push(toOriginal(map, at, at + longest));
  }
  return ranges;
};

/** Every place `needle` appears in `text`, once normalised. */
const substringRanges = (text: string, needle: string, digits: boolean): TextRange[] => {
  if (needle.length < MIN_SUBSTRING) return [];
  const map = digits ? digitsMapped(text) : compactMapped(text);
  const ranges: TextRange[] = [];
  for (let at = map.text.indexOf(needle); at !== -1; at = map.text.indexOf(needle, at + 1)) {
    ranges.push(toOriginal(map, at, at + needle.length));
  }
  return ranges;
};

/** Where a query matched one field's text, in offsets of the original. */
export const matchRanges = (
  text: string,
  query: ParsedQuery,
  field: { words: boolean; substring: boolean; digits: boolean }
): TextRange[] => {
  const ranges: TextRange[] = [];
  if (field.words) ranges.push(...wordRanges(text, field.digits ? query.digitWords : query.words, field.digits));
  if (field.substring) {
    ranges.push(...substringRanges(text, field.digits ? query.digits : query.substring, field.digits));
  }
  return mergeRanges(ranges);
};

export type HighlightOptions = {
  /** Put before a match. Default `<mark>`. */
  open?: string;
  /** Put after a match. Default `</mark>`. */
  close?: string;
  /**
   * Applied to the text between and inside the marks, never to the marks. Pass an HTML escaper
   * when the result goes into `innerHTML`.
   */
  escape?: (text: string) => string;
};

/** `text` with every range wrapped in `open` / `close`. */
export const highlight = (text: string, ranges: TextRange[], options: HighlightOptions = {}): string => {
  const { open = '<mark>', close = '</mark>', escape = (s: string) => s } = options;
  let out = '';
  let at = 0;
  for (const [from, to] of mergeRanges(ranges)) {
    if (from < at) continue;
    out += escape(text.slice(at, from)) + open + escape(text.slice(from, to)) + close;
    at = to;
  }
  return out + escape(text.slice(at));
};

export type SnippetOptions = HighlightOptions & {
  /** Characters of text to keep around the first match, about. Default 60. */
  length?: number;
  /** Marks text left out. Default `…`. */
  ellipsis?: string;
};

/**
 * A short piece of `text` around its first match, highlighted: what a result row shows under the
 * title. Cut at word boundaries where there is one nearby.
 */
export const snippet = (text: string, ranges: TextRange[], options: SnippetOptions = {}): string => {
  const { length = 60, ellipsis = '…' } = options;
  if (text.length <= length) return highlight(text, ranges, options);
  const first = mergeRanges(ranges)[0] || [0, 0];
  let from = Math.max(0, Math.min(first[0] - Math.floor(length / 3), text.length - length));
  let to = Math.min(text.length, from + length);
  // Move each cut to the nearest space within a few characters, so words stay whole. Reaching the
  // start or the end of the text first means there is nothing to cut on that side.
  const space = (index: number, step: number) => {
    for (let i = index, n = 0; n < 12; i += step, n++) {
      if (i <= 0) return -1;
      if (i >= text.length) return text.length;
      if (text[i] === ' ') return i;
    }
    return index;
  };
  if (from > 0) from = Math.min(space(from, -1) + 1, first[0]);
  if (to < text.length) to = Math.max(space(to, 1), first[1]);
  const inside = ranges
    .filter(([a, b]) => b > from && a < to)
    .map(([a, b]): TextRange => [Math.max(a, from) - from, Math.min(b, to) - from]);
  return (
    (from > 0 ? ellipsis : '') + highlight(text.slice(from, to), inside, options) + (to < text.length ? ellipsis : '')
  );
};
