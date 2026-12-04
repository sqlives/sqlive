import type { ChangeMap, SqlRow, SqlStatement, Stats } from './types';
import type { CompiledQuery } from './query';

export type LiveQueryHost = {
  read(statement: SqlStatement): Promise<SqlRow[]>;
  stats: Stats;
};

export type LiveQueryOptions = {
  throttleMs?: number;
  /**
   * After every answer the live query worked out by itself, run the query anyway and compare.
   * A disagreement is counted in `stats.verifyMismatches`, logged, and the database's answer wins.
   * For tests and the benchmark app — it costs one query per change.
   */
  verify?: boolean;
  /**
   * Rows kept beyond `limit`, unseen. When a row leaves the page, the next one comes from here
   * instead of from a query; the query runs again only once these are used up. Defaults to a
   * quarter of the limit, at least 8.
   */
  buffer?: number;
};

export const liveBufferSize = (limit: number, options: LiveQueryOptions = {}): number =>
  options.buffer === undefined ? Math.max(8, Math.ceil(limit / 4)) : Math.max(0, Math.floor(options.buffer));

type Entry = { raw: string; doc: any };

/**
 * A query whose result is kept current as writes commit.
 *
 * Every committed transaction hands it the final state of each document it touched (see
 * {@link ChangeMap}). Most of the time that is enough to work out the new result without the
 * database — a typical write changes one document X, which only moves X:
 *
 * - X does not match and was not in the result: nothing to do.
 * - X matches: take it out if it was there, insert it at its sorted position, trim to `limit`.
 * - X was in the result and no longer matches, or moved past the last row held: a row from beyond
 *   has to move up, and only the database knows which.
 *
 * To make that last case rare, a limited query holds more rows than it shows (`buffer`). What it
 * holds is always a correct prefix of the full answer, so losing a row just shortens the prefix;
 * the query runs again only when the prefix gets shorter than the page.
 *
 * A re-run is a single indexed `SELECT ... LIMIT`. Changes that arrive while one is in flight are
 * held and applied to its answer afterwards. Applying a document's latest state is idempotent, so
 * it does not matter whether the read already saw that write.
 *
 * Documents that did not change keep their object identity from one emission to the next, so a
 * memoized row component can skip them. Observers must treat what they receive as read-only.
 */
export class LiveQuery {
  /** A prefix of the full answer: up to `compiled.limit` rows, of which `visible` are shown. */
  private result: any[] = [];
  /** Whether `result` is the whole answer, with nothing beyond it. */
  private complete = false;
  private entries = new Map<string, Entry>();
  private running = false;
  private destroyed = false;
  private held: ChangeMap | undefined;
  /** A refresh came in while a run was in flight. */
  private stale = false;
  private emitted: any[] | undefined;
  private throttleTimer: any;
  private lastEmitAt = 0;
  private trailing = false;
  /** Bumped whenever the result is replaced, so a verify can tell its answer went stale. */
  private revision = 0;

  constructor(
    private readonly host: LiveQueryHost,
    private readonly compiled: CompiledQuery,
    private readonly select: SqlStatement,
    private readonly primaryPath: string,
    private readonly observer: (docs: any[]) => void,
    private readonly onError: ((err: any) => void) | undefined,
    private readonly options: LiveQueryOptions = {},
    /** Rows shown. `compiled.limit` is this plus the buffer. */
    private readonly visible: number | undefined = compiled.limit
  ) {}

  start() {
    this.host.stats.liveQueries++;
    this.rerun(false);
  }

  stop() {
    if (this.destroyed) return;
    this.destroyed = true;
    this.host.stats.liveQueries--;
    if (this.throttleTimer) clearTimeout(this.throttleTimer);
  }

  /** Re-runs the query: something changed that no ChangeMap describes. */
  refresh() {
    if (this.destroyed) return;
    // The run in flight may have read before the change: run once more after it.
    if (this.running) this.stale = true;
    else void this.rerun(true);
  }

  onChanges(changes: ChangeMap) {
    if (this.destroyed) return;
    if (this.running) {
      if (!this.held) this.held = new Map();
      const held = this.held;
      changes.forEach((value, key) => held.set(key, value));
      return;
    }
    this.apply(changes);
  }

