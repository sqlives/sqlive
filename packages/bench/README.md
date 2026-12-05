# @sqlive/bench

Private, never published. What the bench apps share, read from its sources (no build step):

- `@sqlive/bench`: the issue tracker dataset (`projects`, `users`, `labels`, `milestones`, `tasks`,
  `comments`, with the relations between them) and its generator, the filter
  presets, the load simulator, the metrics counters and panel rows, and `runDriverBench`, one
  fixed run over any driver.
- `@sqlive/bench/react`: `useTaskWindow` and `useLiveQuery`, the hooks an app writes for itself on
  top of `collection.window()` and `collection.live()`.

Used by [`apps/example`](../../apps/example) (browser, and the node script) and
[`apps/rn-example`](../../apps/rn-example) (React Native). Nothing here touches the DOM: the apps keep
their own drivers and UI.
