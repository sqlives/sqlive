import { afterEach, describe, expect, it, vi } from 'vitest';

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
});

describe('production build', () => {
  it('gives a plugin that does nothing, without afterCommit', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    const { sqliveDevtools } = await import('../react-native');
    const plugin = sqliveDevtools().plugin({ title: 'Tasks' });
    // With afterCommit, collections would work out every change even with no live query.
    expect(plugin).toEqual({ name: 'devtools-rozenite' });
  });

  it('gives the real plugin while developing', async () => {
    vi.stubEnv('NODE_ENV', 'development');
    const { sqliveDevtools } = await import('../react-native');
    const plugin = sqliveDevtools().plugin();
    expect(typeof plugin.afterCommit).toBe('function');
    expect(typeof plugin.onQuery).toBe('function');
  });
});
