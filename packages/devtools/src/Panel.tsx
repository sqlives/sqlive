import { Component, useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import type { ReactNode } from 'react';
import type { Inspector } from 'sqlive/plugins';
import { AppStats } from './AppStats';
import { formatBytes } from './format';
import { DataView } from './views/DataView';
import type { DataState } from './views/DataView';
import { QueryView } from './views/QueryView';
import { SizeView } from './views/SizeView';
import { StructureView } from './views/StructureView';

type Tab = 'data' | 'query' | 'structure' | 'size';
const TABS: Tab[] = ['data', 'query', 'structure', 'size'];

/** One line about the connection, which can change while the page is open. */
export type Status = { get(): string; subscribe(listener: () => void): () => void };

export type PanelProps = {
  inspector: Inspector;
  title: string;
  status: Status;
  /** Where the app's tabs answer with their counters (`statsChannelName`), when it has tabs. */
  statsChannel?: string;
};

/** How often each table changed, counted at most twice a second. */
type Changes = { tables: Record<string, number>; total: number };

/**
 * Writes come in bursts, or without pause under load: at most one update every 500 ms, with
 * every table changed meanwhile.
 */
function useChanges(inspector: Inspector): Changes {
  const [changes, setChanges] = useState<Changes>({ tables: {}, total: 0 });
  useEffect(() => {
    const changed = new Set<string>();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const stop = inspector.onChange((tables) => {
      tables.forEach((table) => changed.add(table));
      timer ??= setTimeout(() => {
        timer = undefined;
        const list = [...changed];
        changed.clear();
        setChanges((old) => {
          const tables = { ...old.tables };
          for (const table of list) tables[table] = (tables[table] || 0) + 1;
          return { tables, total: old.total + 1 };
        });
      }, 500);
    });
    return () => {
      stop();
      clearTimeout(timer);
    };
  }, [inspector]);
  return changes;
}

/** A view that throws shows the error in its place; the rest of the page keeps working. */
class Boundary extends Component<{ children: ReactNode }, { error?: unknown }> {
  override state: { error?: unknown } = {};
  static getDerivedStateFromError(error: unknown) {
    return { error };
  }
  override render() {
    const { error } = this.state as { error?: any };
    return error ? <p className="sqd-error">{String(error?.stack || error?.message || error)}</p> : this.props.children;
  }
}

/** The devtools page: collections on the left, and Data, Query, Structure and Size tabs. */
export function Panel({ inspector, title, status, statsChannel }: PanelProps) {
  const [tab, setTab] = useState<Tab>('data');
  const [current, setCurrent] = useState(() => inspector.collectionList.find((c) => !c.error)?.name);
  // Bumped after `inspector.reload()`: the list of collections is read again.
  const [listVersion, setListVersion] = useState(0);
  const [counts, setCounts] = useState<Record<string, number>>({});
  const [total, setTotal] = useState('');
  const statusText = useSyncExternalStore(status.subscribe, status.get);
  const changes = useChanges(inspector);
  // What the Data tab had per collection, kept while another one is shown.
  const dataStates = useRef(new Map<string, DataState>());

  const list = inspector.collectionList;
  const info = list.find((c) => c.name === current);

  // Counts of collections not counted yet, or changed since.
  const counted = useRef<Record<string, number>>({});
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      for (const c of inspector.collectionList) {
        const version = changes.tables[c.name] || 0;
        if (c.error || counted.current[c.name] === version) continue;
        try {
          const n = await inspector.collection(c.name).count();
          if (cancelled) return;
          counted.current[c.name] = version;
          setCounts((old) => ({ ...old, [c.name]: n }));
        } catch {
          // Shown as unknown.
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [inspector, changes, listVersion]);

  useEffect(() => {
    let cancelled = false;
    inspector.size().then(
      (size) => {
        if (!cancelled) {
          setTotal(`${formatBytes(size.bytes)}${size.freeBytes ? ` · ${formatBytes(size.freeBytes)} free` : ''}`);
        }
      },
      () => !cancelled && setTotal('')
    );
    return () => {
      cancelled = true;
    };
  }, [inspector, changes.total]);

  const reload = useCallback(async () => {
    await inspector.reload();
    counted.current = {};
    setCounts({});
    setListVersion((v) => v + 1);
    setCurrent((name) =>
      inspector.collectionList.some((c) => c.name === name) ? name : inspector.collectionList[0]?.name
    );
  }, [inspector]);

  const pick = (name: string) => {
    setCurrent(name);
    if (tab === 'query' || tab === 'size') setTab('data');
  };

  return (
    <>
      <div className="sqd-top">
        <strong>{title}</strong>
        <span className="sqd-status">{statusText}</span>
        {total && <span className="sqd-status">{total}</span>}
        <span style={{ flex: 1 }} />
        <button title="Read the recorded collections again" onClick={() => void reload()}>
          Reload
        </button>
      </div>
      <nav className="sqd-side">
        <h3>Collections</h3>
        {list.length ? (
          list.map((c) => (
            <button
              key={c.name}
              className={`sqd-item${c.name === current ? ' sqd-on' : ''}`}
              title={c.error}
              onClick={() => pick(c.name)}
            >
              <span>{c.name}</span>
              <small>{c.error ? '!' : c.name in counts ? counts[c.name].toLocaleString() : '…'}</small>
            </button>
          ))
        ) : (
          <p className="sqd-note">No collections yet: SQLive records them the first time the app opens the file.</p>
        )}
        {statsChannel && <AppStats channel={statsChannel} />}
      </nav>
      <main className="sqd-main">
        <div className="sqd-tabs">
          {TABS.map((t) => (
            <button key={t} className={t === tab ? 'sqd-on' : ''} onClick={() => setTab(t)}>
              {t[0].toUpperCase() + t.slice(1)}
            </button>
          ))}
        </div>
        <section className="sqd-view">
          <Boundary key={`${tab}:${current}:${listVersion}`}>
            {tab === 'query' ? (
              <QueryView inspector={inspector} />
            ) : tab === 'size' ? (
              <SizeView inspector={inspector} />
            ) : !info ? (
              <p className="sqd-note">Pick a collection.</p>
            ) : tab === 'structure' ? (
              <StructureView key={`${info.name}:${listVersion}`} inspector={inspector} info={info} />
            ) : info.error ? (
              <p className="sqd-error">{info.error}</p>
            ) : (
              <DataView
                key={`${info.name}:${listVersion}`}
                inspector={inspector}
                info={info}
                version={changes.tables[info.name] || 0}
                initial={dataStates.current.get(info.name)}
                onState={(state) => dataStates.current.set(info.name, state)}
              />
            )}
          </Boundary>
        </section>
      </main>
    </>
  );
}
