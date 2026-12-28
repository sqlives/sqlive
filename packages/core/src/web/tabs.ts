import type { ExecuteOptions, SharedChanges, SqlDriver, SqlRow, SqlStatement, TableChange } from '../types';
import { SqliveError } from '../types';
import type { TabMessage, WorkerOpenOptions, WorkerOpenResult, WorkerRequest, WorkerResponse } from './protocol';
import { workerError } from './protocol';

export type TabsDriverOptions = WorkerOpenOptions & {
  /** Starts a worker whose file imports `@sqlive/core/web/worker`. Called in the tab that holds the database. */
  createWorker: () => Worker;
  /** Name the tabs meet under. Default: `sqlive:<vfsName>:<fileName>`. */
  channel?: string;
};

export type TabRole = 'leader' | 'follower';

type Call = {
  id: number;
  request: { type: 'execute'; statements: SqlStatement[]; options?: ExecuteOptions } | { type: 'close' };
  resolve: (value: any) => void;
  reject: (err: unknown) => void;
  /** The tab whose worker it went to; unset while it waits for one. */
  sentTo?: string;
};

/** Where calls go: this tab's own worker, or the channel to the worker of the tab holding the database. */
type Link = { leader: string; post: (message: WorkerRequest) => void };

/**
 * The web driver for an app that may be open in several tabs. The OPFS pool takes one connection
 * per origin, so one tab, the leader, holds the database in its worker; the other tabs send their
 * calls to that worker over a BroadcastChannel. Which tab leads is a Web Lock: when the leader closes,
 * the next tab in line opens the database and the others move to it.
 *
 * Each commit is announced to the other tabs (`shared`), so a live query in one tab follows the
 * writes of every tab.
 *
 * A write a tab had sent to a leader that went away is rejected: it may or may not have committed.
 * Reads in flight are sent again to the next leader.
 */
export class TabsSqlDriver implements SqlDriver {
  readonly shared: SharedChanges;
  readonly tab: string;
  info?: WorkerOpenResult;
  /** Time spent inside the worker for the last execute, without the message round trip. */
  lastWorkerMs = 0;
  role: TabRole = 'follower';
  /** Called when this tab becomes the leader. */
  onRoleChange?: (role: TabRole) => void;

  /** The name the tabs meet under; other channels of this database start with it. */
  readonly channel: string;
  private readonly control: BroadcastChannel;
  private readonly changes: BroadcastChannel;
  private readonly tabChannel: BroadcastChannel;
  private readonly calls = new Map<number, Call>();
  private nextId = 1;
  private link?: Link;
  private worker?: Worker;
  private releaseLock?: () => void;
  private readonly abortLock = new AbortController();
  private closed = false;
  private readyOnce?: () => void;
  private failOpen?: (err: unknown) => void;
  /** This tab took over and could not open the database: the next call tries again. */
  private needsElection = false;

  private constructor(private readonly options: TabsDriverOptions) {
    this.tab = typeof crypto?.randomUUID === 'function' ? crypto.randomUUID() : `${Date.now()}-${Math.random()}`;
    this.channel = options.channel || `sqlive:${options.vfsName || 'sqlive'}:${options.fileName}`;
    this.control = new BroadcastChannel(this.channel);
    this.changes = new BroadcastChannel(`${this.channel}:changes`);
    this.tabChannel = new BroadcastChannel(`${this.channel}:tab:${this.tab}`);
    this.control.onmessage = (event: MessageEvent<TabMessage>) => {
      const message = event.data;
      // A new leader: whatever this tab was connected to is gone.
      if (message?.type === 'leader' && message.tab !== this.tab && this.role === 'follower') this.connect();
    };
    this.tabChannel.onmessage = (event: MessageEvent<TabMessage | WorkerResponse>) => {
      const message = event.data as any;
      if (message?.type === 'ready')
        this.adopt({ leader: message.leader, post: (m) => this.tabChannel.postMessage(m) }, message.info);
      else if (message && 'ok' in message) this.settle(message);
    };
    const listeners = new Set<(changes: TableChange[]) => void>();
    this.changes.onmessage = (event: MessageEvent<{ from: string; changes: TableChange[] }>) => {
      if (event.data?.from !== this.tab) listeners.forEach((listener) => listener(event.data.changes));
    };
    this.shared = {
      publish: (changes) => this.changes.postMessage({ from: this.tab, changes }),
      subscribe: (listener) => {
        listeners.add(listener);
        return () => void listeners.delete(listener);
      },
    };
  }

  /** Whether this browser has what the driver needs: Web Locks and BroadcastChannel. */
  static supported(): boolean {
    return typeof BroadcastChannel !== 'undefined' && typeof navigator !== 'undefined' && !!navigator.locks;
  }

  /** Resolves once this tab can run calls: as the leader, or connected to one. */
  static async open(options: TabsDriverOptions): Promise<TabsSqlDriver> {
    const driver = new TabsSqlDriver(options);
    try {
      await driver.start();
    } catch (err) {
      driver.shutdown();
      throw err;
    }
    return driver;
  }

  get name(): string {
    return `wasm:${this.info?.vfs || 'unknown'}${this.role === 'follower' ? ' (via another tab)' : ''}`;
  }

  private start(): Promise<void> {
    const ready = new Promise<void>((resolve, reject) => {
      this.readyOnce = resolve;
      this.failOpen = reject;
    });
    this.elect();
    return ready;
  }

