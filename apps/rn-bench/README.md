# rn-bench

A React Native app (0.87, new architecture, Hermes) that checks and measures
[`@sqlive/driver-op-sqlite`](../../packages/driver-op-sqlite) on a simulator or a device.

It sits outside the pnpm workspace and installs with npm, so React Native stays out of the
workspace's lockfile. Metro and TypeScript read `sqlive` and the driver straight from their sources
in `packages/` (see `metro.config.js`): no build step, and edits show up on reload.

## Run

Node 22.13+, Xcode with CocoaPods for iOS, the Android SDK for Android.

```bash
npm install
npm run pods            # iOS only, once and after native dependency changes
npm run ios:release     # or: npm start, then npm run ios for a debug build
npm run android:release
```

Measure on a release build: a debug build runs unoptimised JavaScript, and its numbers say little.

## What it does

- **Driver checks** runs `checkDriver` from `sqlive/testing` in both driver modes (`async`, `sync`),
  each check on a new database file.
- **Bench 10k / 100k** opens a fresh database per mode, seeds that many tasks, and measures:

| Result                                  | What                                                                            |
| --------------------------------------- | ------------------------------------------------------------------------------- |
| `openMs`                                | `createDatabase`, schema included                                               |
| `seedMs`, `seedRowsPerS`                | `bulkUpsert` in chunks of 2000                                                  |
| `seedStallMs`, `burstStallMs`           | The longest the JS thread could not run a 5 ms timer meanwhile: a frozen screen |
| `fileMB`, `bytesPerRow`                 | Database size after the seed                                                    |
| `listMs`, `filteredListMs`              | A sorted page of 50, plain and with `status IN (…)` (median of 20)              |
| `countMs`, `find100IdsMs`               | `count` over the list, `findByIds` of 100 keys                                  |
| `patchMedianMs`, `patchP95Ms`           | 200 single patches, each awaited                                                |
| `liveFirstMs`                           | First answer of a live list                                                     |
| `liveUpdateMedianMs`, `liveUpdateP95Ms` | From a patch that moves a task to the top until the live list shows it          |
| `burstMs`, `burstOpsPerS`               | 2000 patches at once, with the live list open                                   |
| `transactions`                          | Commits all of that took: group commit at work                                  |

Every result is also logged as `[rn-bench] …` and stored in `rn-bench-results.db` in the app's
documents directory. On the iOS simulator:

```bash
sqlite3 "$(xcrun simctl get_app_container booted org.reactjs.native.example.RnBench data)/Library/rn-bench-results.db" \
  'SELECT at, kind, data FROM results ORDER BY at DESC LIMIT 2'
```
