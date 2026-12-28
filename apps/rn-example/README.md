# rn-example

A React Native app (0.87, new architecture, Hermes) that checks and measures
[`@sqlive/driver-op-sqlite`](../../packages/driver-op-sqlite) on a simulator or a device. It runs
the same issue tracker as the browser playground ([`apps/example`](../example)), from the shared
[`packages/bench`](../../packages/bench).

It sits outside the pnpm workspace and installs with npm, so React Native stays out of the
workspace's lockfile. Metro and TypeScript read `@sqlive/core`, the driver and `@sqlive/bench` straight from
their sources in `packages/` (see `metro.config.js`): no build step, and edits show up on reload.
Whatever those sources import (React) resolves from this app, so there is one React.

## Run

Node 22.13+, Xcode with CocoaPods for iOS, the Android SDK for Android.

```bash
npm install
npm run pods            # iOS only, once and after native dependency changes
npm run ios:release     # or: npm start, then npm run ios for a debug build
npm run android:release
```

Measure on a release build: a debug build runs unoptimised JavaScript, and its numbers say little.

## Playground

The first tab: the task list under a live window (`range` or `grow`), filter presets and every
filter, the open task's comments in a sheet, and **Controls** with what the browser playground's
sidebar has: the driver mode (`async` / `sync`, reopens the database), seeding, sustained loads,
live query options, the full metrics panel and a log. The strip at the bottom keeps events/s,
transactions/s, write-to-list latency, FPS and the longest frame gap on screen while a load runs.
The database (`playground.db`) is kept across launches.

FPS and frame gap are the JS thread's: in `sync` mode a long seed or burst shows there as a frozen
list.

## Bench tab

- **Driver checks** runs `checkDriver` from `@sqlive/core/testing` in both driver modes (`async`, `sync`),
  each check on a new database file.
- **Bench 10k / 100k** runs `runDriverBench` from `@sqlive/bench` per mode: a fresh database with
  the playground's schema, seeded with that many tasks (fixed random seed), then measures:

| Result                                  | What                                                                              |
| --------------------------------------- | --------------------------------------------------------------------------------- |
| `openMs`                                | `createDatabase`, schema included                                                 |
| `seedMs`, `seedRowsPerS`                | `bulkUpsert` in chunks of 2000                                                    |
| `seedStallMs`, `burstStallMs`           | The longest the JS thread could not run a 5 ms timer meanwhile: a frozen screen   |
| `fileMB`, `bytesPerRow`                 | Database size after the seed                                                      |
| `listMs`, `filteredListMs`              | A sorted page of 50, plain and with `status IN (…)` (median of 20)                |
| `countMs`, `find100IdsMs`               | `count` over the list, `findByIds` of 100 keys                                    |
| `patchMedianMs`, `patchP95Ms`           | 200 single patches, each awaited                                                  |
| `liveFirstMs`                           | First answer of a live list                                                       |
| `liveUpdateMedianMs`, `liveUpdateP95Ms` | From a new comment (which moves its task to the top) until the live list shows it |
| `burstMs`, `burstOpsPerS`               | 2000 patches at once, with the live list open                                     |
| `transactions`                          | Commits all of that took: group commit at work                                    |

Every result is also logged as `[rn-example] …` and stored in `rn-example-results.db` in the app's
documents directory. On the iOS simulator:

```bash
sqlite3 "$(xcrun simctl get_app_container booted org.reactjs.native.example.RnExample data)/Library/rn-example-results.db" \
  'SELECT at, kind, data FROM results ORDER BY at DESC LIMIT 2'
```
