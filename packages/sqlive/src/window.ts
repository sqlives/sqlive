import type { Live, LiveOptions, PopulateOptions } from './collection';
import type { LiveQueryOptions } from './liveQuery';
import { SqliveQueryError } from './types';
import type { Query } from './types';

/**
 * - `grow`: one live query from the top whose limit grows as the list scrolls. Simple, but page N
 *   costs N pages of rows, in the query and in the live result.
 * - `range`: the live query covers only the pages on screen, starting at the cursor of the row
 *   before them, so page 500 costs what page 1 does. Once the list is scrolled away from the top,
 *   its head is pinned to the row that was first then, so new rows arriving at the top do not shift
 *   the rows being read; scrolling back to the top follows the live head again.
 */
export type WindowMode = 'grow' | 'range';

export type WindowOptions<P extends string = string, Rel = Record<string, any>> = LiveQueryOptions &
  PopulateOptions<P, Rel> & {
    /** Rows per page: the unit the window moves by. */
    pageSize: number;
    /** Default `range`. */
    mode?: WindowMode;
  };

/** Where the window is: whole pages, and the cursor its live query starts at. */
export type WindowRange = {
  firstPage: number;
  pageCount: number;
  after?: { inclusive: boolean; cursor: unknown[] };
};

export type WindowState<Doc> = {
  /** The rows of the window; `rows[i]` is row `offset + i` of the list. */
  rows: Doc[];
  offset: number;
  /**
   * Rows a scroller should give the list. `grow`: the rows loaded. `range`: the furthest row seen
   * so far, so the scrollbar keeps its length as the window moves; the exact length once the
   * window reaches the end of the list.
   */
  rowCount: number;
  /** More rows exist after the window. */
  hasMore: boolean;
  /** `loading` until the window's current query has answered; `rows` keep the last answer meanwhile. */
  status: 'loading' | 'ready' | 'error';
  error?: unknown;
  range: WindowRange;
  /** The live query of the current range. */
  query: Query;
};

/** What a window needs from its collection. */
export type WindowSource<Doc> = {
  live(query: Query<Doc>, options?: LiveOptions): Live<Doc>;
  find(query: Query<Doc>): Promise<Doc[]>;
  cursorOf(doc: Doc, sort?: Query<Doc>['sort']): unknown[];
};

const sameRange = (a: WindowRange, b: WindowRange) =>
  a.firstPage === b.firstPage &&
  a.pageCount === b.pageCount &&
  a.after?.inclusive === b.after?.inclusive &&
  JSON.stringify(a.after?.cursor) === JSON.stringify(b.after?.cursor);

const TOP: WindowRange = { firstPage: 0, pageCount: 1 };

/**
 * A live, scrollable window over a sorted query: the controller under a virtualised list. It has
 * no framework in it; a React hook over it is `useSyncExternalStore(window.subscribe,
 * window.getSnapshot)` plus `moveTo` for the scroller's visible range.
 *
 * Like `live()`, nothing runs until it is subscribed to, and it stops when the last listener
 * leaves. Rows a change did not touch keep their object identity across states.
 */
export class WindowQuery<Doc = any> {
  private readonly pageSize: number;
  private readonly mode: WindowMode;
  private readonly liveOptions: LiveOptions;
  private readonly listeners = new Set<{ next: (state: WindowState<Doc>) => void; error?: (err: unknown) => void }>();
  private state: WindowState<Doc>;
  private range: WindowRange = TOP;
  /** Per page, the cursor of its last row: where the next page starts. */
  private pageEnds: unknown[][] = [];
  /** Cursor of the first row of the list, from the last answer of a window at the top. */
  private newest?: unknown[];
  /** While scrolled away from the top: the head the window's pages are counted from. */
  private pinnedHead?: unknown[];
  private loaded = 0;
  private stopLive?: () => void;
  /** Bumped by every move and by stopping, so a move that waited on a read can tell it is stale. */
  private moves = 0;

  constructor(
    private readonly source: WindowSource<Doc>,
    private readonly base: Query<Doc>,
    options: WindowOptions
  ) {
    if (!base.sort?.length) throw new SqliveQueryError('a window needs a sort: it pages by cursor');
    for (const key of ['limit', 'skip', 'startAfter', 'startAt'] as const) {
      if (base[key] !== undefined) throw new SqliveQueryError(`a window sets ${key} itself`);
    }
    if (!(options.pageSize >= 1)) throw new SqliveQueryError('pageSize must be at least 1');
    const { pageSize, mode, ...liveOptions } = options;
    this.pageSize = Math.floor(pageSize);
    this.mode = mode || 'range';
    this.liveOptions = liveOptions;
    this.state = this.initialState();
    this.subscribe = this.subscribe.bind(this);
    this.getSnapshot = this.getSnapshot.bind(this);
    this.moveTo = this.moveTo.bind(this);
  }

  /**
   * Calls `listener` with every new state, the current one first: a move (`loading`), its answer
   * (`ready`) and every change after it, or an error. `onError` is called on errors too.
   */
  subscribe(listener: (state: WindowState<Doc>) => void, onError?: (err: unknown) => void): () => void {
    const entry = { next: listener, error: onError };
    this.listeners.add(entry);
    if (this.listeners.size === 1) this.open(this.range);
    else listener(this.state);
    return () => {
      if (!this.listeners.delete(entry) || this.listeners.size) return;
      this.stop();
    };
  }

  getSnapshot(): WindowState<Doc> {
    return this.state;
  }

