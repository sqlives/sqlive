import { describe, expect, it } from 'vitest';
import type { StatementLogEntry, StatsMessage, StatsPort } from '@sqlive/core/plugins';
import { StatementLogStore } from '../src/statementLog';

/** The page's end of a port: what the page posts is kept, `answer` plays the app. */
const fakePort = () => {
  const posted: StatsMessage[] = [];
  const listeners = new Set<(message: StatsMessage) => void>();
  const port: StatsPort = {
    post: (message) => posted.push(message),
    subscribe(listener) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
  };
  return { port, posted, listeners, answer: (message: StatsMessage) => listeners.forEach((l) => l(message)) };
};

const entry = (seq: number, at: number): StatementLogEntry => ({
  seq,
  source: 'read',
  at,
  ms: 1,
  transaction: false,
  statements: [{ sql: 'SELECT 1' }],
});

describe('statement log store', () => {
  it('asks on the port, keeps what the app answers and stops listening', () => {
    const { port, posted, listeners, answer } = fakePort();
    const store = new StatementLogStore(port);
    store.start();
    expect(posted).toEqual([{ type: 'log', after: {} }]);
    expect(listeners.size).toBe(1);

    answer({ type: 'logEntries', tab: 'a', openedAt: 1, entries: [entry(1, 10), entry(2, 20)] });
    // Already had: left out.
    answer({ type: 'logEntries', tab: 'a', openedAt: 1, entries: [entry(2, 20), entry(3, 30)] });
    expect(store.get().calls.map((call) => call.seq)).toEqual([1, 2, 3]);

    store.stop();
    expect(listeners.size).toBe(0);
    store.start();
    // Asks for what comes after the last call it has.
    expect(posted.at(-1)).toEqual({ type: 'log', after: { a: 3 } });
    store.stop();
  });
});
