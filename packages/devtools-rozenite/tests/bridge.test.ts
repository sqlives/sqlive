import { afterEach, describe, expect, it, vi } from 'vitest';
import { createDatabase, defineCollection, t } from '@sqlive/core';
import type { Database, SqlDriver } from '@sqlive/core';
import { NodeSqliteDriver } from '@sqlive/core/node';
import { inspect } from '@sqlive/core/plugins';
import type { StatsMessage } from '@sqlive/core/plugins';
import { sqliveDevtools } from '../src/link';
import { decodeValue, encodeValue } from '../src/protocol';
import type { BridgeClient, DatabaseInfo } from '../src/protocol';
import { PanelBridge } from '../src/remote';

/**
 * Two ends of one bridge, as Rozenite's: each end hears only what the other sends, later and
 * through JSON, as the real bridge does. The RPC's frames ride on it as one more message type.
 */
const fakeBridge = () => {
  type Listeners = Map<string, Set<(payload: any) => void>>;
  const ends: [Listeners, Listeners] = [new Map(), new Map()];
  // Detached: what either end sends is lost, as while DevTools reloads.
  let attached = true;
  const end = (mine: 0 | 1) =>
    ({
      send(type: string, payload: unknown) {
        if (!attached) return;
        const json = JSON.stringify(payload);
        setTimeout(() => ends[1 - mine].get(type)?.forEach((listener) => listener(JSON.parse(json))));
      },
      onMessage(type: string, listener: (payload: any) => void) {
        let set = ends[mine].get(type);
        if (!set) ends[mine].set(type, (set = new Set()));
        set.add(listener);
        return { remove: () => void set.delete(listener) };
      },
      close: () => ends[mine].clear(),
    }) as BridgeClient;
  return { app: end(0), panel: end(1), attach: (value: boolean) => (attached = value) };
};

const tasks = defineCollection({
  fields: { id: t.int(), project: t.string(), title: t.string() },
  primaryKey: 'id',
  indexes: [['project']],
});

const until = async <T>(read: () => T | undefined, what: string, ms = 1000): Promise<T> => {
  for (let i = 0; i < ms / 5; i++) {
    const value = read();
    if (value !== undefined) return value;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(`timed out waiting for ${what}`);
};

const cleanup: (() => unknown)[] = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn();
});

const setup = async (driver: SqlDriver = new NodeSqliteDriver()) => {
  const link = sqliveDevtools();
  const db: Database<any> = await createDatabase({
    driver,
    collections: { tasks },
    plugins: [link.plugin({ title: 'Tasks', onWarning: () => undefined })],
  });
  cleanup.push(() => db.close());
  await db.collection('tasks').bulkUpsert([
    { id: 1, project: 'web', title: 'Fix login' },
    { id: 2, project: 'app', title: 'Ship release' },
  ]);
  const { app, panel } = fakeBridge();
  const disconnect = link.connect(app);
  cleanup.push(disconnect);
  let list: DatabaseInfo[] | undefined;
  const bridge = new PanelBridge(panel, (next) => (list = next));
  cleanup.push(() => bridge.close());
  const [info] = await until(() => (list?.length ? list : undefined), 'the databases');
  return { db, bridge, info, lists: () => list, disconnect };
};