  /** Works out the new result from `changes`, or falls back to a re-run when it cannot. */
  private apply(changes: ChangeMap) {
    const { match, compare, limit, skip } = this.compiled;
    const pk = this.primaryPath;
    let work: any[] | undefined;
    let needsRerun = false;
    let complete = this.complete;

    changes.forEach((change, key) => {
      if (needsRerun) return;
      const current = work || this.result;
      const index = this.entries.has(key) ? current.findIndex((d) => String(d[pk]) === key) : -1;
      const matches = change !== null && match(change.doc);
      if (index < 0 && !matches) return;
      if (skip) {
        // With an offset, a change before the window shifts every row: nothing to work out locally.
        needsRerun = true;
        return;
      }
      if (!work) work = this.result.slice();
      // Without the row, what is left is still a prefix of the answer, one shorter.
      if (index >= 0) work.splice(index, 1);
      if (!matches) return;
      const doc = change!.doc;
      // First position whose row sorts after the document.
      let lo = 0;
      let hi = work.length;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (compare(work[mid], doc) <= 0) lo = mid + 1;
        else hi = mid;
      }
      // After every row held, with rows beyond them: it is somewhere among those.
      if (!complete && lo >= work.length) return;
      work.splice(lo, 0, doc);
      if (limit !== undefined && work.length > limit) {
        work.length = limit;
        complete = false;
      }
    });

    // Fewer rows than the page shows, and more in the database: time to ask it.
    if (work && !complete && this.visible !== undefined && work.length < this.visible) needsRerun = true;
    if (needsRerun) {
      this.rerun(true);
      return;
    }
    if (!work) return;
    this.host.stats.fastPath++;
    this.complete = complete;
    this.setResult(work, changes);
    this.emit();
    if (this.options.verify) this.verify();
  }

  private setResult(result: any[], changes?: ChangeMap) {
    this.revision++;
    this.result = result;
    const entries = new Map<string, Entry>();
    const pk = this.primaryPath;
    for (const doc of result) {
      const key = String(doc[pk]);
      const changed = changes?.get(key);
      entries.set(key, changed && changed.doc === doc ? changed : this.entries.get(key) || { raw: '', doc });
    }
    this.entries = entries;
  }

  private async rerun(countAsRequery: boolean) {
    if (this.destroyed) return;
    this.running = true;
    const started = performance.now();
    let rows: SqlRow[];
    try {
      rows = await this.host.read(this.select);
    } catch (err) {
      this.running = false;
      this.onError?.(err);
      return;
    }
    if (countAsRequery) {
      this.host.stats.requery++;
      this.host.stats.requeryTotalMs += performance.now() - started;
    }
    if (this.destroyed) return;
    if (this.stale) {
      // Changes held so far are kept, and applied after the run that sees everything.
      this.stale = false;
      void this.rerun(true);
      return;
    }
    this.adoptRows(rows);
    this.running = false;
    const held = this.held;
    this.held = undefined;
    this.emit();
    if (held && held.size) this.apply(held);
  }

  /** Takes a database answer, reusing the object of every row whose stored JSON did not change. */
  private adoptRows(rows: SqlRow[]) {
    const entries = new Map<string, Entry>();
    const result: any[] = new Array(rows.length);
    rows.forEach((row, i) => {
      const key = String(row.k);
      const previous = this.entries.get(key);
      const entry = previous && previous.raw === row.d ? previous : { raw: row.d, doc: this.compiled.parse(row) };
      entries.set(key, entry);
      result[i] = entry.doc;
    });
    this.entries = entries;
    this.result = result;
    this.complete = this.compiled.limit === undefined || rows.length < this.compiled.limit;
    this.revision++;
  }

  private async verify() {
    const revision = this.revision;
    const expected = await this.host.read(this.select);
    if (this.destroyed || this.running || revision !== this.revision) return;
    const got = this.result.map((d) => String(d[this.primaryPath]));
    const all = expected.map((r) => String(r.k));
    // Held rows are a prefix of the answer, and all of it only when nothing lies beyond them.
    const want = this.complete ? all : all.slice(0, got.length);
    if (got.length !== want.length || got.some((k, i) => k !== want[i])) {
      this.host.stats.verifyMismatches++;
      console.warn('[sqlive] live query fast path disagreed with the database', { got, want });
      this.adoptRows(expected);
      this.emit();
    }
  }

  private emit() {
    const throttleMs = this.options.throttleMs;
    if (!throttleMs) {
      this.deliver();
      return;
    }
    const now = Date.now();
    const wait = this.lastEmitAt + throttleMs - now;
    if (wait <= 0 && !this.throttleTimer) {
      this.deliver();
      return;
    }
    this.trailing = true;
    if (!this.throttleTimer) {
      this.throttleTimer = setTimeout(
        () => {
          this.throttleTimer = undefined;
          if (this.trailing) this.deliver();
        },
        Math.max(wait, 0)
      );
    }
  }

  private deliver() {
    this.trailing = false;
    if (this.destroyed) return;
    const held = this.result;
    const result = this.visible !== undefined && held.length > this.visible ? held.slice(0, this.visible) : held;
    const previous = this.emitted;
    if (previous && previous.length === result.length && previous.every((d, i) => d === result[i])) return;
    this.emitted = result;
    this.lastEmitAt = Date.now();
    this.host.stats.emissions++;
    try {
      this.observer(result);
    } catch (err) {
      this.onError?.(err);
    }
  }
}
