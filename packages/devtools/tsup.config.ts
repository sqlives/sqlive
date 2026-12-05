import { copyFileSync } from 'node:fs';
import { defineConfig } from 'tsup';

export default defineConfig([
  {
    // For apps with a bundler: SQLive is the app's own copy, React and TanStack come from the
    // package's dependencies (shared with the app's when the versions fit).
    entry: { index: 'src/index.tsx' },
    format: ['esm'],
    dts: true,
    clean: true,
    sourcemap: true,
    target: 'es2022',
    external: ['sqlive', /^sqlive\//, 'react', 'react-dom', /^react\//, /^react-dom\//, /^@tanstack\//],
  },
  {
    // For a page without a bundler: one file with everything inside, next to devtools.html.
    entry: { standalone: 'src/index.tsx' },
    format: ['esm'],
    sourcemap: true,
    target: 'es2022',
    noExternal: [/.*/],
    env: { NODE_ENV: 'production' },
    minify: true,
    onSuccess: async () => copyFileSync('src/devtools.html', 'dist/devtools.html'),
  },
]);
