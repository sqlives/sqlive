import { defineConfig } from 'tsup';

export default defineConfig({
  entry: {
    index: 'src/index.ts',
    'plugins/index': 'src/plugins/index.ts',
    'node/index': 'src/node/index.ts',
    'web/index': 'src/web/index.ts',
    'web/worker': 'src/web/worker.ts',
    'web/runtime': 'src/web/runtime.ts',
    'testing/index': 'src/testing/index.ts',
  },
  // CommonJS is for Node's `require` (jest, scripts); package.json offers it only there.
  format: ['esm', 'cjs'],
  // Shared code in chunks for CommonJS too, so `@sqlive/core` and `@sqlive/core/plugins` share one copy of
  // the core and its classes.
  splitting: true,
  removeNodeProtocol: false,
  dts: { compilerOptions: { lib: ['ES2022', 'DOM', 'WebWorker'], types: ['node'] } },
  clean: true,
  sourcemap: true,
  target: 'es2022',
  // Each platform's SQLite comes from the app, and only the entry for that platform imports it.
  external: ['node:sqlite', 'node:fs/promises', '@sqlite.org/sqlite-wasm'],
});