  /**
   * Moves the window to cover rows `start` to `stop` (inclusive), the range a scroller reports.
   * In `range` mode call it once scrolling settles (debounced): every move re-points the live
   * query. A jump past pages never loaded reads them once, to learn where the window starts.
   * Resolves once the move is decided; the new rows arrive through `subscribe`.
   */
  async moveTo(start: number, stop: number): Promise<void> {
    const move = ++this.moves;
    const size = this.pageSize;
    const firstPage = Math.max(0, Math.floor(start / size));
    const lastPage = Math.max(firstPage, Math.floor(stop / size));
    if (this.mode === 'grow') {
      if (lastPage + 1 > this.range.pageCount) this.setRange({ firstPage: 0, pageCount: lastPage + 1 });
      return;
    }
    if (start <= 0) {
      this.pinnedHead = undefined;
      this.setRange({ firstPage: 0, pageCount: lastPage + 1 });
      return;
    }
    this.pinnedHead ??= this.newest;
    let after: WindowRange['after'];
    if (firstPage === 0) {
      after = this.pinnedHead && { inclusive: true, cursor: this.pinnedHead };
    } else {
      if (this.pageEnds[firstPage - 1] === undefined) {
        await this.learnPageEnds(firstPage - 1);
        if (move !== this.moves) return;
      }
      const cursor = this.pageEnds[firstPage - 1];
      // Past the end of the list: stay where it is.
      if (cursor === undefined) return;
      after = { inclusive: false, cursor };
    }
    this.setRange({ firstPage, pageCount: lastPage - firstPage + 1, after });
  }

  /** Reads the pages up to `page` from the last one whose end is known, and records their ends. */
  private async learnPageEnds(page: number) {
    let known = page;
    while (known >= 0 && this.pageEnds[known] === undefined) known--;
    const from: Query<Doc> =
      known >= 0 ? { startAfter: this.pageEnds[known] } : this.pinnedHead ? { startAt: this.pinnedHead } : {};
    const head = this.pinnedHead;
    const rows = await this.source.find({ ...this.base, ...from, limit: (page - known) * this.pageSize });
    // The pages are counted from a head that has since moved: what was read no longer applies.
    if (head !== this.pinnedHead) return;
    for (let p = known + 1; p <= page; p++) {
      const last = rows[(p - known) * this.pageSize - 1];
      if (last) this.pageEnds[p] = this.source.cursorOf(last, this.base.sort);
    }
  }

  private queryOf(range: WindowRange): Query<Doc> {
    const query: Query<Doc> = { ...this.base, limit: range.pageCount * this.pageSize + 1 };
    if (range.after) query[range.after.inclusive ? 'startAt' : 'startAfter'] = range.after.cursor;
    return query;
  }

  private initialState(): WindowState<Doc> {
    return {
      rows: [],
      offset: 0,
      rowCount: 0,
      hasMore: false,
      status: 'loading',
      range: TOP,
      query: this.queryOf(TOP),
    };
  }

  private setRange(range: WindowRange) {
    if (sameRange(range, this.range)) return;
    this.range = range;
    if (!this.listeners.size) return;
    this.open(range);
  }

  /** Points the live query at `range`. The rows on show stay until it answers. */
  private open(range: WindowRange) {
    const query = this.queryOf(range);
    const previous = this.stopLive;
    const live = this.source.live(query, this.liveOptions);
    let current = true;
    let answered = false;
    const unsubscribe = live.subscribe(
      (docs) => {
        if (!current) return;
        answered = true;
        this.answer(range, query, docs);
      },
      (error) => {
        if (!current) return;
        answered = true;
        this.publish({ ...this.state, status: 'error', error, range, query });
        this.listeners.forEach((l) => l.error?.(error));
      }
    );
    this.stopLive = () => {
      current = false;
      unsubscribe();
    };
    previous?.();
    // Last, so a listener that moves the window again from here stops this query, not the one before.
    if (!answered) this.publish({ ...this.state, status: 'loading', error: undefined, range, query });
  }

  private publish(state: WindowState<Doc>) {
    this.state = state;
    this.listeners.forEach((l) => l.next(state));
  }

  private answer(range: WindowRange, query: Query<Doc>, docs: Doc[]) {
    const size = this.pageSize;
    const sort = this.base.sort;
    if (range.firstPage === 0 && !range.after) this.newest = docs[0] && this.source.cursorOf(docs[0], sort);
    for (let i = 0; i < range.pageCount; i++) {
      const last = docs[(i + 1) * size - 1];
      if (last) this.pageEnds[range.firstPage + i] = this.source.cursorOf(last, sort);
    }
    const visible = range.pageCount * size;
    const hasMore = docs.length > visible;
    const rows = hasMore ? docs.slice(0, visible) : docs;
    const offset = range.firstPage * size;
    const end = offset + rows.length;
    let rowCount: number;
    if (this.mode === 'grow') rowCount = rows.length;
    else if (!hasMore) rowCount = this.loaded = end;
    else rowCount = this.loaded = Math.max(this.loaded, end);
    this.publish({ rows, offset, rowCount, hasMore, status: 'ready', range, query });
  }

  private stop() {
    this.moves++;
    this.stopLive?.();
    this.stopLive = undefined;
    this.range = TOP;
    this.pageEnds = [];
    this.newest = undefined;
    this.pinnedHead = undefined;
    this.loaded = 0;
    this.state = this.initialState();
  }
}
