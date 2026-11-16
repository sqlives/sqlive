import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

const here = (p: string) => fileURLToPath(new URL(p, import.meta.url));
const packages = here('../../packages');

export default defineConfig({
  plugins: [react()],
  resolve: {
    // Straight to the package sources: no build step, and edits to them show up on reload.
    alias: [
      { find: '@sqlive/web/worker', replacement: `${packages}/web/src/worker.ts` },
      { find: /^@sqlive\/web$/, replacement: `${packages}/web/src/index.ts` },
      { find: /^@sqlive\/core$/, replacement: `${packages}/core/src/index.ts` },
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
