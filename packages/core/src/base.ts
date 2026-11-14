export type Observer<T> = (docs: T[]) => void;

/** Called when a live query fails to read. The subscription stays registered. */
export type SubscribeErrorHandler = (err: any) => void;

export type SubscribeOptions = {
  /**
   * Coalesces emissions to at most one per this many milliseconds.
   *
   * Leading edge, so an isolated change still shows up immediately: the first emission of a quiet
   * period goes straight through, and only a burst behind it is collapsed into one trailing
   * emission carrying the newest result. Never drops the last value.
   */
  throttleMs?: number;
};

export interface Subscription {
  unsubscribe(): void;
}

/** A Mango-style query: JSON, so the same description compiles to SQL and to a JS matcher. */
export type Query = {
  selector?: any;
  limit?: number;
  skip?: number;
  sort?: any[];
};

export type UpdateQuery<T> = {
  $set?: Partial<T> & Record<string, any>;
  $unset?: Partial<Record<keyof T, any>> & Record<string, any>;
  $inc?: Partial<Record<keyof T, number>> & Record<string, number>;
};
