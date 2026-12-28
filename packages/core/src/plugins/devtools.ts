import { planLines, planWarnings } from '../explain';
import type { Database } from '../database';
import type { Plugin, QueryEvent, StatementEvent, StatementSource } from '../plugin';
import type { SqlDriver, SqlStatement, SqlValue, Stats } from '../types';

/** A query whose plan has steps that grow with the table. */
export type QueryReport = QueryEvent & { plan: string[]; warnings: string[] };

export type DevtoolsOptions = {
  /** Called once per distinct statement whose plan has warnings. Default: `console.warn`. */
  onWarning?: (report: QueryReport) => void;
  /** Distinct statements remembered, so each is explained once. Default 500. */
  maxStatements?: number;
  /**
   * Answer the devtools page with this database's counters (`db.stats`) when it asks, so it can
   * show live queries, writes and reads. On the web with the multi-tab driver, or anywhere with
   * `statsPort`. Default true.
   */
  shareStats?: boolean;
  /**
   * Where the devtools page asks, when it is not a tab on the same origin: a bridge to a debugger,
   * say. Default: a `BroadcastChannel` named after the driver's channel, on the web with the
   * multi-tab driver. The plugin only listens to the port it is given; closing it is the caller's.
   */
  statsPort?: StatsPort;
  /**
   * Keep the last statements the database ran, every call to the driver, for the devtools page's
   * Log tab. Only with `shareStats`. Default true.
   */
  logStatements?: boolean;
  /** Calls to the driver kept for the Log tab. Default 1000. */
  logSize?: number;
  /**
   * Let the devtools page edit and delete documents. Its writes go through this database, as the
   * app's own do: computed fields, search, `beforeCommit` and live queries all see them. Only with
   * `shareStats`. Default false.
   */
  allowWrites?: boolean;
};

/** A write the devtools page asks a tab of the app to make, through its database. */
export type DevtoolsWrite =
  | { op: 'upsert'; collection: string; doc: Record<string, unknown> }
  | { op: 'remove'; collection: string; key: string | number };

/** A statement as the Log tab gets it: a bulk statement keeps its first parameter sets, and how many it ran. */
export type LoggedStatement = SqlStatement & { runs?: number };

/**
 * One call to the driver, as the Log tab gets it. Long strings and blobs in the parameters are
 * cut, and a call with many statements keeps its first ones, so a bulk write stays small.
 */
export type StatementLogEntry = {
  /** Counts the tab's calls from 1. */
  seq: number;
  source: StatementSource;
  at: number;
  ms: number;
  transaction: boolean;
  statements: LoggedStatement[];
  /** Statements left out of `statements`. */
  more?: number;
  rows?: number[];
  error?: string;
};

/** What a tab of the app answers on {@link statsChannelName} when the devtools page asks. */
export type StatsMessage =
  | { type: 'ask' }
  /** `writes`: the tab takes `write` messages (`allowWrites`). */
  | { type: 'stats'; tab: string; openedAt: number; at: number; stats: Stats; writes?: boolean }
  | { type: 'bye'; tab: string }
  /** The page asks each tab for the calls after the last `seq` it has of it (`after[tab]`). */
  | { type: 'log'; after: Record<string, number> }
  /** A tab's calls the page did not have yet. Sent only when there are some. */
  | { type: 'logEntries'; tab: string; openedAt: number; entries: StatementLogEntry[] }
  /** The page asks one tab (`tab`) to write; it answers with `written` and the same `id`. */
  | ({ type: 'write'; tab: string; id: string } & DevtoolsWrite)
  /** How a `write` went: `error` when it failed. */
  | { type: 'written'; tab: string; id: string; error?: string };

const MAX_STATEMENTS = 50;
const MAX_PARAMS = 50;
const MAX_STRING = 300;
const MAX_SQL = 20_000;
const MAX_RUNS = 5;

const clipString = (text: string, max: number) =>
  text.length > max ? `${text.slice(0, max)}… (${text.length.toLocaleString()} chars)` : text;
const clipValue = (value: unknown) =>
  typeof value === 'string'
    ? clipString(value, MAX_STRING)
    : value instanceof Uint8Array
      ? `<${value.byteLength.toLocaleString()} bytes>`
      : value;

