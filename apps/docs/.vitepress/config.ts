import { readFileSync } from 'node:fs';
import { defineConfig } from 'vitepress';

const { version } = JSON.parse(readFileSync(new URL('../../../packages/sqlive/package.json', import.meta.url), 'utf8'));

const repo = 'https://github.com/sqlives/sqlive';
// The site is served from the repository's GitHub Pages path; the bench is built next to it.
const base = process.env.DOCS_BASE || '/sqlive/';

export default defineConfig({
  base,
  title: 'SQLive',
  description: 'Live queries for SQLite, in the browser, on Node and on React Native',
  cleanUrls: true,
  lastUpdated: true,
  // `head` links do not get the base added, unlike the links of the theme.
  head: [
    ['link', { rel: 'icon', href: `${base}favicon.ico`, sizes: '48x48' }],
    ['link', { rel: 'icon', href: `${base}logo.svg`, type: 'image/svg+xml' }],
    ['link', { rel: 'apple-touch-icon', href: `${base}apple-touch-icon.png` }],
    ['meta', { name: 'theme-color', content: '#3b82f6' }],
  ],
  themeConfig: {
    logo: '/logo.svg',
    nav: [
      { text: 'Guide', link: '/guide/', activeMatch: '/guide/' },
      { text: 'Drivers', link: '/drivers/web', activeMatch: '/drivers/' },
      // Not a VitePress page: a separate app built into `example/` of the site (`pnpm build:site`).
      // `_self` keeps the router from handling it; the base is added like any other link.
      { text: 'Example', link: '/example/', target: '_self' },
      {
        text: `v${version}`,
        items: [{ text: 'Changelog', link: `${repo}/releases` }],
      },
    ],
    sidebar: {
      '/guide/': [
        {
          text: 'Introduction',
          items: [
            { text: 'What is SQLive?', link: '/guide/' },
            { text: 'Getting started', link: '/guide/getting-started' },
          ],
        },
        {
          text: 'Essentials',
          items: [
            { text: 'Schema', link: '/guide/schema' },
            { text: 'Queries', link: '/guide/queries' },
            { text: 'Writes', link: '/guide/writes' },
            { text: 'Live queries', link: '/guide/live-queries' },
            { text: 'Long lists', link: '/guide/windows' },
            { text: 'Full-text search', link: '/guide/search' },
            { text: 'Queues', link: '/guide/queues' },
            { text: 'UI frameworks', link: '/guide/frameworks' },
          ],
        },
        {
          text: 'Advanced',
          items: [
            { text: 'Indexes and storage', link: '/guide/indexes' },
            { text: 'Plugins', link: '/guide/plugins' },
            { text: 'DevTools', link: '/guide/devtools' },
            { text: 'Writing a driver', link: '/guide/writing-a-driver' },
          ],
        },
      ],
      '/drivers/': [
        {
          text: 'Drivers',
          items: [
            { text: 'Browser (sqlite-wasm)', link: '/drivers/web' },
            { text: 'React Native (op-sqlite)', link: '/drivers/react-native' },
            { text: 'Node', link: '/drivers/node' },
          ],
        },
      ],
    },
    search: { provider: 'local' },
    socialLinks: [{ icon: 'github', link: repo }],
    editLink: { pattern: `${repo}/edit/main/apps/docs/:path` },
    footer: { message: 'Released under the MIT License.' },
  },
});
