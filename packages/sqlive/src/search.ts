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

/**
 * What a field's text goes through before it is indexed, and a query before it is looked up.
 *
 * - `fold` (the default): in JavaScript. Lowercase, accents off, `đ` as `d`; text written without
 *   spaces (Chinese, Japanese, Thai…) indexed as pairs of characters, so a word inside a sentence is
 *   found; separators dropped for `substring`, so `myname448` finds "my name 448"; `digits`.
 * - `accents`: SQLite's tokenizer takes the accents off (`đ` is replaced on the way in). Same as
 *   `fold` for Latin text, Vietnamese included; but a sentence without spaces is one word, and
 *   `substring` keeps separators. Needs nothing from JavaScript, so it works with `sql`.
 * - `none`: the text as it is, only lowercased by the tokenizer. `nguyễn` finds "Nguyễn",
 *   `nguyen` does not.
 *
 * `none` and `accents` set the tokenizer of the collection's word (or substring) table, so the
 * fields that share one cannot mix them. `fold` goes with either.
 */
export type SearchNormalize = 'fold' | 'accents' | 'none';

/**
 * How a collection keeps its search tables in step with its documents. The tables are the same
 * FTS5 indexes in every case; what differs is where the text is read from on a write.
 *
 * - `hash` (the default): no copy of the text. JavaScript writes a document's text to the index,
 *   and a small column holds a hash of it, so a write that leaves the text as it was does not
 *   index it again.
 * - `js`: no copy and no hash: every upsert indexes the document's text again. The quickest when
 *   documents are written once and their text never changes (messages); an upsert of the same
 *   text costs about four times `hash`'s.
 * - `sql`: no copy, no JavaScript: triggers read the text from the document and index it when it
 *   changes. Catches every write, raw SQL ones too. `normalize: 'none' | 'accents'` only.
 * - `column`: a column of the main table holds each field's normalised text, and the index reads
 *   it from there. The text is stored twice; writes cost about what they cost with `hash`.
 *
 * With `js` and `hash`, a write that does not go through SQLive (raw SQL) leaves the index as it
 * was. The tables have no copy of the text to rebuild from: an index the document changed under
 * is put right by writing the document again.
 */
export type SearchSync = 'hash' | 'js' | 'sql' | 'column';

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
  /**
   * Keep the digits only, for phone numbers: `0377 443 58` is stored and searched as `037744358`.
   * A kind of `fold`: not with another `normalize`.
   */
  digits?: boolean;
  /** Default `fold`. See {@link SearchNormalize}. */
  normalize?: SearchNormalize;
  /**
   * Leaves out of the index what nobody searches for but makes it grow: the path of a link, words
   * longer than anyone types, a letter held down. Off by default. `true` for the defaults of
   * {@link SearchCleanup}. Not with `digits`, nor with `searchSync: 'sql'` (JavaScript cleans).
   */
  cleanup?: boolean | SearchCleanup;
};

/**
 * What `cleanup` leaves out of a field's index. Every distinct word is an entry of the index, and
 * in chat text most of them come from links, ids and codes that appear once: words of a language
 * are few and come back again and again. The document keeps its text; only the index skips it.
 */
export type SearchCleanup = {
  /** A link is indexed as its host: `https://shop.example.com/p/8f3a?ref=x` as `shop.example.com`. Default true. */
  links?: boolean;
  /** Words longer than this are left out: hashes, tokens, base64. 0 keeps them all. Default 32. */
  maxWordLength?: number;
  /**
   * A letter repeated three times or more counts as two: `soooo` as `soo`. A query is folded the
   * same way, so `soooooo` still finds it. Default true.
   */
  repeats?: boolean;
  /** Only the first this many characters of the text are indexed. 0 for all of it (the default). */
  maxLength?: number;
};

/** A field's cleanup with its defaults, or undefined when it has none. */
export type ResolvedCleanup = Required<SearchCleanup>;

export const resolveCleanup = (given: boolean | SearchCleanup | undefined): ResolvedCleanup | undefined => {
  if (!given) return undefined;
  const options = given === true ? {} : given;
  return {
    links: options.links ?? true,
    maxWordLength: options.maxWordLength ?? 32,
    repeats: options.repeats ?? true,
    maxLength: options.maxLength ?? 0,
  };
};

/**
 * A link: `http://` or `https://`, its host (the group), then the rest up to a space. Only with a
 * scheme: a link without one is typed by hand, and has seldom more than a host, which stays words.
 * Anywhere, even right after a word (`đâyhttps://…`).
 */