/** What the Log tab gets of one call: small enough to send often. */
const logEntry = (seq: number, event: StatementEvent): StatementLogEntry => {
  const clipParams = (params: readonly unknown[]) => {
    const clipped = params.slice(0, MAX_PARAMS).map(clipValue) as SqlValue[];
    if (params.length > MAX_PARAMS) clipped.push(`… ${params.length - MAX_PARAMS} more`);
    return clipped;
  };
  const statements = event.statements.slice(0, MAX_STATEMENTS).map(({ sql, params, batchParams }) => {
    const statement: LoggedStatement = { sql: clipString(sql, MAX_SQL) };
    if (params?.length) statement.params = clipParams(params);
    if (batchParams) {
      statement.batchParams = batchParams.slice(0, MAX_RUNS).map(clipParams);
      statement.runs = batchParams.length;
    }
    return statement;
  });
  const entry: StatementLogEntry = {
    seq,
    source: event.source,
    at: event.at,
    ms: event.ms,
    transaction: event.transaction,
    statements,
  };
  if (event.statements.length > MAX_STATEMENTS) entry.more = event.statements.length - MAX_STATEMENTS;
  if (event.rows) entry.rows = event.rows.slice(0, MAX_STATEMENTS);
  if (event.error !== undefined) entry.error = String((event.error as Error)?.message ?? event.error);
  return entry;
};

/** The channel the devtools page asks for counters on, from the driver's `channel`. */
export const statsChannelName = (driverChannel: string) => `${driverChannel}:stats`;

/**
 * How the devtools page and the app exchange {@link StatsMessage}s. Neither side hears its own
 * messages, only the other side's.
 */
export type StatsPort = {
  post(message: StatsMessage): void;
  /** Returns the unsubscribe. */
  subscribe(listener: (message: StatsMessage) => void): () => void;
};

/** What this file uses of `BroadcastChannel`: typed here, as the plugin also runs where the DOM's types are not (React Native). */
type Channel = {
  postMessage(message: unknown): void;
  onmessage: ((event: { data: StatsMessage }) => void) | null;
  close(): void;
};
const Broadcast = (globalThis as unknown as { BroadcastChannel?: new (name: string) => Channel }).BroadcastChannel;

/** A {@link StatsPort} over a `BroadcastChannel`, plus `close()` for the channel. */
export const broadcastStatsPort = (name: string): StatsPort & { close(): void } => {
  if (!Broadcast) throw new Error('broadcastStatsPort: no BroadcastChannel here');
  const channel = new Broadcast(name);
  const listeners = new Set<(message: StatsMessage) => void>();
  channel.onmessage = (event) => listeners.forEach((listener) => listener(event.data));
  return {
    post: (message) => channel.postMessage(message),
    subscribe(listener) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    close() {
      listeners.clear();
      channel.close();
    },
  };
};

/** The last calls to the driver, oldest first. */
class StatementLog {
  private readonly entries: StatementLogEntry[] = [];
  private seq = 0;
  constructor(private readonly size: number) {}
  add(event: StatementEvent) {
    this.entries.push(logEntry(++this.seq, event));
    if (this.entries.length > this.size) this.entries.splice(0, this.entries.length - this.size);
  }
  after(seq: number): StatementLogEntry[] {
    const first = this.entries.findIndex((entry) => entry.seq > seq);
    return first < 0 ? [] : this.entries.slice(first);
  }
}

/**
 * Answers every `ask` with a copy of the counters, and every `log` with the calls the page does
 * not have. Nothing is sent until a devtools page asks, so an app with no page open pays one idle
 * listener, and with `log`, a copy of each call's statements kept.
 */
