import { describe, expect, it } from 'vitest';
import type { StatsMessage, StatsPort } from '@sqlive/core/plugins';
import { AppWriter } from '../src/appWriter';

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

const stats = (tab: string, writes: boolean): StatsMessage => ({
  type: 'stats',
  tab,
  openedAt: 1,
  at: 2,
  stats: {} as never,
  writes,
});

describe('app writer', () => {
  it('writes through a tab that takes writes, and says why it cannot otherwise', async () => {
    const { port, posted, listeners, answer } = fakePort();
    const writer = new AppWriter(port);
    expect(posted).toEqual([{ type: 'ask' }]);
    expect(writer.get()).toMatchObject({ ready: false, reason: expect.stringMatching(/No tab/) });

    let changes = 0;
    writer.subscribe(() => changes++);
    answer(stats('a', false));
    expect(writer.get()).toMatchObject({ ready: false, reason: expect.stringMatching(/allowWrites/) });
    answer(stats('b', true));
    expect(writer.get()).toEqual({ ready: true, reason: '' });
    expect(changes).toBe(2);

    const done = writer.write({ op: 'remove', collection: 'tasks', key: 1 });
    const sent = posted.at(-1) as Extract<StatsMessage, { type: 'write' }>;
    expect(sent).toMatchObject({ type: 'write', tab: 'b', op: 'remove', collection: 'tasks', key: 1 });
    answer({ type: 'written', tab: 'b', id: sent.id });
    await done;

    const failed = writer.write({ op: 'upsert', collection: 'tasks', doc: { id: 1 } });
    const second = posted.at(-1) as Extract<StatsMessage, { type: 'write' }>;
    expect(second.id).not.toBe(sent.id);
    answer({ type: 'written', tab: 'b', id: second.id, error: 'refused' });
    await expect(failed).rejects.toThrow('refused');

    answer({ type: 'bye', tab: 'b' });
    expect(writer.get().ready).toBe(false);
    const waiting = writer.write({ op: 'remove', collection: 'tasks', key: 2 });
    writer.stop();
    await expect(waiting).rejects.toThrow();
    expect(listeners.size).toBe(0);
  });
});
