import type { DevtoolsWrite, StatsMessage, StatsPort } from '@sqlive/core/plugins';

/** Whether the page can write, and why not when it cannot. */
export type WriterState = { ready: boolean; reason: string };

/** A tab that has not answered for this long is taken as closed. */
const GONE_AFTER_MS = 3500;
/** How long a write waits for a tab to be heard of, then for its answer. */
const FIND_TAB_MS = 1500;
const ANSWER_MS = 15_000;

const OFF = 'The app does not take writes from the devtools: devtools({ allowWrites: true }) turns them on.';
const NO_APP = 'No tab of the app answers: open the app, with the devtools() plugin.';

/**
 * Writes the page asks the app to make, through the app's own database: one tab of the app (the
 * `devtools()` plugin with `allowWrites`) makes each, so its live queries, search and computed
 * fields follow. Lives as long as the panel.
 */
export class AppWriter {
  /** Tabs heard from, with whether they take writes. */
  private readonly tabs = new Map<string, { writes: boolean; heardAt: number }>();
  private readonly waiting = new Map<string, { resolve(): void; reject(error: Error): void }>();
  private readonly listeners = new Set<() => void>();
  private readonly unsubscribe: () => void;
  private state: WriterState = { ready: false, reason: NO_APP };
  private next = 0;

  constructor(private readonly port: StatsPort) {
    this.unsubscribe = port.subscribe((message) => this.heard(message));
    port.post({ type: 'ask' });
  }

  get = () => this.state;

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => void this.listeners.delete(listener);
  };

  /** Makes `write` in one tab of the app that takes writes. Rejects with the app's error. */
  async write(write: DevtoolsWrite): Promise<void> {
    const tab = this.writableTab() ?? (await this.findTab());
    const id = `${Date.now().toString(36)}-${++this.next}`;
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiting.delete(id);
        reject(new Error('The app did not answer the write'));
      }, ANSWER_MS);
      this.waiting.set(id, {
        resolve: () => (clearTimeout(timer), resolve()),
        reject: (error) => (clearTimeout(timer), reject(error)),
      });
      this.port.post({ type: 'write', tab, id, ...write });
    });
  }

  stop() {
    this.unsubscribe();
    this.listeners.clear();
    this.waiting.forEach(({ reject }) => reject(new Error('The devtools closed')));
    this.waiting.clear();
  }

  private heard(message: StatsMessage) {
    if (message?.type === 'stats') {
      this.tabs.set(message.tab, { writes: !!message.writes, heardAt: Date.now() });
      this.update();
    } else if (message?.type === 'bye') {
      this.tabs.delete(message.tab);
      this.update();
    } else if (message?.type === 'written') {
      const waiting = this.waiting.get(message.id);
      if (!waiting) return;
      this.waiting.delete(message.id);
      if (message.error === undefined) waiting.resolve();
      else waiting.reject(new Error(message.error));
    }
  }

  private writableTab(): string | undefined {
    const now = Date.now();
    let found: string | undefined;
    for (const [id, tab] of this.tabs) {
      if (now - tab.heardAt > GONE_AFTER_MS) this.tabs.delete(id);
      else if (tab.writes) found ??= id;
    }
    return found;
  }

  private findTab(): Promise<string> {
    this.port.post({ type: 'ask' });
    return new Promise((resolve, reject) => {
      const started = Date.now();
      const timer = setInterval(() => {
        const tab = this.writableTab();
        if (tab) {
          clearInterval(timer);
          resolve(tab);
        } else if (Date.now() - started > FIND_TAB_MS) {
          clearInterval(timer);
          reject(new Error(this.tabs.size ? OFF : NO_APP));
        }
      }, 50);
    });
  }

  private update() {
    const ready = this.writableTab() !== undefined;
    const reason = ready ? '' : this.tabs.size ? OFF : NO_APP;
    if (ready === this.state.ready && reason === this.state.reason) return;
    this.state = { ready, reason };
    this.listeners.forEach((listener) => listener());
  }
}
