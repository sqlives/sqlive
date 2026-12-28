import { highlight, snippet } from '@sqlive/core';
import type { TextRange } from '@sqlive/core';

export type MarkedPart = { text: string; mark: boolean };

// The bench's text holds neither, so they can stand for the marks.
const OPEN = '\u0001';
const CLOSE = '\u0002';
const SPLIT = /(\u0001[^\u0002]*\u0002)/;

/**
 * A search hit's field as pieces to render, the matches flagged: a whole field, or with `length`
 * a snippet around the first match. Rendered as elements (web) or nested Text (React Native), so
 * no HTML is involved.
 */
export const markParts = (text: string, ranges: TextRange[] = [], length?: number): MarkedPart[] => {
  const marked =
    length === undefined
      ? highlight(text, ranges, { open: OPEN, close: CLOSE })
      : snippet(text, ranges, { length, open: OPEN, close: CLOSE });
  return marked
    .split(SPLIT)
    .filter(Boolean)
    .map((part) => (part[0] === OPEN ? { text: part.slice(1, -1), mark: true } : { text: part, mark: false }));
};
