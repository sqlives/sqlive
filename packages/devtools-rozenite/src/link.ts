import type { ChangeMap, Plugin, SqlDriver, SqlStatement, TableChange } from '@sqlive/core';
import { createRozeniteRpc } from '@rozenite/plugin-bridge';
import { devtools } from '@sqlive/core/plugins';
import type { DevtoolsOptions, StatsMessage, StatsPort } from '@sqlive/core/plugins';
import { decodeStatement, encodeRows } from './protocol';
import type { BridgeClient, DatabaseInfo, Methods } from './protocol';

export type LinkPluginOptions = DevtoolsOptions & {
  /** Its name in the panel. Default: `Database 1`, `Database 2`… in the order they open. */
  title?: string;
};

/** The app's databases, shared with the SQLive panel of React Native DevTools. */
export type SqliveDevtoolsLink = {
  /**
   * The plugin to give a database, in place of `devtools()`: it is `devtools()` (the options are
   * its own), and it shares the database with the panel while it is open.
   */
  plugin(options?: LinkPluginOptions): Plugin;
  /** Answers the panel through `client`, until the returned function is called. `useSqliveDevtools` calls it. */
  connect(client: BridgeClient): () => void;
};

/** How long commits are gathered before the panel is told, so a burst of writes is one message. */
const CHANGES_EVERY_MS = 250;
/** Past this many keys a table's change goes without them: the panel reads the whole table again. */
const MAX_KEYS = 500;

type Shared = {
  info: DatabaseInfo;
  /** The database's driver, once it is open. */
  driver?: SqlDriver;
  /** The panel's own statements: run like the app's, left out of the app's Log. */
  panelCalls: WeakSet<readonly SqlStatement[]>;
  /** The `devtools()` plugin's listeners on this database's port. */
  statsListeners: Set<(message: StatsMessage) => void>;
  /** What commits changed since the panel was last told. `null` keys: too many to list. */
  pending: Map<string, Set<string> | null>;
  timer?: ReturnType<typeof setTimeout>;
};

/**
 * Creates the link between the app's databases and the SQLive panel. Make one, at module level,
 * and give each database its plugin:
 *
 *     export const sqliveLink = sqliveDevtools();
 *     const db = await createDatabase({ driver, collections, plugins: [sqliveLink.plugin({ title: 'Inbox' })] });
 *
 * then call `useSqliveDevtools(sqliveLink)` in the app's root component.
 */
export function sqliveDevtools(): SqliveDevtoolsLink {
  const databases = new Map<string, Shared>();
  let client: BridgeClient | undefined;
  let next = 0;

  const list = () => [...databases.values()].map((shared) => shared.info);
  const announce = () => client?.send('databases', { list: list() });

  const flush = (shared: Shared) => {
    shared.timer = undefined;
    if (!client || !shared.pending.size) return;
    const changes: TableChange[] = [...shared.pending].map(([table, keys]) => ({
      table,
      keys: keys ? [...keys] : null,
    }));
    shared.pending.clear();
    client.send('changes', { db: shared.info.id, changes });
  };

  const committed = (shared: Shared, changes: ReadonlyMap<string, ChangeMap>) => {
    // Nobody to tell: nothing is kept.
    if (!client) return;
    changes.forEach((map, table) => {
      let keys = shared.pending.get(table);
      if (keys === null) return;
      if (!keys) shared.pending.set(table, (keys = new Set()));
      map.forEach((_, key) => keys.add(key));
      if (keys.size > MAX_KEYS) shared.pending.set(table, null);
    });
    shared.timer ??= setTimeout(() => flush(shared), CHANGES_EVERY_MS);
  };

  return {
    plugin(options = {}) {
      const { title, ...devtoolsOptions } = options;
      const id = String(++next);
      const shared: Shared = {
        info: { id, title: title || `Database ${id}`, driver: '' },
        panelCalls: new WeakSet(),
        statsListeners: new Set(),
        pending: new Map(),
      };
      const port: StatsPort = {
        post: (message) => client?.send('stats', { db: id, message }),
        subscribe(listener) {
          shared.statsListeners.add(listener);
          return () => void shared.statsListeners.delete(listener);
        },
      };
      const inner = devtools({ ...devtoolsOptions, statsPort: port });
      return {
        ...inner,
        name: 'devtools-rozenite',
        onOpen(context) {
          shared.driver = context.driver;
          shared.info = { ...shared.info, driver: context.driver.name };
          databases.set(id, shared);
          announce();
          return inner.onOpen?.(context);
        },
        async onClose(driver: SqlDriver) {
          databases.delete(id);
          clearTimeout(shared.timer);
          shared.timer = undefined;
          shared.pending.clear();
          announce();
          await inner.onClose?.(driver);
        },
        onStatement(event) {
          if (!shared.panelCalls.has(event.statements)) inner.onStatement?.(event);
        },
        afterCommit(changes) {
          committed(shared, changes);
        },
      } satisfies Plugin;
    },

    connect(bridge) {
      client = bridge;
      const rpc = createRozeniteRpc<Methods>(bridge);
      const subscriptions = [
        bridge.onMessage('hello', () => announce()),
        rpc.handle('execute', async ({ db, statements, options }) => {
          const shared = databases.get(db);
          if (!shared?.driver) throw new Error('the database is closed');
          if (options?.transaction) throw new Error('the panel only reads');
          const decoded = statements.map(decodeStatement);
          shared.panelCalls.add(decoded);
          return encodeRows(await shared.driver.execute(decoded));
        }),
        bridge.onMessage('stats', ({ db, message }) =>
          databases.get(db)?.statsListeners.forEach((listener) => listener(message))
        ),
      ];
      announce();
      return () => {
        subscriptions.forEach((subscription) => subscription.remove());
        rpc.close();
        if (client === bridge) client = undefined;
        databases.forEach((shared) => {
          clearTimeout(shared.timer);
          shared.timer = undefined;
          shared.pending.clear();
        });
      };
    },
  };
}
