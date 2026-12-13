import { defineConfig } from 'vite';
import { rozenitePlugin } from '@rozenite/vite-plugin';

export default defineConfig({
  root: import.meta.dirname,
  // The panel draws with `@sqlive/devtools`, which brings its own styles: no Tailwind.
  plugins: [rozenitePlugin({ tailwind: false })],
  base: './',
  build: {
    outDir: './dist',
    emptyOutDir: false,
    reportCompressedSize: false,
    minify: true,
    sourcemap: false,
  },
});