const shareStats = (
  port: StatsPort,
  stats: Readonly<Stats>,
  log: StatementLog | undefined,
  database: Database<any> | undefined
) => {
  const tab = Math.random().toString(36).slice(2);
  const openedAt = Date.now();
  const writes = !!database;
  const unsubscribe = port.subscribe((message) => {
    if (message?.type === 'ask') {
      port.post({ type: 'stats', tab, openedAt, at: Date.now(), stats: { ...stats }, writes });
    } else if (message?.type === 'write' && message.tab === tab) {
      const { id } = message;
      write(database, message).then(
        () => port.post({ type: 'written', tab, id }),
        (err) => port.post({ type: 'written', tab, id, error: String(err?.message ?? err) })
      );
    } else if (message?.type === 'log' && log) {
      const entries = log.after(message.after?.[tab] ?? 0);
      if (entries.length) port.post({ type: 'logEntries', tab, openedAt, entries });
    }
  });
  return () => {
    port.post({ type: 'bye', tab });
    unsubscribe();
  };
};

/** Makes one of the page's writes through the app's database. */
const write = async (database: Database<any> | undefined, request: DevtoolsWrite) => {
  if (!database) throw new Error('writes are off: devtools({ allowWrites: true }) turns them on');
  if (!database.hasCollection(request.collection)) throw new Error(`unknown collection ${request.collection}`);
  const collection = database.collection(request.collection);
  if (request.op === 'upsert') await collection.upsert(request.doc);
  else if (request.op === 'remove') await collection.remove(request.key);
  else throw new Error(`unknown write ${(request as { op: unknown }).op}`);
};

/** The port of the multi-tab driver on the web: a channel named after the driver's, closed with the database. */
const webStatsPort = (driver: SqlDriver) => {
  const channelName = (driver as { channel?: unknown }).channel;
  if (typeof channelName !== 'string' || !Broadcast) return undefined;
  return broadcastStatsPort(statsChannelName(channelName));
};

/**
 * Checks the plan of every query the collections compile, while developing.
 *
 * Each distinct statement is explained once (`EXPLAIN QUERY PLAN`, off the query's own path) and
 * reported when SQLite would scan a whole table or sort every match to answer it: the two usual
 * reasons a list that was quick with test data gets slow with real data. The fix is nearly always
 * an index; the warning says which step needs one.
 *
 * Not for production: explaining costs a round trip per new statement.
 */
export const devtools = (options: DevtoolsOptions = {}): Plugin => {
  const max = options.maxStatements ?? 500;
  const onWarning =
    options.onWarning ||
    ((report: QueryReport) =>
      console.warn(
        `[SQLive] ${report.collection} ${report.kind}: ${report.warnings.join('; ')}\n  ${report.statement.sql}`
      ));
  const seen = new Set<string>();
  let driver: SqlDriver | undefined;
  let stopSharing: (() => void) | undefined;
  let log: StatementLog | undefined;
  // The plugin's own EXPLAINs, left out of the log.
  const explaining = new WeakSet<readonly SqlStatement[]>();

  return {
    name: 'devtools',
    onOpen(context) {
      driver = context.driver;
      if (options.shareStats ?? true) {
        const owned = options.statsPort ? undefined : webStatsPort(context.driver);
        const port = options.statsPort ?? owned;
        if (port) {
          log = (options.logStatements ?? true) ? new StatementLog(Math.max(1, options.logSize ?? 1000)) : undefined;
          const stop = shareStats(port, context.stats, log, options.allowWrites ? context.database : undefined);
          stopSharing = () => {
            stop();
            owned?.close();
          };
        }
      }
    },
    onClose() {
      stopSharing?.();
      stopSharing = undefined;
      log = undefined;
    },
    onStatement(event) {
      if (log && !explaining.has(event.statements)) log.add(event);
    },
    onQuery(event) {
      const key = `${event.collection}\n${event.statement.sql}`;
      if (!driver || seen.has(key)) return;
      if (seen.size >= max) seen.delete(seen.values().next().value!);
      seen.add(key);
      const { sql, params } = event.statement;
      const statements = [{ sql: `EXPLAIN QUERY PLAN ${sql}`, params }];
      explaining.add(statements);
      driver
        .execute(statements)
        .then(([rows]) => {
          const lines = planLines(rows);
          // A planned page merges its branches' pages at the top; that sort is expected.
          const warnings = planWarnings(lines, !!event.driver);
          if (!warnings.length) return;
          onWarning({
            ...event,
            plan: lines.map(({ depth, detail }) => `${'  '.repeat(depth)}${detail}`),
            warnings,
          });
        })
        .catch(() => undefined);
    },
  };
};