describe('rozenite bridge', () => {
  it('lists the databases the app shares', async () => {
    const { info } = await setup();
    expect(info).toEqual({ id: '1', title: 'Tasks', driver: expect.stringContaining('node') });
  });

  it('finds the app when the panel opens before the app is attached', async () => {
    const link = sqliveDevtools();
    const db = await createDatabase({
      driver: new NodeSqliteDriver(),
      collections: { tasks },
      plugins: [link.plugin()],
    });
    cleanup.push(() => db.close());
    const { app, panel, attach } = fakeBridge();
    cleanup.push(link.connect(app));
    await new Promise((resolve) => setTimeout(resolve, 20));
    // The panel's first `hello` reaches no one, as when DevTools reloads.
    attach(false);
    let list: DatabaseInfo[] | undefined;
    const bridge = new PanelBridge(panel, (next) => (list = next));
    cleanup.push(() => bridge.close());
    await new Promise((resolve) => setTimeout(resolve, 50));
    attach(true);
    const found = await until(() => list, 'the databases', 1500);
    expect(found.map((info) => info.title)).toEqual(['Database 1']);
  });

  it('lets the inspector read the app database through the bridge', async () => {
    const { bridge, info } = await setup();
    const inspector = await inspect(bridge.driver(info));
    cleanup.push(() => inspector.close());
    expect(inspector.collectionList.map((c) => c.name)).toEqual(['tasks']);
    const found = await inspector.collection('tasks').find({ selector: { project: 'web' } });
    expect(found.map((doc: any) => doc.title)).toEqual(['Fix login']);
    const result = await inspector.sql("SELECT (SELECT count(*) FROM tasks) AS n, x'0102ff' AS b");
    expect(result.rows[0].n).toBe(2);
    expect(result.rows[0].b).toEqual(new Uint8Array([1, 2, 255]));
    await expect(inspector.sql('DELETE FROM tasks')).rejects.toThrow(/only reads/);
  });

  it('refuses a transaction and reports SQL errors', async () => {
    const { bridge, info } = await setup();
    const driver = bridge.driver(info);
    await expect(driver.execute([{ sql: 'SELECT 1' }], { transaction: true })).rejects.toThrow(/only reads/);
    await expect(driver.execute([{ sql: 'SELECT * FROM missing' }])).rejects.toThrow(/missing/);
  });

  it('tells the inspector what the app commits', async () => {
    const { db, bridge, info } = await setup();
    const inspector = await inspect(bridge.driver(info));
    cleanup.push(() => inspector.close());
    const changed: string[][] = [];
    inspector.onChange((tables) => changed.push(tables));
    await db.collection('tasks').upsert({ id: 3, project: 'web', title: 'New task' });
    await db.collection('tasks').upsert({ id: 4, project: 'web', title: 'Another' });
    // Both commits in one message.
    await until(() => (changed.length ? changed : undefined), 'the change');
    expect(changed).toEqual([['tasks']]);
  });

  it('answers the counters and the log, without the panel’s own calls', async () => {
    const { db, bridge, info } = await setup();
    const port = bridge.stats(info);
    const heard: StatsMessage[] = [];
    port.subscribe((message) => heard.push(message));
    const inspector = await inspect(bridge.driver(info));
    cleanup.push(() => inspector.close());
    await inspector.sql('SELECT 42 AS answer');
    await db.collection('tasks').count();

    port.post({ type: 'ask' });
    const stats = await until(() => heard.find((m) => m.type === 'stats'), 'the counters');
    expect(stats.type === 'stats' && stats.stats.writeOps).toBe(1);

    port.post({ type: 'log', after: {} });
    const log = await until(() => heard.find((m) => m.type === 'logEntries'), 'the log');
    if (log.type !== 'logEntries') throw new Error('not a log');
    const sql = log.entries.flatMap((entry) => entry.statements.map((s) => s.sql));
    expect(sql.some((text) => /count\(\*\)/i.test(text))).toBe(true);
    expect(sql.some((text) => text.includes('42'))).toBe(false);
  });

  it('drops a database the app closes', async () => {
    const { db, lists } = await setup();
    await db.close();
    await until(() => (lists()?.length === 0 ? true : undefined), 'the empty list');
  });

  it('waits for a long statement while the app says it still runs', async () => {
    // A driver whose statements marked `slow` take 40 s: longer than any fixed timeout would allow.
    class SlowDriver extends NodeSqliteDriver {
      override execute(...args: Parameters<SqlDriver['execute']>) {
        const slow = args[0].some((statement) => statement.sql.includes('slow'));
        const run = () => super.execute(...args);
        return slow ? new Promise<void>((resolve) => setTimeout(resolve, 40_000)).then(run) : run();
      }
    }
    const { bridge, info } = await setup(new SlowDriver());
    vi.useFakeTimers();
    cleanup.push(() => vi.useRealTimers());
    const call = bridge.execute(info.id, [{ sql: "SELECT 'slow' AS speed" }]);
    await vi.advanceTimersByTimeAsync(41_000);
    expect(await call).toEqual([[{ speed: 'slow' }]]);
  });

  it('gives up within seconds on an app that stopped answering', async () => {
    const { bridge, info, disconnect } = await setup();
    vi.useFakeTimers();
    cleanup.push(() => vi.useRealTimers());
    disconnect();
    const call = bridge.execute(info.id, [{ sql: 'SELECT 1' }]);
    const failed = expect(call).rejects.toMatchObject({ kind: 'protocol', code: 'ACK_TIMEOUT' });
    // The ack window, and one retry.
    await vi.advanceTimersByTimeAsync(11_000);
    await failed;
  });

  it('round-trips blobs', () => {
    const bytes = new Uint8Array(70_000).map((_, i) => i % 256);
    expect(decodeValue(JSON.parse(JSON.stringify(encodeValue(bytes))))).toEqual(bytes);
    expect(decodeValue(encodeValue('text'))).toBe('text');
    expect(decodeValue(encodeValue(null))).toBe(null);
  });
});
