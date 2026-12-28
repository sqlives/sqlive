import { copyFileSync } from 'node:fs';
import { defineConfig } from 'tsup';

export default defineConfig([
  {
    // For apps with a bundler: SQLive is the app's own copy, React and TanStack come from the
    // package's dependencies (shared with the app's when the versions fit).
    entry: { index: 'src/index.ts' },
    format: ['esm'],
    dts: true,
    clean: true,
    sourcemap: true,
    target: 'es2022',
    external: ['@sqlive/core', /^@sqlive\/core\//, 'react', 'react-dom', /^react\//, /^react-dom\//, /^@tanstack\//],
  },
  {
    // For a page without a bundler: one file with everything inside, next to devtools.html.
    entry: { standalone: 'src/index.ts' },
    format: ['esm'],
    sourcemap: true,
    target: 'es2022',
    noExternal: [/.*/],
    // The JSON editor (CodeMirror) is a file of its own, loaded the first time Edit opens.
    splitting: true,
    esbuildOptions(options) {
      options.chunkNames = 'standalone-[name]';
    },
    env: { NODE_ENV: 'production' },
    minify: true,
    onSuccess: async () => copyFileSync('src/devtools.html', 'dist/devtools.html'),
  },
]);
