/**
 * Puts the SQLive Rozenite plugin in node_modules as a link to its package, so Rozenite finds its
 * built panel (`dist/rozenite.json`). It is not a dependency in package.json: npm cannot read its
 * `workspace:` ranges. Runs after `npm install`; build the plugin first (`pnpm build` at the root).
 */
const fs = require('node:fs');
const path = require('node:path');

const target = path.resolve(__dirname, '../../packages/devtools-rozenite');
const link = path.resolve(__dirname, 'node_modules/@sqlive/devtools-rozenite');

fs.mkdirSync(path.dirname(link), { recursive: true });
fs.rmSync(link, { recursive: true, force: true });
fs.symlinkSync(path.relative(path.dirname(link), target), link, 'dir');
if (!fs.existsSync(path.join(target, 'dist/rozenite.json'))) {
  console.warn('[rn-example] @sqlive/devtools-rozenite is not built yet: run `pnpm build` at the repository root.');
}
