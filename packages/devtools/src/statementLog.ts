import type { StatementSource } from 'sqlive';
import type { StatementLogEntry, StatsMessage } from 'sqlive/plugins';

/** A call to the driver with the tab of the app that made it. */
export type LoggedCall = StatementLogEntry & { tab: string };

export type LogFilter = {
  text: string;
  source: StatementSource | 'all';
  /** Calls that took at least this long. */
  minMs: number;
  errorsOnly: boolean;
};

const ASK_EVERY_MS = 500;
/** Calls kept on the page, the oldest dropped first. */
const MAX_CALLS = 5000;

export const emptyFilter: LogFilter = { text: '', source: 'all', minMs: 0, errorsOnly: false };

/**
 * The calls the app's tabs made to their driver, asked for twice a second on the stats channel
 * while the page is open and not paused. Each tab keeps its last calls (`logSize`), so a pause
 * loses nothing it still has. Lives as long as the panel, so switching tabs keeps the log.
 */
export class StatementLogStore {
  private calls: LoggedCall[] = [];
  /** Per tab: the last `seq` the page has, and when the tab's database opened. */
  private readonly tabs = new Map<string, { seq: number; openedAt: number }>();
  private channel?: BroadcastChannel;
  private timer?: ReturnType<typeof setInterval>;
  private readonly listeners = new Set<() => void>();
  private snapshot = { calls: this.calls, paused: false, filter: emptyFilter, tabs: 0 };

  constructor(private readonly channelName: string) {}

  get = () => this.snapshot;

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  /** Starts asking, unless it already does or is paused. */
  start() {
    if (this.channel || this.snapshot.paused) return;
    const channel = new BroadcastChannel(this.channelName);
    channel.onmessage = (event: MessageEvent<StatsMessage>) => {
      const message = event.data;
      if (message?.type === 'logEntries') this.receive(message);
      else if (message?.type === 'bye') this.tabs.delete(message.tab);
    };
    this.channel = channel;
    const ask = () => {
      const after: Record<string, number> = {};
      for (const [tab, { seq }] of this.tabs) after[tab] = seq;
      channel.postMessage({ type: 'log', after } satisfies StatsMessage);
    };
    ask();
    this.timer = setInterval(ask, ASK_EVERY_MS);
  }

  stop() {
    clearInterval(this.timer);
    this.timer = undefined;
    this.channel?.close();
    this.channel = undefined;
  }

  setPaused(paused: boolean) {
    this.update({ paused });
    if (paused) this.stop();
    else this.start();
  }

  setFilter(filter: Partial<LogFilter>) {
    this.update({ filter: { ...this.snapshot.filter, ...filter } });
  }

  clear() {
    this.calls = [];
    this.update({ calls: this.calls });
  }

  private receive(message: Extract<StatsMessage, { type: 'logEntries' }>) {
    const known = this.tabs.get(message.tab);
    // A tab whose database opened again counts its calls from 1 again.
    const after = known && known.openedAt === message.openedAt ? known.seq : 0;
    const fresh = message.entries.filter((entry) => entry.seq > after);
    if (!fresh.length) return;
    this.tabs.set(message.tab, { seq: fresh[fresh.length - 1].seq, openedAt: message.openedAt });
    let calls = this.calls.concat(fresh.map((entry) => ({ ...entry, tab: message.tab })));
    // Several tabs answer apart: kept in the order the calls were made.
    if (this.tabs.size > 1) calls.sort((a, b) => a.at - b.at);
    if (calls.length > MAX_CALLS) calls = calls.slice(calls.length - MAX_CALLS);
    this.calls = calls;
    this.update({ calls, tabs: this.tabs.size });
  }

  private update(change: Partial<typeof this.snapshot>) {
    this.snapshot = { ...this.snapshot, ...change };
    this.listeners.forEach((listener) => listener());
  }
}
