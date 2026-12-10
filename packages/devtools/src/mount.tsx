import { createRoot } from 'react-dom/client';
import type { SqlDriver } from 'sqlive';
import { inspect, statsChannelName } from 'sqlive/plugins';
import type { Inspector } from 'sqlive/plugins';
import { TabsSqlDriver } from 'sqlive/web';
import { Panel } from './Panel';
import type { Status } from './Panel';
import { css } from './styles';

/** The database the app opens with `webDriver`: the page joins it as one more tab. */
export type WebDatabaseOptions = {
  /** The same file name the app passes to `webDriver`. */
  fileName: string;
  /** Starts the app's own worker (the file that imports `sqlive/web/worker`). */
  worker: () => Worker;
  /** The app's `vfsName`, when it sets one. */
  vfsName?: string;
};

export type MountOptions = (WebDatabaseOptions | { driver: SqlDriver }) & {
  /** Shown at the top. Default: the file name, or `SQLive`. */
  title?: string;
};

export type Devtools = {
  inspector: Inspector;
  /** Removes the panel. A driver the page opened is closed too; one passed in is left open. */
  unmount(): Promise<void>;
};

/**
 * Shows the devtools in `element`: the collections of a SQLive database, their documents,
 * queries and their plans, read-only SQL, structure and sizes.
 *
 * On the web, give it the app's file name and worker. The page then joins the app's tabs on the
 * same database: it reads through the tab that holds it (or holds it itself when the app is not
 * open), and follows every tab's writes. The page must be served from the app's origin, and the
 * app must use the multi-tab driver (`webDriver({ worker: () => new Worker(...) })`).
 *
 *     mount(document.body, {
 *       fileName: 'app.sqlite3',
 *       worker: () => new Worker(new URL('./db.worker.ts', import.meta.url), { type: 'module' }),
 *     });
 *
 * Anywhere else, pass a `driver` on the file. Nothing is ever written through it.
 *
 * The panel is drawn with its own copy of React, so the app can use any framework, or none, and in
 * a shadow root, so the page's styles (a CSS reset, utility classes) do not reach it and its own do
 * not reach the page.
 */
export async function mount(element: HTMLElement, options: MountOptions): Promise<Devtools> {
  const title = options.title || ('fileName' in options ? options.fileName : 'SQLive');
  // React draws into a box of its own, not into `element` (which may be <body>), inside the shadow
  // root of `host`. The host fills the window (`:host` in the styles); `mountFloating` puts it in its
  // panel instead.
  const host = document.createElement('div');
  host.className = 'sqd-host';
  const shadow = host.attachShadow({ mode: 'open' });
  const style = document.createElement('style');
  style.textContent = css;
  const box = document.createElement('div');
  box.className = 'sqd';
  shadow.append(style, box);
  element.append(host);
  const root = createRoot(box);
  root.render(<p style={{ padding: 16 }}>{`Opening ${title}…`}</p>);

  let driver: SqlDriver;
  let owned = false;
  let inspector: Inspector;
  try {
    if ('driver' in options) {
      driver = options.driver;
    } else {
      if (!TabsSqlDriver.supported()) throw new Error('this browser has no Web Locks or BroadcastChannel');
      driver = await TabsSqlDriver.open({
        fileName: options.fileName,
        vfsName: options.vfsName,
        persistent: true,
        createWorker: options.worker,
      });
      owned = true;
    }
    inspector = await inspect(driver);
  } catch (err: any) {
    root.render(
      <p className="sqd-error" style={{ padding: 16 }}>{`Could not open ${title}: ${err?.message || err}`}</p>
    );
    throw err;
  }

  const listeners = new Set<() => void>();
  let statusText = '';
  const describe = () => {
    if (driver instanceof TabsSqlDriver) {
      const where = driver.role === 'leader' ? 'this page holds the database' : 'read through the app’s tab';
      return `${where} · SQLite ${driver.info?.sqliteVersion || '?'} · ${driver.info?.vfs || '?'}`;
    }
    return driver.name;
  };
  statusText = describe();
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
  const statsChannel =
    typeof channel === 'string' && typeof BroadcastChannel !== 'undefined' ? statsChannelName(channel) : undefined;
  root.render(<Panel inspector={inspector} title={title} status={status} statsChannel={statsChannel} />);

  return {
    inspector,
    async unmount() {
      root.unmount();
      host.remove();
      inspector.close();
      if (owned) await driver.close();
    },
  };
}
