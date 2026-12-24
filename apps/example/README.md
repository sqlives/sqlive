# SQLive example

An issue tracker on fake data, used to measure SQLive and to try changes by hand. Tasks and comments
stand in for any list with a child list: a new comment moves its task to the top of the list.

The data is split the way an app's would be. `projects`, `users`, `labels` and `milestones` are
collections of their own. A task holds only their ids, and the list attaches them through
relations (`populate`). Renaming a label changes every row that shows it, and no task is written.
Users, labels and projects are kept in memory (`cache: 'memory'`). Milestones are read by key, as
the rows need them.

Opening another project opens another workspace, not a filter. The list, the filters, the members,
labels and milestones, the search and the loads all become those of that project.

The dataset, filters, load simulator, metrics and hooks live in
[`packages/bench`](../../packages/bench), shared with the React Native app
[`apps/rn-example`](../rn-example). This app keeps its driver (the sqlite-wasm worker) and its DOM UI.

## Browser playground

```bash
pnpm --filter @sqlive/example dev
```

Opens on port 5199 with the sqlite-wasm worker driver on OPFS (`?mem=1` for an in-memory database).
Open it in a second tab to try several tabs on one database: one holds it (the metrics panel says
which), and a load started in either tab moves the lists of both. `?tabs=0` gives each tab its own
worker instead, and a second tab then cannot open the database.
Seed some data, then:

- scroll the task list: it is virtualized, and its live query covers only the pages on screen
- switch projects: each has its own members, labels and milestones, and a share of the tasks
- pick a filter preset, or let filters change at random under load
- start "Edit labels & members": labels are renamed, recolored and archived, and members renamed.
  Only the rows that show them render again
- open Settings (next to the project list): add, rename, recolor and delete projects, users,
  labels and milestones, archive labels, and change who is in which project. Deleting one is a
  single `remove`; the relations' `onDelete` does the rest. What reaches the tasks (a project's
  tasks and their comments, a user, label or milestone taken off them) is deferred: it runs in
  chunks after the removal, and the lists keep working meanwhile
- start a sustained load and watch the metrics panel: write latency, fast path against requery,
  write-to-render latency, frame rate

`__bench` in the console exposes `db`, `driver`, `sim` and `metrics`.

## Headless benchmark

```bash
pnpm --filter @sqlive/example bench --tasks 20000 --name my-run
```

Runs on the `node:sqlite` driver and writes `.bench_results/<name>.json` (git-ignored) at the repository root:
seeding, file size per table and index, the first page of every filter preset, window moves, writes
(awaited and grouped) and live queries under load. Names ending in `.local` are ignored by git.

| Option                          | Default |                                                |
| ------------------------------- | ------- | ---------------------------------------------- |
| `--tasks`                       | 20000   | tasks to seed                                  |
| `--with-comments`, `--per-task` | 300, 50 | tasks that get comments, and how many          |
| `--events`                      | 3000    | events per write and live query measurement    |
| `--pragma "<pragma>"`           |         | run a PRAGMA after opening; repeatable         |
| `--memory`                      |         | in-memory database instead of a temporary file |

It measures the storage layer alone. Worker round trips, OPFS and rendering are only visible in the
browser playground.

## Baselines

Results stay on the machine that recorded them (`.bench_results/` is not committed): numbers
depend on the machine, so compare runs taken on the same one. Record a baseline before a change
with `--name baseline-...` and compare against it.
