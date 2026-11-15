import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

const here = (p: string) => fileURLToPath(new URL(p, import.meta.url));
const core = here('../../packages/core/src');

export default defineConfig({
  plugins: [react()],
  resolve: {
    // Straight to the package source: no build step, and edits to the core show up on reload.
    alias: [
      { find: 'sqlive/wasm/worker', replacement: `${core}/wasm/worker.ts` },
      { find: 'sqlive/wasm', replacement: `${core}/wasm/index.ts` },
      { find: /^sqlive$/, replacement: `${core}/index.ts` },
    ],
  },
  // sqlite-wasm loads its .wasm relative to its own module URL, which pre-bundling would break.
  optimizeDeps: { exclude: ['@sqlite.org/sqlite-wasm'] },
  worker: { format: 'es' },
  server: {
    port: 5199,
    fs: { allow: [here('../..')] },
  },
});
