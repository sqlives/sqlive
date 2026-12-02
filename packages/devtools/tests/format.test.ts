import { describe, expect, it } from 'vitest';
import { cellText, columnsOf, formatBytes, jsonOf, parseLoose } from '../src/format';

describe('devtools formatting', () => {
  it('reads selectors written the way code writes them', () => {
    expect(parseLoose('', {})).toEqual({});
    expect(parseLoose('{"a": 1}', {})).toEqual({ a: 1 });
    expect(parseLoose("{ project_id: 1, 'labels.id': { $in: [1, 2] }, }", {})).toEqual({
      project_id: 1,
      'labels.id': { $in: [1, 2] },
    });
    expect(parseLoose("[{ updated_at: 'desc' }]", undefined)).toEqual([{ updated_at: 'desc' }]);
    expect(parseLoose("{ title: 'it\\'s: done' }", {})).toEqual({ title: "it's: done" });
    expect(() => parseLoose('{ broken', {})).toThrow();
  });

  it('formats cells and sizes', () => {
    expect(cellText(null)).toBe('null');
    expect(cellText({ a: [1, 2] })).toBe('{"a":[1,2]}');
    expect(cellText('x'.repeat(100), 10)).toBe(`${'x'.repeat(9)}…`);
    expect(cellText('two\nlines')).toBe('two lines');
    expect(formatBytes(512)).toBe('512 B');
    expect(formatBytes(20_074_496)).toBe('19.1 MB');
  });

  it('puts the primary key first, then fields as they appear', () => {
    expect(
      columnsOf(
        [
          { title: 'a', id: 1 },
          { id: 2, extra: true },
        ],
        'id'
      )
    ).toEqual(['id', 'title', 'extra']);
  });

  it('finds JSON in cells', () => {
    expect(jsonOf({ a: 1 })).toEqual({ a: 1 });
    expect(jsonOf('{"id":1,"tags":[1]}')).toEqual({ id: 1, tags: [1] });
    expect(jsonOf(' [1, 2] ')).toEqual([1, 2]);
    expect(jsonOf('{ not json }')).toBeUndefined();
    expect(jsonOf('hello')).toBeUndefined();
    expect(jsonOf('1')).toBeUndefined();
    expect(jsonOf(null)).toBeUndefined();
    expect(jsonOf(new Uint8Array(2))).toBeUndefined();
  });
});
