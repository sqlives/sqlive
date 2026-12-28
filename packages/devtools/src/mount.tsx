import { createRoot } from 'react-dom/client';
import type { ReactNode } from 'react';
import type { SqlDriver } from '@sqlive/core';
import { broadcastStatsPort, inspect, statsChannelName } from '@sqlive/core/plugins';
import type { Inspector, StatsPort } from '@sqlive/core/plugins';
import { TabsSqlDriver } from '@sqlive/core/web';
import { Panel } from './Panel';
import type { Status } from './Panel';
import { css } from './styles';

/** The database the app opens with `webDriver`: the page joins it as one more tab. */
export type WebDatabaseOptions = {
  /** The same file name the app passes to `webDriver`. */
  fileName: string;
  /** Starts the app's own worker (the file that imports `@sqlive/core/web/worker`). */
  worker: () => Worker;
  /** The app's `vfsName`, when it sets one. */
  vfsName?: string;
};

/** A database the devtools can show: the app's file on the web, or a driver on any file. */
export type DatabaseOptions = (WebDatabaseOptions | { driver: SqlDriver }) & {
  /** Its name, at the top and in the picker. Default: the file name, or `Database 1`, `Database 2`… */
  title?: string;
  /**
   * Where the app answers with its counters and calls (the `devtools()` plugin's `statsPort`), for the
   * App stats and the Log tab. Default on the web: the channel of the app's tabs. Elsewhere, without
   * it, the page shows the database only. Closing it is the caller's.
   */
  stats?: StatsPort;
};

/** The panel's colors: light, dark, or the OS's choice (`prefers-color-scheme`). */
export type DevtoolsTheme = 'light' | 'dark' | 'system';

export type MountOptions = {
  /** The databases to show, one at a time. A picker at the top switches between them when there are several. */
  databases: DatabaseOptions[];
  /** The database shown first, by its place in `databases`. Default: 0. */
  initial?: number;
  /** Called when another database is picked, with its place in `databases`, say to keep it for the next visit. */
  onSelect?: (index: number) => void;
  /**
   * The panel's colors. Default: `system`, which follows the OS. Pass the app's own choice when it has one: a
   * window other than the app's (a Picture-in-Picture window) may report another OS preference than the page.
   */
  theme?: DevtoolsTheme;
};

export type Devtools = {
  /** The place in `databases` of the database shown. */
  readonly selected: number;
  /** The shown database's inspector, once it is open (none while it opens, or when it could not be opened). */
  readonly inspector: Inspector | undefined;
  /** Shows another database, as the picker does: the one shown is closed first. */
  select(index: number): Promise<void>;
  /** Changes the panel's colors, as the `theme` option does. */
  setTheme(theme: DevtoolsTheme): void;
  /** Removes the panel. A driver the page opened is closed too; one passed in is left open. */
  unmount(): Promise<void>;
};

/** The name of a database, at the top and in the picker. */
export const titleOf = (database: DatabaseOptions, index: number) =>
  database.title || ('fileName' in database ? database.fileName : `Database ${index + 1}`);

/** What a database left open: closed when another one is shown, or on `unmount()`. */
type Opened = { inspector: Inspector; close(): Promise<void> };

/**
 * Shows the devtools in `element`: the collections of a SQLite database, their documents,
 * queries and their plans, read-only SQL, structure and sizes. With several databases, a picker at
 * the top shows one at a time: picking another closes the one shown.
 *
 * On the web, give each database the app's file name and worker. The page then joins the app's tabs
 * on the same file: it reads through the tab that holds it (or holds it itself when the app is not
 * open), and follows every tab's writes. The page must be served from the app's origin, and the
 * app must use the multi-tab driver (`webDriver({ worker: () => new Worker(...) })`).
 *
 *     mount(document.body, {
 *       databases: [
 *         {
 *           fileName: 'app.sqlite3',
 *           worker: () => new Worker(new URL('./db.worker.ts', import.meta.url), { type: 'module' }),
 *         },
 *       ],
 *     });
 *
 * Anywhere else, pass a `driver` on the file. Nothing is ever written through it.
 *
 * Resolves once the first database is shown, or its error is (the picker stays, to try another).
 *
 * The panel is drawn with its own copy of React, so the app can use any framework, or none, and in
 * a shadow root, so the page's styles (a CSS reset, utility classes) do not reach it and its own do
 * not reach the page.
 */
