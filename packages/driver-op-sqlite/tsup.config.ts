import { defineConfig } from 'tsup';

export default defineConfig({
  entry: { index: 'src/index.ts' },
  format: ['esm', 'cjs'],
  dts: true,
  clean: true,
  sourcemap: true,
  target: 'es2022',
  // The driver only takes the app's op-sqlite database; it imports neither package at run time.
  external: ['@sqlive/core', '@op-engineering/op-sqlite'],
});
