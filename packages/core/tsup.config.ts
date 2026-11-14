import { defineConfig } from 'tsup';

export default defineConfig({
  entry: {
    index: 'src/index.ts',
    'wasm/index': 'src/wasm/index.ts',
    'wasm/worker': 'src/wasm/worker.ts',
    'node/index': 'src/node/index.ts',
  },
  format: ['esm'],
  dts: true,
  clean: true,
  sourcemap: true,
  target: 'es2022',
  external: ['node:sqlite', 'node:fs/promises'],
});