  /** Queues this tab to lead, and connects it to the tab that leads now, if any. */
  private elect() {
    this.needsElection = false;
    // Held for as long as this tab leads; queued behind the leader otherwise, to take over from it.
    navigator.locks
      .request(this.channel, { signal: this.abortLock.signal }, () => {
        if (this.closed) return undefined;
        return new Promise<void>((release) => {
          this.releaseLock = release;
          void this.lead();
        });
      })
      .catch((err) => {
        if (err?.name !== 'AbortError') this.failOpen?.(err);
      });
    // Answered at once when a leader is there; otherwise its announcement brings this tab back.
    this.connect();
  }

  private connect() {
    this.control.postMessage({ type: 'connect', tab: this.tab } satisfies TabMessage);
  }

  /** Opens the database in a worker of this tab and starts answering the other tabs. */
  private async lead() {
    this.role = 'leader';
    this.link = undefined;
    const worker = this.options.createWorker();
    this.worker = worker;
    // Gives the OPFS access handles back as the page goes away, so the next leader opens at once.
    if (typeof addEventListener === 'function') addEventListener('pagehide', () => worker.terminate());
    const opening = new Promise<WorkerOpenResult>((resolve, reject) => {
      worker.onmessage = (event: MessageEvent<WorkerResponse>) => {
        const response = event.data;
        if (response.id !== 0) return this.settle(response);
        if (response.ok) resolve(response.result as WorkerOpenResult);
        else reject(workerError(response.error));
      };
      worker.onerror = (event: ErrorEvent) => reject(new Error(`sqlite worker failed: ${event.message}`));
    });
    const { fileName, persistent, vfsName, memoryFallback, lockWaitMs, pageSize } = this.options;
    worker.postMessage({
      id: 0,
      type: 'open',
      options: {
        fileName,
        persistent,
        vfsName,
        memoryFallback,
        lockWaitMs,
        pageSize,
        serve: { channel: this.channel, tab: this.tab },
      },
    } satisfies WorkerRequest);
    try {
      const info = await opening;
      this.adopt({ leader: this.tab, post: (m) => worker.postMessage(m) }, info);
      this.control.postMessage({ type: 'leader', tab: this.tab } satisfies TabMessage);
      this.onRoleChange?.('leader');
    } catch (err) {
      worker.terminate();
      this.worker = undefined;
      // Another tab may lead: this one follows it, or tries again on its next call.
      this.role = 'follower';
      this.needsElection = true;
      this.releaseLock?.();
      this.releaseLock = undefined;
      this.failOpen?.(err);
      this.calls.forEach((call) => call.reject(err));
      this.calls.clear();
    }
  }

  /** Sends calls to `link` from now on: those that waited, and reads lost with a previous leader. */
  private adopt(link: Link, info: WorkerOpenResult) {
    if (this.closed) return;
    // Another `ready` from the leader already in use: a repeated connect.
    if (this.link && this.link.leader === link.leader) return;
    if (link.leader !== this.tab && this.role === 'leader') return;
    this.link = link;
    this.info = info;
    if (this.needsElection) this.elect();
    for (const call of [...this.calls.values()].sort((a, b) => a.id - b.id)) {
      if (call.sentTo && call.sentTo !== link.leader) {
        if (call.request.type === 'execute' && call.request.options?.transaction) {
          this.calls.delete(call.id);
          call.reject(
            new SqliveError(
              'the tab holding the database closed while this write was in flight; it may not have committed'
            )
          );
          continue;
        }
      }
      if (call.sentTo === link.leader) continue;
      call.sentTo = link.leader;
      link.post({ ...call.request, id: call.id });
    }
    this.readyOnce?.();
    this.readyOnce = undefined;
  }

  private settle(response: WorkerResponse) {
    const call = this.calls.get(response.id);
    if (!call) return;
    this.calls.delete(response.id);
    if (response.ok) {
      if (response.workerMs !== undefined) this.lastWorkerMs = response.workerMs;
      call.resolve(response.result);
    } else {
      call.reject(workerError(response.error));
    }
  }

  private call<T>(request: Call['request']): Promise<T> {
    if (this.closed) return Promise.reject(new SqliveError('the database is closed'));
    return new Promise<T>((resolve, reject) => {
      const call: Call = { id: this.nextId++, request, resolve, reject };
      this.calls.set(call.id, call);
      if (this.link) {
        call.sentTo = this.link.leader;
        this.link.post({ ...request, id: call.id });
      } else if (this.needsElection) this.elect();
    });
  }

  execute(statements: SqlStatement[], options?: ExecuteOptions): Promise<SqlRow[][]> {
    return this.call({ type: 'execute', statements, options });
  }

  async close(): Promise<void> {
    if (this.closed) return;
    // The leader's worker closes the database; a follower's tells it this tab is done.
    if (this.link) await this.call({ type: 'close' }).catch(() => undefined);
    this.shutdown();
  }

  async destroy(): Promise<void> {
    if (this.role !== 'leader' || !this.worker) {
      throw new SqliveError('only the tab holding the database can destroy it');
    }
    const worker = this.worker;
    await new Promise<void>((resolve, reject) => {
      const id = this.nextId++;
      this.calls.set(id, { id, request: { type: 'close' }, resolve, reject, sentTo: this.tab });
      worker.postMessage({ id, type: 'destroy' } satisfies WorkerRequest);
    });
    this.shutdown();
  }

  private shutdown() {
    this.closed = true;
    this.worker?.terminate();
    this.worker = undefined;
    this.link = undefined;
    this.abortLock.abort();
    this.releaseLock?.();
    this.control.close();
    this.changes.close();
    this.tabChannel.close();
    this.calls.forEach((call) => call.reject(new SqliveError('the database is closed')));
    this.calls.clear();
  }
}
