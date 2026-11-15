import { useEffect, useRef, useState } from 'react';
import type { Query } from 'sqlive';

type Subscribable<T> = {
  subscribe(
    query: Query,
    observer: (docs: T[]) => void,
    onError?: (err: any) => void,
    options?: { throttleMs?: number; verify?: boolean }
  ): { unsubscribe(): void };
};

export type LiveQueryOptions = {
  throttleMs?: number;
  verify?: boolean;
  /** Called synchronously in the observer, before React sees the new result. */
  onEmit?: (docs: unknown[], queryKey: string) => void;
  /** Time from subscribing to the first result: the cost of opening a query, e.g. a filter change. */
  onFirstResult?: (ms: number) => void;
  enabled?: boolean;
};

/**
 * Subscribes to a live query and hands back its current result. The array is replaced on every
 * emission, but rows the change did not touch keep their object identity, so memoised rows skip.
 */
export function useLiveQuery<T>(collection: Subscribable<T>, query: Query, options: LiveQueryOptions = {}) {
  const [docs, setDocs] = useState<T[]>([]);
  const [error, setError] = useState<string>();
  /** The query in effect has not emitted yet; `docs` still holds the previous query's result. */
  const [loading, setLoading] = useState(true);
  const onEmit = useRef(options.onEmit);
  onEmit.current = options.onEmit;
  const onFirstResult = useRef(options.onFirstResult);
  onFirstResult.current = options.onFirstResult;
  const key = JSON.stringify(query);
  const enabled = options.enabled !== false;

  useEffect(() => {
    if (!enabled) {
      setDocs([]);
      return;
    }
    setError(undefined);
    setLoading(true);
    const subscribedAt = performance.now();
    let first = true;
    const sub = collection.subscribe(
      JSON.parse(key),
      (result) => {
        if (first) {
          first = false;
          onFirstResult.current?.(performance.now() - subscribedAt);
        }
        onEmit.current?.(result, key);
        setDocs(result);
        setLoading(false);
      },
      (err) => setError(String(err?.message || err)),
      { throttleMs: options.throttleMs, verify: options.verify }
    );
    return () => sub.unsubscribe();
  }, [collection, key, options.throttleMs, options.verify, enabled]);

  return { docs, error, loading };
}
