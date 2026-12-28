# @sqlive/devtools

A page that looks into a [SQLive](https://sqlives.github.io/sqlive/) database while the app runs:
collections and documents, queries with their plans, full-text search, read-only SQL, structure,
sizes and a log of every statement.

```bash
npm install -D @sqlive/devtools
```

Add a second page to the app and mount the panel in it:

```ts
// src/devtools.ts
import { mount } from '@sqlive/devtools';

mount(document.body, {
  databases: [
    {
      fileName: 'app.sqlite3', // as passed to webDriver
      worker: () => new Worker(new URL('./db.worker.ts', import.meta.url), { type: 'module' }),
    },
  ],
});
```

The page must be served from the app's origin, and the app must use the multi-tab driver. See the
[DevTools guide](https://sqlives.github.io/sqlive/guide/devtools) for the whole setup.

## License

MIT
