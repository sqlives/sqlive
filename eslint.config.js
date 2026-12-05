import tseslint from 'typescript-eslint';

export default tseslint.config(
  {
    ignores: [
      '**/dist/**',
      '**/coverage/**',
      '**/node_modules/**',
      'apps/rn-example/{ios,android,vendor}/**',
      '**/.vitepress/cache/**',
    ],
  },
  ...tseslint.configs.recommended,
  {
    // React Native's own config files are CommonJS.
    files: ['apps/rn-example/*.js'],
    rules: { '@typescript-eslint/no-require-imports': 'off' },
    languageOptions: { globals: { require: 'readonly', module: 'writable', __dirname: 'readonly' } },
  },
  {
    rules: {
      // Documents are schemaless JSON at the storage boundary; `any` is the honest type there.
      '@typescript-eslint/no-explicit-any': 'off',
      '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_', varsIgnorePattern: '^_' }],
    },
  }
);
