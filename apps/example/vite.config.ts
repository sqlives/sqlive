import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

const here = (p: string) => fileURLToPath(new URL(p, import.meta.url));
const packages = here('../../packages');

export default defineConfig({
  // `/sqlive/example/` when built into the docs site (apps/docs `build:site`).
  base: process.env.EXAMPLE_BASE || '/',
  plugins: [react()],
  // The icons of the docs site.
  publicDir: here('../docs/public'),
  resolve: {
    // Straight to the package sources: no build step, and edits to them show up on reload.
    alias: [
      { find: /^@sqlive\/core\/web\/(worker|runtime)$/, replacement: `${packages}/core/src/web/$1.ts` },
      { find: /^@sqlive\/core\/(\w+)$/, replacement: `${packages}/core/src/$1/index.ts` },
      { find: /^@sqlive\/core$/, replacement: `${packages}/core/src/index.ts` },
      { find: /^@sqlive\/devtools$/, replacement: `${packages}/devtools/src/index.ts` },
    ],
    // @sqlive/bench imports React without installing it: this app's copy is the one.
    dedupe: ['react'],
  },
  // sqlite-wasm loads its .wasm relative to its own module URL, which pre-bundling would break.
  optimizeDeps: { exclude: ['@sqlite.org/sqlite-wasm'] },
  worker: { format: 'es' },
  // The bench, and the devtools page that opens its database from another tab.
  build: { rollupOptions: { input: { main: here('index.html'), devtools: here('devtools.html') } } },
  server: {
    port: 5199,
    fs: { allow: [here('../..')] },
  },
});
