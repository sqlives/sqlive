import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

const sqlive = fileURLToPath(new URL('../core/src', import.meta.url));

export default defineConfig({
  resolve: {
    alias: [
      { find: /^@sqlive\/core\/(\w+)$/, replacement: `${sqlive}/$1/index.ts` },
      { find: /^@sqlive\/core$/, replacement: `${sqlive}/index.ts` },
    ],
  },
  test: {
    environment: 'node',
    include: ['tests/**/*.test.ts'],
  },
});
