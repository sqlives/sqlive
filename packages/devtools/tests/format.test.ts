import { describe, expect, it } from 'vitest';
import { cellText, columnsOf, formatBytes, jsonOf, parseLoose, inlineParams, tableOf } from '../src/format';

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

describe('inlineParams', () => {
  it('writes the values in, quoted as SQL', () => {
    expect(inlineParams('SELECT * FROM t WHERE a = ? AND b = ? AND c IS ?', [1, "it's", null])).toBe(
      "SELECT * FROM t WHERE a = 1 AND b = 'it''s' AND c IS NULL"
    );
  });

  it('leaves quoted text, comments and numbered parameters alone', () => {
    expect(inlineParams(`SELECT '?', "a?" FROM t -- why?\nWHERE a = ? AND b = ?1`, [5])).toBe(
      `SELECT '?', "a?" FROM t -- why?\nWHERE a = 5 AND b = ?1`
    );
  });

  it('keeps a ? it has no value for', () => {
    expect(inlineParams('SELECT ?, ?', [1])).toBe('SELECT 1, ?');
  });
});

describe('tableOf', () => {
  it('finds the table a statement reads or writes', () => {
    expect(tableOf('SELECT "id" AS k FROM "tasks" WHERE x = ?')).toBe('tasks');
    expect(tableOf('INSERT INTO "tasks" ("id") VALUES (?)')).toBe('tasks');
    expect(tableOf('UPDATE tasks SET a = 1')).toBe('tasks');
    expect(tableOf('PRAGMA auto_vacuum')).toBe('');
  });
});