const LINK = /https?:\/\/([^\s/?#<>"']+)[^\s<>"']*/gi;
const LINK_PREFIX = /^https?:\/\//i;
const REPEATED_LETTER = /(\p{L}\p{M}*)\1{2,}/gu;
const LONG_WORD = /[\p{L}\p{N}\p{M}]+/gu;
/** The host a link is indexed as, without `www.`. */
const hostOf = (host: string): string => host.replace(/^www\./i, '');
/** Too long to be typed: a word of spaceless text is a whole sentence, and is never too long. */
const tooLong = (word: string, cleanup: ResolvedCleanup): boolean =>
  cleanup.maxWordLength > 0 && word.length > cleanup.maxWordLength && !hasSpaceless(word);

/** `soooo` as `soo`: what `repeats` indexes, and how every typed word is looked up. */
export const collapseRepeats = (text: string): string => text.replace(REPEATED_LETTER, '$1$1');

/** A text as a field with `cleanup` indexes it, before it is normalised. */
/** A run of text without a space longer than `max`: no word can be longer than that. */
const hasLongRun = (text: string, max: number): boolean => {
  let run = 0;
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) <= 0x20) run = 0;
    else if (++run > max) return true;
  }
  return false;
};
/** Has a letter three times in a row, without the backreference: most text has none. */
const hasRepeats = (text: string): boolean => {
  for (let i = 2; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c === text.charCodeAt(i - 1) && c === text.charCodeAt(i - 2) && c > 0x40)
      return REPEATED_LETTER_TEST.test(text);
  }
  // A letter with marks repeated (NFD text) is not caught above
  return /\p{M}/u.test(text) && REPEATED_LETTER_TEST.test(text);
};
const REPEATED_LETTER_TEST = /(\p{L}\p{M}*)\1{2,}/u;

/**
 * Texts cleaned lately, per cleanup: a batch indexes each text in its word and its substring table,
 * and may do all of one table before the other.
 */
const cleaned = new WeakMap<ResolvedCleanup, Map<string, string>>();
const CLEANED_KEPT = 1024;

