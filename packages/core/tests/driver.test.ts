import { describe, expect, it } from 'vitest';
import { NodeSqliteDriver } from '../src/node';
import { checkDriver, driverChecks } from '../src/testing';
import type { SqlDriver } from '../src';

const open = async () => new NodeSqliteDriver();

describe('node:sqlite driver keeps the driver contract', () => {
  for (const check of driverChecks) it(check.name, () => check.run(open));
});

describe('checkDriver', () => {
  it('reports a driver that breaks the contract instead of throwing', async () => {
    // Drops a ROLLBACK, as a driver that sent each call to another connection would.
    const broken = async (): Promise<SqlDriver> => {
      const inner = new NodeSqliteDriver();
      return {
        name: 'broken',
        execute: (statements, options) =>
          statements.some((s) => s.sql === 'ROLLBACK') ? Promise.resolve([[]]) : inner.execute(statements, options),
        close: () => inner.close(),
        destroy: () => inner.destroy(),
      };
    };
    const results = await checkDriver(broken);
    expect(results).toHaveLength(driverChecks.length);
    const failed = results.filter((r) => !r.ok);
    expect(failed.map((r) => r.name)).toEqual(['keeps one connection: a BEGIN holds across calls']);
    expect(failed[0].error).toContain('expected [{"n":0}]');
  });
});
