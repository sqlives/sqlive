import { useEffect, useState } from 'react';
import type {
  InspectedCollection,
  InspectedSearch,
  Inspector,
  SearchPart,
  SearchTerm,
  SearchTermKind,
  SearchTermsOptions,
  SearchVocabulary,
} from '@sqlive/core/plugins';
import { formatBytes, formatMs } from '../format';

type Kind = 'words' | 'substring';
const PAGE = 100;
const percent = (part: number, whole: number) => (whole ? `${((part / whole) * 100).toFixed(1)}%` : '–');
const cleanupText = (cleanup: InspectedSearch['fields'][number]['cleanup']) =>
  cleanup
    ? [
        cleanup.links && 'links → host',
        cleanup.maxWordLength && `words ≤ ${cleanup.maxWordLength}`,
        cleanup.repeats && 'repeats',
        cleanup.maxLength && `first ${cleanup.maxLength} chars`,
      ]
        .filter(Boolean)
        .join(', ')
    : '–';

const errorText = (err: any) => String(err?.message || err);

/** The fields of a collection's search, and its FTS5 tables with their documents, segments and size. */
function Overview({ search }: { search: InspectedSearch }) {
  return (
    <>
      <h4>{`Fields · searchSync ${search.sync}`}</h4>
      <div className="sqd-grid">
        <table>
          <thead>
            <tr>
              <th>field</th>
              <th>match</th>
              <th>normalize</th>
              <th>weight</th>
              <th>cleanup</th>
            </tr>
          </thead>
          <tbody>
            {search.fields.map((f) => (
              <tr key={f.path}>
                <td>{f.path}</td>
                <td>
                  {[f.words && 'words', f.substring && 'substring'].filter(Boolean).join(' + ')}
                  {f.digits ? ' (digits)' : ''}
                </td>
                <td>{f.normalize}</td>
                <td className="sqd-number">{f.weight}</td>
                <td>{cleanupText(f.cleanup)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <h4>Tables</h4>
      <div className="sqd-grid">
        <table>
          <thead>
            <tr>
              <th>table</th>
              <th>tokenizer</th>
              <th>documents</th>
              <th title="B-trees of the index: FTS5 merges them as it is written">segments</th>
              <th>index (data)</th>
              <th>terms (idx)</th>
              <th>docsize</th>
            </tr>
          </thead>
          <tbody>
            {search.tables.map((t) => (
              <tr key={t.name}>
                <td>{t.name}</td>
                <td>{t.tokenizer}</td>
                <td className="sqd-number">{t.documents.toLocaleString()}</td>
                <td className="sqd-number">{t.segments.toLocaleString()}</td>
                {(['data', 'idx', 'docsize'] as const).map((part) => (
                  <td key={part} className="sqd-number">
                    {t.bytes?.[part] !== undefined ? formatBytes(t.bytes[part]) : '–'}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </>
  );
}

/** How big a table's dictionary is, by kind of term, and a page of its terms. */
function Dictionary({ inspector, name, kinds }: { inspector: Inspector; name: string; kinds: Kind[] }) {
  const [kind, setKind] = useState<Kind>(kinds[0]);
  const [vocabulary, setVocabulary] = useState<SearchVocabulary | 'reading'>();
  const [options, setOptions] = useState<SearchTermsOptions>({ order: 'count', descending: true, offset: 0 });
  const [terms, setTerms] = useState<SearchTerm[]>();
  const [error, setError] = useState<string>();

  const readVocabulary = async () => {
    setVocabulary('reading');
    setError(undefined);
    try {
      setVocabulary(await inspector.searchVocabulary(name, kind));
    } catch (err) {
      setVocabulary(undefined);
      setError(errorText(err));
    }
  };

  useEffect(() => {
    let cancelled = false;
    inspector.searchTerms(name, kind, { ...options, limit: PAGE }).then(
      (rows) => !cancelled && setTerms(rows),
      (err) => !cancelled && setError(errorText(err))
    );
    return () => {
      cancelled = true;
    };
  }, [inspector, name, kind, options]);

  const set = (change: Partial<SearchTermsOptions>) => setOptions((old) => ({ ...old, offset: 0, ...change }));
  const offset = options.offset ?? 0;

  return (
    <>
      <h4>Dictionary</h4>
      <div className="sqd-bar">
        {kinds.length > 1 && (
          <select
            value={kind}
            onChange={(event) => {
              setKind(event.target.value as Kind);
              setVocabulary(undefined);
              set({});
            }}
          >
            {kinds.map((k) => (
              <option key={k} value={k}>
                {k === 'words' ? 'word table' : 'substring table (trigrams)'}
              </option>
            ))}
          </select>
        )}
        <button className="sqd-primary" disabled={vocabulary === 'reading'} onClick={() => void readVocabulary()}>
          Count terms
        </button>
        <span className="sqd-note">Reads the whole dictionary.</span>
      </div>
      {error && <p className="sqd-error">{error}</p>}
      {vocabulary === 'reading' && <p className="sqd-note">Reading the dictionary…</p>}
      {vocabulary && vocabulary !== 'reading' && (
        <>
          <p className="sqd-note">
            {`${vocabulary.terms.toLocaleString()} terms, ${vocabulary.tokens.toLocaleString()} occurrences; ` +
              `${vocabulary.hapax.toLocaleString()} terms (${percent(vocabulary.hapax, vocabulary.terms)}) appear once. ` +
              `Read in ${formatMs(vocabulary.ms)}.`}
          </p>
          <div className="sqd-grid">
            <table>
              <thead>
                <tr>
                  <th>kind</th>
                  <th>terms</th>
                  <th>share</th>
                  <th>occurrences</th>
                  <th>appear once</th>
                </tr>
              </thead>
              <tbody>
                {vocabulary.kinds.map((k) => (
                  <tr key={k.kind} className="sqd-click" onClick={() => set({ kind: k.kind })}>
                    <td>{k.kind}</td>
                    <td className="sqd-number">{k.terms.toLocaleString()}</td>
                    <td className="sqd-number">{percent(k.terms, vocabulary.terms)}</td>
                    <td className="sqd-number">{k.tokens.toLocaleString()}</td>
                    <td className="sqd-number">{`${k.hapax.toLocaleString()} (${percent(k.hapax, k.terms)})`}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}
      <div className="sqd-bar">
        <input
          placeholder="Terms starting with…"
          value={options.prefix ?? ''}
          onChange={(event) => set({ prefix: event.target.value })}
        />
        <select
          value={`${options.order}:${options.descending ? 'desc' : 'asc'}`}
          onChange={(event) => {
            const [order, direction] = event.target.value.split(':');
            set({ order: order as SearchTermsOptions['order'], descending: direction === 'desc' });
          }}
        >
          <option value="count:desc">most occurrences</option>
          <option value="documents:desc">most documents</option>
          <option value="term:asc">a → z</option>
          <option value="term:desc">z → a</option>
        </select>
        <select
          value={options.kind ?? ''}
          onChange={(event) => set({ kind: (event.target.value || undefined) as SearchTermKind | undefined })}
        >
          <option value="">every kind</option>
          {(['letters', 'letters+digits', 'digits', 'long'] as const).map((k) => (
            <option key={k} value={k}>
              {k}
            </option>
          ))}
        </select>
        <label className="sqd-note">
          <input type="checkbox" checked={!!options.hapax} onChange={(event) => set({ hapax: event.target.checked })} />{' '}
          appear once
        </label>
        <span className="sqd-spacer" />
        <button
          disabled={!offset}
          onClick={() => setOptions((old) => ({ ...old, offset: Math.max(0, offset - PAGE) }))}
        >
          ‹
        </button>
        <span className="sqd-note">{`${offset + 1}–${offset + (terms?.length ?? 0)}`}</span>
        <button
          disabled={(terms?.length ?? 0) < PAGE}
          onClick={() => setOptions((old) => ({ ...old, offset: offset + PAGE }))}
        >
          ›
        </button>
      </div>
      <div className="sqd-grid">
        <table>
          <thead>
            <tr>
              <th>term</th>
              <th>documents</th>
              <th>occurrences</th>
            </tr>
          </thead>
          <tbody>
            {(terms ?? []).map((t) => (
              <tr key={t.term}>
                <td>{t.term}</td>
                <td className="sqd-number">{t.documents.toLocaleString()}</td>
                <td className="sqd-number">{t.count.toLocaleString()}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </>
  );
}

// Kept while another tab is shown.
let keptQuery = '';
let keptText = '';

/** What a search runs for a text, and what a text is indexed as. */
function Tester({ inspector, search }: { inspector: Inspector; search: InspectedSearch }) {
  const [query, setQuery] = useState(keptQuery);
  const [parts, setParts] = useState<SearchPart[]>();
  const [error, setError] = useState<string>();
  const [path, setPath] = useState(search.fields.find((f) => !f.digits)?.path ?? search.fields[0]?.path);
  const [text, setText] = useState(keptText);

  const explain = async () => {
    setError(undefined);
    try {
      setParts(await inspector.explainSearch(search.collection, query));
    } catch (err) {
      setParts(undefined);
      setError(errorText(err));
    }
  };

  let indexed: { words: string | null; substring: string | null } | undefined;
  let indexError: string | undefined;
  try {
    indexed = path && text ? inspector.indexedText(search.collection, path, text) : undefined;
  } catch (err) {
    indexError = errorText(err);
  }

  return (
    <>
      <h4>Query</h4>
      <div className="sqd-bar">
        <input
          className="sqd-grow"
          placeholder="What a user types"
          value={query}
          onChange={(event) => {
            keptQuery = event.target.value;
            setQuery(keptQuery);
          }}
          onKeyDown={(event) => event.key === 'Enter' && void explain()}
        />
        <button className="sqd-primary" onClick={() => void explain()}>
          Explain
        </button>
      </div>
      {error && <p className="sqd-error">{error}</p>}
      {parts &&
        (parts.length ? (
          <div className="sqd-grid">
            <table>
              <thead>
                <tr>
                  <th>tier</th>
                  <th>table</th>
                  <th>MATCH</th>
                  <th>documents</th>
                </tr>
              </thead>
              <tbody>
                {parts.map((part, i) => (
                  <tr key={i}>
                    <td>{part.by}</td>
                    <td>{part.table}</td>
                    <td className="sqd-log-statement">{part.match}</td>
                    <td className="sqd-number">{part.hits.toLocaleString()}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <p className="sqd-note">Nothing to search: the text has no word, or every word is cleaned away.</p>
        ))}
      <h4>Indexed as</h4>
      <div className="sqd-bar">
        <select value={path} onChange={(event) => setPath(event.target.value)}>
          {search.fields.map((f) => (
            <option key={f.path} value={f.path}>
              {f.path}
            </option>
          ))}
        </select>
        <input
          className="sqd-grow"
          placeholder="A text, as a document would hold it"
          value={text}
          onChange={(event) => {
            keptText = event.target.value;
            setText(keptText);
          }}
        />
      </div>
      {indexError && <p className="sqd-error">{indexError}</p>}
      {indexed && (
        <div className="sqd-grid">
          <table>
            <tbody>
              {indexed.words !== null && (
                <tr>
                  <td>word table</td>
                  <td className="sqd-log-statement">{indexed.words}</td>
                </tr>
              )}
              {indexed.substring !== null && (
                <tr>
                  <td>substring table</td>
                  <td className="sqd-log-statement">{indexed.substring}</td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      )}
    </>
  );
}

/**
 * A collection's full-text search: its fields and FTS5 tables, the dictionary each table holds,
 * the queries a search runs, and what a text is indexed as.
 */
export function SearchView({ inspector, info }: { inspector: Inspector; info: InspectedCollection }) {
  const [search, setSearch] = useState<InspectedSearch>();
  const [error, setError] = useState<string>();
  // Read on demand, not at every write: the sizes come from dbstat, which reads every page of the tables.
  const [reads, setReads] = useState(0);

  useEffect(() => {
    let cancelled = false;
    inspector.search(info.name).then(
      (found) => !cancelled && setSearch(found),
      (err) => !cancelled && setError(errorText(err))
    );
    return () => {
      cancelled = true;
    };
  }, [inspector, info.name, reads]);

  if (error) return <p className="sqd-error">{error}</p>;
  if (!search) return <p className="sqd-note">Reading…</p>;
  return (
    <div className="sqd-detail" style={{ overflow: 'auto' }}>
      <div className="sqd-bar">
        <button onClick={() => setReads((n) => n + 1)}>Refresh</button>
        <span className="sqd-note">Documents, segments and sizes as of the last read.</span>
      </div>
      <Overview search={search} />
      <Dictionary inspector={inspector} name={info.name} kinds={search.tables.map((t) => t.kind)} />
      <Tester inspector={inspector} search={search} />
    </div>
  );
}
