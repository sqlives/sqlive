import { useEffect, useState } from 'react';
import type { InspectedCollection, Inspector, SqliteObject } from '@sqlive/core/plugins';
import { Grid } from '../Grid';

/** Columns, indexes, array indexes and search fields of one collection, and its SQL. */
export function StructureView({ inspector, info }: { inspector: Inspector; info: InspectedCollection }) {
  const { layout } = info;
  const [objects, setObjects] = useState<SqliteObject[]>();

  useEffect(() => {
    let cancelled = false;
    void inspector.objects().then((all) => {
      if (!cancelled) setObjects(all.filter((o) => o.table === info.name || o.table.startsWith(`${info.name}__`)));
    });
    return () => {
      cancelled = true;
    };
  }, [inspector, info.name]);

  const roleOf = (name: string): string =>
    name === layout.pk
      ? 'primary key'
      : name.startsWith('_sqw.')
        ? 'search text (words)'
        : name.startsWith('_sqt.')
          ? 'search text (substring)'
          : name.endsWith('[]')
            ? 'array index values'
            : name.includes('.')
              ? 'path into the document'
              : 'field';

  return (
    <>
      {info.error && <p className="sqd-error">{info.error}</p>}
      <p className="sqd-note">
        {`Schema version ${layout.version} · layout ${layout.layout} · primary key ${layout.pk} (${
          layout.integerKey ? 'integer, the rowid' : 'text'
        }). Every document is JSON in _data; the columns below are copies SQL can filter and sort on.`}
      </p>
      <h4>Columns</h4>
      <Grid
        columns={['column', 'type', 'holds']}
        rows={[
          { column: layout.pk, type: layout.integerKey ? 'INTEGER' : 'TEXT', holds: roleOf(layout.pk) },
          { column: '_data', type: 'TEXT', holds: 'the document' },
          ...layout.columns.map((c) => ({ column: c.name, type: c.type || '(any)', holds: roleOf(c.name) })),
        ]}
      />
      {info.indexes.length > 0 && (
        <>
          <h4>Indexes</h4>
          <Grid
            columns={['index', 'fields']}
            rows={info.indexes.map((index) => ({ index: index.name, fields: index.fields.join(', ') }))}
          />
        </>
      )}
      {layout.multis.length > 0 && (
        <>
          <h4>Array indexes</h4>
          <Grid
            columns={['path', 'table', 'orderBy']}
            rows={layout.multis.map((m) => ({
              path: m.path,
              table: `${info.name}__${m.path.replace(/\./g, '_')}`,
              orderBy: m.orderBy.join(', ') || '–',
            }))}
          />
        </>
      )}
      {layout.search && layout.search.length > 0 && (
        <>
          <h4>Search</h4>
          <Grid
            columns={['field', 'match', 'digits']}
            rows={layout.search.map((f) => ({
              field: f.path,
              match: f.words && f.substring ? 'both' : f.words ? 'words' : 'substring',
              digits: f.digits,
            }))}
          />
        </>
      )}
      <h4>SQLite objects</h4>
      {objects ? (
        <pre>{objects.map((o) => `-- ${o.type} ${o.name}\n${o.sql || '(created by SQLite)'};`).join('\n\n')}</pre>
      ) : (
        <p className="sqd-note">Reading…</p>
      )}
    </>
  );
}