export const cleanText = (text: string, cleanup: ResolvedCleanup): string => {
  let cache = cleaned.get(cleanup);
  const known = cache?.get(text);
  if (known !== undefined) return known;
  let out = text;
  if (cleanup.maxLength > 0 && out.length > cleanup.maxLength) {
    out = out.slice(0, cleanup.maxLength);
    // Not half a surrogate pair
    if (/[\ud800-\udbff]$/.test(out)) out = out.slice(0, -1);
  }
  // Every link has a dot or a scheme's slashes
  if (cleanup.links && out.includes('://')) {
    out = out.replace(LINK, (_, host: string) => ` ${hostOf(host)} `);
  }
  if (cleanup.repeats && hasRepeats(out)) out = collapseRepeats(out);
  if (cleanup.maxWordLength > 0 && hasLongRun(out, cleanup.maxWordLength)) {
    out = out.replace(LONG_WORD, (word) => (tooLong(word, cleanup) ? ' ' : word));
  }
  if (!cache) cleaned.set(cleanup, (cache = new Map()));
  else if (cache.size >= CLEANED_KEPT) cache.clear();
  cache.set(text, out);
  return out;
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

/** A field's value as text, or undefined when it holds none. An array is not text: see {@link textsOf}. */
export const textOf = (value: unknown): string | undefined => {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return undefined;
};

/**
 * The texts of a field: one for a string or a number, one per item for an array of them (the
 * items that are neither are skipped, as are `null` and nested arrays), none otherwise. Each item
 * is indexed on its own: see {@link ITEM_SEPARATOR}.
 */
export const textsOf = (value: unknown): string[] => {
  if (!Array.isArray(value)) {
    const text = textOf(value);
    return text === undefined ? [] : [text];
  }
  const texts: string[] = [];
  for (const item of value) {
    const text = textOf(item);
    if (text !== undefined) texts.push(text);
  }
  return texts;
};

/**
 * Between the indexed texts of an array's items. A line break: a word tokenizer splits words at it,
 * and no query looked up in a substring table holds one (they are folded without separators, or
 * have their spaces collapsed), so a substring never runs from one item into the next. `0901` and
 * `2345` do not make `0123` match.
 */
export const ITEM_SEPARATOR = '\n';

/**
 * Between the items of an array in a word table: a word of its own, so the last word of one item
 * and the first of the next are not in a row and make no phrase (`hotfix` and `tech debt` do not
 * match "hotfix tech" as one). A character of the Private Use Area: the word tokenizer keeps it
 * (`Co`), and no typed query holds it, so it is never found itself.
 */
export const WORD_ITEM_SEPARATOR = ' \uE000 ';

/** A field's value as the text its hash is taken of: an array's items joined. */
export const hashedText = (value: unknown): string | null => {
  const texts = textsOf(value);
  return texts.length ? texts.join(ITEM_SEPARATOR) : null;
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

/** `đ` as `d`: the one fold the `accents` tokenizer cannot make, `đ` being a letter of its own. */
const withoutDStroke = (text: string): string =>
  /[đĐ]/.test(text) ? text.replace(/đ/g, 'd').replace(/Đ/g, 'D') : text;

/**
 * What a search field's text is indexed as, in its word or its substring table. An array's items
 * are normalised one by one and joined with {@link WORD_ITEM_SEPARATOR} or {@link ITEM_SEPARATOR};
 * null when none has any text.
 */
export const indexedValue = (
  value: unknown,
  field: { digits: boolean; normalize: SearchNormalize; cleanup?: ResolvedCleanup },
  table: 'words' | 'substring'
): string | null => {
  if (field.cleanup && !Array.isArray(value)) {
    const text = textOf(value);
    value = text === undefined ? undefined : cleanText(text, field.cleanup);
  }
  if (Array.isArray(value)) {
    const items: string[] = [];
    for (const item of value) {
      const indexed = Array.isArray(item) ? null : indexedValue(item, field, table);
      if (indexed !== null) items.push(indexed);
    }
    return items.length ? items.join(table === 'words' ? WORD_ITEM_SEPARATOR : ITEM_SEPARATOR) : null;
  }
  if (field.normalize === 'fold') {
    return table === 'words' ? wordsValue(value, field.digits) : substringValue(value, field.digits);
  }
  const text = textOf(value);
  if (!text) return null;
  return field.normalize === 'accents' ? withoutDStroke(text) : text;
};

/**
 * A 52-bit hash of a document's indexed texts, for `sync: 'hash'`: two 32-bit FNV-1a passes with
 * different seeds. A write whose texts hash the same is not indexed again, so a collision would
 * leave the old text indexed; at 52 bits that is about one in 4.5 × 10^15 changed writes.
 */
export const textsHash = (texts: (string | null)[]): number => {
  let a = 0x811c9dc5;
  let b = 0x01000193 ^ 0x5bd1e995;
  for (const text of texts) {
    if (text === null) {
      a = Math.imul(a ^ 0x1f, 0x01000193);
      b = Math.imul(b ^ 0x1f, 0x01000193);
      continue;
    }
    for (let i = 0; i < text.length; i++) {
      const c = text.charCodeAt(i);
      a = Math.imul(a ^ c, 0x01000193);
      b = Math.imul(b ^ (c + 0x9e37), 0x01000193);
    }
    // Between texts, so moving a character from one field to the next changes the hash.
    a = Math.imul(a ^ 0x1e, 0x01000193);
    b = Math.imul(b ^ 0x1e, 0x01000193);
  }
  return (a >>> 0) * 0x100000 + ((b >>> 0) & 0xfffff);
};

/** Shortest substring FTS5's trigram tokenizer can look up. */
export const MIN_SUBSTRING = 3;

/** A typed query, split the ways each kind of field compares it. */
export type ParsedQuery = {
  /** Folded words, each matched as the start of a word; spaceless text as its pairs. */
  words: string[];
  /** For each typed word, the folded words it is looked up by: one, or the pairs of spaceless text. */
  typed: string[][];
  /** The typed words as typed, lowercase: what `none` and `accents` fields are looked up by. */
  plain: string[];
  /** The words made of digits only: the ones a `digits` field can match. */
  digitWords: string[];
  /** The whole query folded and without separators, for substring fields. */
  substring: string;
  /** The whole query as typed, lowercase and trimmed, for `none` and `accents` substring fields. */
  text: string;
  /** The digits of the query, for `digits` substring fields. */
  digits: string;
  /** The query as typed, for fields with `cleanup`, which clean it as they clean their text. */
  raw: string;
  /** For each typed word, whether it is part of a link but not of its host: `cleanup` drops it. */
  inLink: boolean[];
};

/** Which words of `lower` are part of a link but not of its host, as {@link cleanText} drops them. */
const linkWords = (lower: string, words: RegExpMatchArray[]): boolean[] => {
  const dropped: [number, number, number, number][] = [];
  for (const found of lower.matchAll(LINK)) {
    const start = found.index as number;
    const host = found[1];
    const prefix = (found[0].match(LINK_PREFIX) as RegExpMatchArray)[0].length;
    const hostStart = start + prefix + (host.length - hostOf(host).length);
    dropped.push([start, start + found[0].length, hostStart, start + prefix + host.length]);
  }
  return words.map((word) => {
    const at = word.index as number;
    const end = at + word[0].length;
    return dropped.some(([from, to, host, hostEnd]) => at < to && end > from && !(at >= host && end <= hostEnd));
  });
};

export const parseQuery = (text: string): ParsedQuery => {
  const lower = text.toLowerCase();
  const found = [...lower.matchAll(WORD)];
  const plain = found.map((word) => word[0]);
  // Word by word, so `typed[i]` and `plain[i]` are the same typed word.
  const foldedWords = plain.map((word) => fold(word));
  const typed = foldedWords.map((word) => (word ? queryWords(word) : []));
  const folded = fold(text);
  return {
    words: typed.flat(),
    typed,
    plain,
    digitWords: foldedWords.filter((word) => /^[0-9]+$/.test(word)),
    substring: folded.replace(NOT_WORD_ALL, ''),
    text: lower.trim().replace(/\s+/g, ' '),
    digits: digitsOf(text),
    raw: text,
    inLink: linkWords(lower, found),
  };
};

/** The columns of one FTS5 table that compare a query the same way. */
export type ColumnGroup = { columns: string[]; normalize: SearchNormalize; cleanup?: ResolvedCleanup };

/**
 * What a typed word is looked up by in a group: words that must each start a word of it. Null when
 * the group's `cleanup` leaves such a word out of its index, so that it cannot be looked up there.
 */
const termsOf = (
  query: ParsedQuery,
  group: { normalize: SearchNormalize; cleanup?: ResolvedCleanup },
  i: number
): string[] | null => {
  let word = query.plain[i];
  const { cleanup, normalize } = group;
  if (cleanup) {
    if (cleanup.links && query.inLink[i]) return null;
    if (cleanup.repeats) word = collapseRepeats(word);
    if (tooLong(word, cleanup)) return null;
    if (normalize === 'fold') return queryWords(fold(word));
  } else if (normalize === 'fold') return query.typed[i] || [];
  return normalize === 'accents' ? [withoutDStroke(word)] : [word];
};

/** The words a query is looked up by in fields compared this way, the ones `cleanup` drops left out. */
const termsFor = (query: ParsedQuery, group: { normalize: SearchNormalize; cleanup?: ResolvedCleanup }): string[] =>
  query.plain.flatMap((_, i) => termsOf(query, group, i) ?? []);

/** An FTS5 string: double quotes doubled. */
const ftsString = (text: string): string => `"${text.replace(/"/g, '""')}"`;
const columnFilter = (columns: string[]): string => `{${columns.map(ftsString).join(' ')}}`;

/**
 * An FTS5 query: every typed word must start a word of some column. A word is looked for in each
 * group the way that group compares it.
 */
export const wordsQuery = (groups: ColumnGroup[], query: ParsedQuery): string | undefined => {
  const used = groups.filter((group) => group.columns.length);
  if (!used.length || !query.plain.length) return undefined;
  // A word some group's `cleanup` drops cannot be checked there, so it is not asked for at all: a
  // pasted link is looked up by its host. Unless every word is: then each is looked for where it
  // can be, and a hash alone finds no cleaned text.
  const build = (strict: boolean): string[] => {
    const words: string[] = [];
    for (let i = 0; i < query.plain.length; i++) {
      const terms = used.map((group) => termsOf(query, group, i));
      if (!strict && terms.includes(null)) continue;
      const alternatives = used.flatMap((group, g) => {
        const these = terms[g];
        return these?.length
          ? [`${columnFilter(group.columns)} : (${these.map((t) => `${ftsString(t)}*`).join(' AND ')})`]
          : [];
      });
      if (alternatives.length) words.push(`(${alternatives.join(' OR ')})`);
    }
    return words;
  };
  const loose = build(false);
  const words = loose.length ? loose : build(true);
  return words.length ? words.join(' AND ') : undefined;
};

/**
 * An FTS5 query for the words in a row, in order, inside one column, the last one half typed. Only
 * for two words or more: for one, it is the words query.
 */
export const phraseQuery = (groups: ColumnGroup[], query: ParsedQuery): string | undefined => {
  const phrases = groups.flatMap((group) => {
    if (!group.columns.length) return [];
    const terms = group.normalize === 'fold' && !group.cleanup ? query.words : termsFor(query, group);
    return terms.length < 2 ? [] : [`${columnFilter(group.columns)} : ${ftsString(terms.join(' '))} *`];
  });
  return phrases.length ? phrases.join(' OR ') : undefined;
};

/** An FTS5 query on a trigram table: the text appears in one of the columns. */
export const substringQuery = (columns: string[], text: string): string | undefined => {
  if (!columns.length || text.length < MIN_SUBSTRING) return undefined;
  return `${columnFilter(columns)} : ${ftsString(text)}`;
};

/** What a substring group is searched by. With `cleanup`, the query is cleaned as the text was. */
export const substringText = (
  query: ParsedQuery,
  normalize: SearchNormalize,
  digits: boolean,
  cleanup?: ResolvedCleanup
): string => {
  if (cleanup) {
    const cleaned = cleanText(query.raw, cleanup);
    if (normalize === 'fold') return compact(cleaned);
    const text = cleaned.toLowerCase().trim().replace(/\s+/g, ' ');
    return normalize === 'accents' ? withoutDStroke(text) : text;
  }
  return normalize === 'fold'
    ? digits
      ? query.digits
      : query.substring
    : normalize === 'accents'
      ? withoutDStroke(query.text)
      : query.text;
};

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

/**
 * How much of `token` the first `length` characters of its collapsed form cover, with the rest of a
 * letter held down at the end: `deppppp` for `depp`.
 */
const heldPrefix = (token: string, length: number): number => {
  let covered = 0;
  let at = 0;
  let previous = '';
  let run = 0;
  for (const ch of token.match(CLUSTER) || []) {
    const letter = /\p{L}/u.test(ch);
    if (covered >= length && !(letter && ch === previous)) break;
    run = ch === previous ? run + 1 : 1;
    if (!letter || run <= 2) covered += ch.length;
    previous = ch;
    at += ch.length;
  }
  return at;
};

/** Words of `text` that a query word starts. With `repeats`, `soooo` is found by `soo` and `sooooo`. */
const wordRanges = (text: string, words: string[], digits: boolean, repeats = false): TextRange[] => {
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
    const collapsed = repeats ? collapseRepeats(token) : token;
    let longest = 0;
    for (const word of others) {
      let length = token.startsWith(word) ? word.length : 0;
      if (repeats && collapsed.startsWith(word)) length = Math.max(length, heldPrefix(token, word.length));
      if (length > longest) longest = length;
    }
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

const lowerMapped = (text: string): Mapped => mapped(text, (ch) => ch.toLowerCase());

/**
 * Where a `none` or `accents` field matched: what its tokenizer compares, lowercase text for
 * `none`, text without accents for `accents`. Words are not split into pairs and substrings keep
 * their separators, as the tokenizers do.
 */
const plainRanges = (
  text: string,
  query: ParsedQuery,
  field: { words: boolean; substring: boolean; normalize: SearchNormalize; cleanup?: ResolvedCleanup }
): TextRange[] => {
  const accents = field.normalize === 'accents';
  const map = accents ? foldMapped(text) : lowerMapped(text);
  const ranges: TextRange[] = [];
  const terms = termsFor(query, field);
  if (field.words && terms.length) {
    const words = accents ? terms.map(fold) : terms;
    for (const found of map.text.matchAll(WORD)) {
      const token = found[0];
      let longest = 0;
      for (const word of words) if (word.length > longest && token.startsWith(word)) longest = word.length;
      if (longest) ranges.push(toOriginal(map, found.index as number, (found.index as number) + longest));
    }
  }
  const typed = field.cleanup ? substringText(query, field.normalize, false, field.cleanup) : query.text;
  const needle = accents ? fold(typed) : typed;
  if (field.substring && needle.length >= MIN_SUBSTRING) {
    for (let at = map.text.indexOf(needle); at !== -1; at = map.text.indexOf(needle, at + 1)) {
      ranges.push(toOriginal(map, at, at + needle.length));
    }
  }
  return ranges;
};

/** Where a query matched one field's text, in offsets of the original. */
export const matchRanges = (
  text: string,
  query: ParsedQuery,
  field: { words: boolean; substring: boolean; digits: boolean; normalize?: SearchNormalize; cleanup?: ResolvedCleanup }
): TextRange[] => {
  if (field.normalize && field.normalize !== 'fold') {
    return mergeRanges(plainRanges(text, query, { ...field, normalize: field.normalize }));
  }
  const { cleanup } = field;
  const ranges: TextRange[] = [];
  if (field.words) {
    const words = field.digits
      ? query.digitWords
      : cleanup
        ? termsFor(query, { normalize: 'fold', cleanup })
        : query.words;
    ranges.push(...wordRanges(text, words, field.digits, !!cleanup?.repeats));
  }
  if (field.substring) {
    const needle = field.digits ? query.digits : substringText(query, 'fold', false, cleanup);
    ranges.push(...substringRanges(text, needle, field.digits));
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