export async function mount(element: HTMLElement, options: MountOptions): Promise<Devtools> {
  const { databases } = options;
  if (!databases.length) throw new Error('mount: no database to show');
  const titles = databases.map(titleOf);

  // React draws into a box of its own, not into `element` (which may be <body>), inside the shadow
  // root of `host`. The host fills the window (`:host` in the styles); `mountFloating` puts it in its
  // panel instead.
  // Created in the document `element` belongs to, which is not the page's inside a Picture-in-Picture window
  const doc = element.ownerDocument;
  const host = doc.createElement('div');
  host.className = 'sqd-host';
  const shadow = host.attachShadow({ mode: 'open' });
  const style = doc.createElement('style');
  style.textContent = css;
  const box = doc.createElement('div');
  box.className = 'sqd';
  box.dataset.theme = options.theme ?? 'system';
  shadow.append(style, box);
  element.append(host);
  const root = createRoot(box);

  let selected = Math.min(Math.max(0, options.initial ?? 0), databases.length - 1);
  let opened: Opened | undefined;
  let unmounted = false;
  // Bumped on every switch: a database that finishes opening after another was picked closes again.
  let generation = 0;

  const heading = (): ReactNode =>
    databases.length > 1 ? (
      <select title="Database" value={selected} onChange={(event) => void api.select(Number(event.target.value))}>
        {titles.map((title, index) => (
          <option key={index} value={index}>
            {title}
          </option>
        ))}
      </select>
    ) : (
      <strong>{titles[0]}</strong>
    );
  // While a database opens, or when it could not: the top bar (and its picker) over a line of text.
  const message = (text: string, error?: boolean) =>
    root.render(
      <>
        <div className="sqd-top">{heading()}</div>
        <p className={error ? 'sqd-error' : undefined} style={{ padding: 16, gridColumn: '1 / -1' }}>
          {text}
        </p>
      </>
    );

  const show = async () => {
    const mine = ++generation;
    const index = selected;
    const database = databases[index];
    // The panel of the one shown goes first, so nothing reads through it while it closes
    message(`Opening ${titles[index]}…`);
    const previous = opened;
    opened = undefined;
    await previous?.close();
    if (mine !== generation) return;
    let next: Opened & { status: Status; stats?: StatsPort };
    try {
      next = await open(database);
    } catch (err: any) {
      if (mine === generation) message(`Could not open ${titles[index]}: ${err?.message || err}`, true);
      return;
    }
    if (mine !== generation) {
      await next.close();
      return;
    }
    opened = next;
    root.render(
      <Panel key={index} inspector={next.inspector} heading={heading()} status={next.status} stats={next.stats} />
    );
  };

  const api: Devtools = {
    get selected() {
      return selected;
    },
    get inspector() {
      return opened?.inspector;
    },
    async select(index) {
      if (unmounted || index === selected || !databases[index]) return;
      selected = index;
      options.onSelect?.(index);
      await show();
    },
    setTheme(theme) {
      box.dataset.theme = theme;
    },
    async unmount() {
      if (unmounted) return;
      unmounted = true;
      generation++;
      root.unmount();
      host.remove();
      const shown = opened;
      opened = undefined;
      await shown?.close();
    },
  };

  await show();
  return api;
}

/** Opens one database: its driver (unless one was passed in), an inspector on it, and its status line. */
async function open(database: DatabaseOptions): Promise<Opened & { status: Status; stats?: StatsPort }> {
  let driver: SqlDriver;
  let owned = false;
  if ('driver' in database) {
    driver = database.driver;
  } else {
    if (!TabsSqlDriver.supported()) throw new Error('this browser has no Web Locks or BroadcastChannel');
    driver = await TabsSqlDriver.open({
      fileName: database.fileName,
      vfsName: database.vfsName,
      persistent: true,
      createWorker: database.worker,
    });
    owned = true;
  }
  let inspector: Inspector;
  try {
    inspector = await inspect(driver);
  } catch (err) {
    if (owned) await driver.close();
    throw err;
  }

  const listeners = new Set<() => void>();
  const describe = () => {
    if (driver instanceof TabsSqlDriver) {
      const where = driver.role === 'leader' ? 'this page holds the database' : 'read through the app’s tab';
      return `${where} · SQLite ${driver.info?.sqliteVersion || '?'} · ${driver.info?.vfs || '?'}`;
    }
    return driver.name;
  };
  let statusText = describe();
  const status: Status = {
    get: () => statusText,
    subscribe(listener) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
  };
  if (driver instanceof TabsSqlDriver) {
    driver.onRoleChange = () => {
      statusText = describe();
      listeners.forEach((listener) => listener());
    };
  }

  // The app's tabs answer with their counters on a channel named after the driver's.
  const channel = (driver as { channel?: unknown }).channel;
  const ownedPort =
    !database.stats && typeof channel === 'string' && typeof BroadcastChannel !== 'undefined'
      ? broadcastStatsPort(statsChannelName(channel))
      : undefined;

  return {
    inspector,
    status,
    stats: database.stats ?? ownedPort,
    async close() {
      ownedPort?.close();
      inspector.close();
      if (owned) await driver.close();
    },
  };
}
