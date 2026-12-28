import type { RozeniteDevToolsClient } from '@rozenite/plugin-bridge';
import type { ExecuteOptions, SqlRow, SqlStatement, SqlValue, TableChange } from '@sqlive/core';
import type { StatsMessage } from '@sqlive/core/plugins';

/** The id both sides of the bridge use: the panel in DevTools and the app. */
export const PLUGIN_ID = '@sqlive/devtools-rozenite';

/** A database the app shares, as the panel lists it. */
export type DatabaseInfo = { id: string; title: string; driver: string };

/**
 * The messages either side sends without waiting for an answer. The bridge sends JSON, so blobs
 * travel as {@link WireBytes}: in parameters and in rows, the only places a blob can be (a row's
 * values are SQL values, never objects, so the shape cannot be mistaken for one).
 */
export type Events = {
  /** Panel → app: the panel opened, and wants the databases. */
  hello: Record<string, never>;
  /** App → panel: the databases open now, after `hello` and whenever one opens or closes. */
  databases: { list: DatabaseInfo[] };
  /** Both ways: the `devtools()` plugin's messages for one database (counters, the Log). */
  stats: { db: string; message: StatsMessage };
  /** App → panel: what commits changed, gathered over a short while. */
  changes: { db: string; changes: TableChange[] };
};

/**
 * The calls the panel makes to the app, over the bridge's RPC (`createRozeniteRpc`): the app
 * acknowledges each one and keeps telling the panel it is still running, so a long statement is
 * not taken for a lost app, and a lost app is noticed within seconds.
 */
export type Methods = {
  /** Runs statements on a database's driver: the rows of each. Never a transaction: the panel only reads. */
  execute(params: { db: string; statements: WireStatement[]; options?: ExecuteOptions }): Promise<WireRow[][]>;
};

/** A Rozenite client (`@rozenite/plugin-bridge` 2.0 or later, for its RPC), with this plugin's messages. */
export type BridgeClient = RozeniteDevToolsClient<Events>;

export type WireBytes = { $bytes: string };
export type WireValue = Exclude<SqlValue, Uint8Array> | WireBytes;
export type WireStatement = { sql: string; params?: WireValue[]; batchParams?: WireValue[][] };
export type WireRow = Record<string, WireValue>;

// On the web and in Hermes alike; typed here, as React Native's types have no DOM.
const { btoa, atob } = globalThis as unknown as { btoa(text: string): string; atob(base64: string): string };

const toBase64 = (bytes: Uint8Array) => {
  let text = '';
  // In chunks: one call with every byte as an argument overflows the stack for a large blob.
  for (let i = 0; i < bytes.length; i += 0x8000) text += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(text);
};

const fromBase64 = (base64: string) => {
  const text = atob(base64);
  const bytes = new Uint8Array(text.length);
  for (let i = 0; i < text.length; i++) bytes[i] = text.charCodeAt(i);
  return bytes;
};

export const encodeValue = (value: SqlValue): WireValue =>
  value instanceof Uint8Array ? { $bytes: toBase64(value) } : value;

export const decodeValue = (value: WireValue): SqlValue =>
  value !== null && typeof value === 'object' ? fromBase64(value.$bytes) : value;

export const encodeStatement = ({ sql, params, batchParams }: SqlStatement): WireStatement => {
  const wire: WireStatement = { sql };
  if (params) wire.params = params.map(encodeValue);
  if (batchParams) wire.batchParams = batchParams.map((set) => set.map(encodeValue));
  return wire;
};

export const decodeStatement = ({ sql, params, batchParams }: WireStatement): SqlStatement => {
  const statement: SqlStatement = { sql };
  if (params) statement.params = params.map(decodeValue);
  if (batchParams) statement.batchParams = batchParams.map((set) => set.map(decodeValue));
  return statement;
};

const mapRow = <A, B>(row: Record<string, A>, map: (value: A) => B) => {
  const out: Record<string, B> = {};
  for (const key in row) out[key] = map(row[key]);
  return out;
};

export const encodeRows = (results: SqlRow[][]): WireRow[][] =>
  results.map((rows) => rows.map((row) => mapRow(row, encodeValue)));

export const decodeRows = (results: WireRow[][]): SqlRow[][] =>
  results.map((rows) => rows.map((row) => mapRow(row, decodeValue)));
