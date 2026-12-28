# UI frameworks

SQLive ships no framework bindings. A live query and a window both have `subscribe` and
`getSnapshot`, which is all a binding needs, so a hook is a few lines in your app.

## React

```ts
import { useMemo, useSyncExternalStore } from 'react';
import type { Collection, Query } from '@sqlive/core';

export function useLiveQuery<T>(collection: Collection<T>, query: Query<T>) {
  // A new object each render must not mean a new query.
  const key = JSON.stringify(query);
  const live = useMemo(() => collection.live(JSON.parse(key)), [collection, key]);
  return useSyncExternalStore(live.subscribe, live.getSnapshot);
}

export function useWindow<T>(collection: Collection<T>, query: Query<T>, pageSize: number) {
  const key = JSON.stringify(query);
  const win = useMemo(() => collection.window(JSON.parse(key), { pageSize }), [collection, key, pageSize]);
  return { ...useSyncExternalStore(win.subscribe, win.getSnapshot), moveTo: win.moveTo };
}
```

Rows a write did not touch keep their object identity, so wrap list rows in `React.memo` and they
skip rendering.

The same hooks work in React Native.

## Vue

```ts
import { onScopeDispose, shallowRef, watch, type Ref } from 'vue';
import type { Collection, Query } from '@sqlive/core';

export function useLiveQuery<T>(collection: Collection<T>, query: Ref<Query<T>>) {
  const docs = shallowRef<T[]>([]);
  let stop = () => {};
  watch(
    () => JSON.stringify(query.value),
    (key) => {
      stop();
      stop = collection.live(JSON.parse(key)).subscribe((next) => (docs.value = next));
    },
    { immediate: true }
  );
  onScopeDispose(() => stop());
  return docs;
}
```

Use `shallowRef`: the result array is replaced on every change, and making each document deeply
reactive would cost more than the query.

## Svelte

A live query already has the shape of a store's `subscribe`, minus the initial call:

```ts
import { readable } from 'svelte/store';

export const liveStore = <T>(live: { subscribe(fn: (docs: T[]) => void): () => void; getSnapshot(): T[] }) =>
  readable(live.getSnapshot(), (set) => live.subscribe(set));
```
