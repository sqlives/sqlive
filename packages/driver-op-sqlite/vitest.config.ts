import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

const sqlive = fileURLToPath(new URL('../sqlive/src', import.meta.url));

export default defineConfig({
  resolve: {
    alias: [
      { find: /^sqlive\/(\w+)$/, replacement: `${sqlive}/$1/index.ts` },
      { find: /^sqlive$/, replacement: `${sqlive}/index.ts` },
    ],
  },
  test: {
    environment: 'node',
    include: ['tests/**/*.test.ts'],
  },
});
