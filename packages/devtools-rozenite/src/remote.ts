import { createRozeniteRpc, isHandlerError } from '@rozenite/plugin-bridge';
import type { RozeniteRpc } from '@rozenite/plugin-bridge';
import type { ExecuteOptions, SharedChanges, SqlDriver, SqlRow, SqlStatement, TableChange } from '@sqlive/core';
import type { StatsMessage, StatsPort } from '@sqlive/core/plugins';
import { decodeRows, encodeStatement } from './protocol';
import type { BridgeClient, DatabaseInfo, Methods } from './protocol';

const listen = <T>(map: Map<string, Set<T>>, id: string, listener: T) => {
  let set = map.get(id);
  if (!set) map.set(id, (set = new Set()));
  set.add(listener);
  return () => void set.delete(listener);
};

/** How often the panel says `hello` again while the app has not answered. */
const HELLO_EVERY_MS = 1000;

/**
 * The panel's end of the bridge: the app's databases, a driver for each that runs its statements
 * in the app, and a stats port for each. Lives as long as the panel.
 */
export class PanelBridge {
  private readonly changeListeners = new Map<string, Set<(changes: TableChange[]) => void>>();
  private readonly statsListeners = new Map<string, Set<(message: StatsMessage) => void>>();
  private readonly subscriptions: { remove(): void }[];
  private readonly rpc: RozeniteRpc<Methods>;
  // No cap on how long a statement runs: while the app keeps answering that it is still running
  // (the RPC's heartbeat), it is. Without an answer for a few seconds, the app is taken as lost.
  private readonly executeCall;
  private helloTimer?: ReturnType<typeof setInterval>;

  constructor(
    private readonly client: BridgeClient,
    onDatabases: (list: DatabaseInfo[]) => void
  ) {
    this.rpc = createRozeniteRpc<Methods>(client);
    this.executeCall = this.rpc.method('execute', { timeoutMs: Infinity });
    this.subscriptions = [
      client.onMessage('databases', ({ list }) => {
        this.stopHello();
        onDatabases(list);
      }),
      client.onMessage('changes', ({ db, changes }) =>
        this.changeListeners.get(db)?.forEach((listener) => listener(changes))
      ),
      client.onMessage('stats', ({ db, message }) =>
        this.statsListeners.get(db)?.forEach((listener) => listener(message))
      ),
    ];
    // Until the app answers: a `hello` sent before the app is attached to this DevTools window
    // (it reattaches when DevTools reloads, a moment after the panel loads) is lost.
    client.send('hello', {});
    this.helloTimer = setInterval(() => client.send('hello', {}), HELLO_EVERY_MS);
  }

  private stopHello() {
    clearInterval(this.helloTimer);
    this.helloTimer = undefined;
  }

  /** Runs `statements` on a database of the app. */
  async execute(db: string, statements: SqlStatement[], options?: ExecuteOptions): Promise<SqlRow[][]> {
    try {
      return decodeRows(await this.executeCall.invoke({ db, statements: statements.map(encodeStatement), options }));
    } catch (err) {
      // The app ran it and it failed (an SQL error): the app's own message. Otherwise the bridge's.
      throw isHandlerError(err) ? new Error(err.remote.message) : err;
    }
  }

  /** A driver for `inspect()` and `mount()`: its statements run in the app, on the database's own driver. */
  driver(info: DatabaseInfo): SqlDriver {
    // The app's commits, as another connection's: the inspector reads again what they changed.
    const shared: SharedChanges = {
      publish: () => undefined,
      subscribe: (listener) => listen(this.changeListeners, info.id, listener),
    };
    return {
      name: `app · ${info.driver}`,
      shared,
      execute: (statements, options) => {
        if (options?.transaction) return Promise.reject(new Error('the panel only reads'));
        return this.execute(info.id, statements, options);
      },
      // The database is the app's: the panel only stops using it.
      close: async () => undefined,
      destroy: () => Promise.reject(new Error('the database is the app’s')),
    };
  }

  /** The stats port of a database: the `devtools()` plugin in the app answers on it. */
  stats(info: DatabaseInfo): StatsPort {
    return {
      post: (message) => this.client.send('stats', { db: info.id, message }),
      subscribe: (listener) => listen(this.statsListeners, info.id, listener),
    };
  }

  /** Stops listening. Calls still waiting fail. */
  close() {
    this.stopHello();
    this.subscriptions.forEach((subscription) => subscription.remove());
    this.rpc.close();
    this.changeListeners.clear();
    this.statsListeners.clear();
  }
}
