const path = require('node:path');
const { getDefaultConfig, mergeConfig } = require('@react-native/metro-config');
const { withRozenite } = require('@rozenite/metro');

/**
 * The app is outside the pnpm workspace (React Native stays out of it) and runs SQLive, the driver
 * and the shared bench code from their sources: no build step, and edits to them show up on reload.
 */
const packages = path.resolve(__dirname, '../../packages');
const sources = {
  '@sqlive/core': `${packages}/core/src/index.ts`,
  '@sqlive/core/testing': `${packages}/core/src/testing/index.ts`,
  '@sqlive/core/plugins': `${packages}/core/src/plugins/index.ts`,
  '@sqlive/driver-op-sqlite': `${packages}/driver-op-sqlite/src/index.ts`,
  '@sqlive/bench': `${packages}/bench/src/index.ts`,
  '@sqlive/bench/react': `${packages}/bench/src/react/index.ts`,
  // The app's side of the Rozenite plugin. Its panel is the built one, in the package's `dist`.
  '@sqlive/devtools-rozenite': `${packages}/devtools-rozenite/react-native.ts`,
};
// Anything else those sources import (React) resolves as if this app imported it: one React.
const asApp = path.resolve(__dirname, 'index.js');

const config = mergeConfig(getDefaultConfig(__dirname), {
  watchFolders: [
    ...['core', 'driver-op-sqlite', 'bench'].map((name) => `${packages}/${name}/src`),
    // The whole package, for its entry file next to `src`; its own installs and builds left out.
    `${packages}/devtools-rozenite`,
  ],
  resolver: {
    blockList: [/packages\/devtools-rozenite\/(node_modules|dist|\.rozenite)\//],
    nodeModulesPaths: [path.resolve(__dirname, 'node_modules')],
    resolveRequest: (context, moduleName, platform) => {
      if (sources[moduleName]) return { type: 'sourceFile', filePath: sources[moduleName] };
      const fromPackages = context.originModulePath.startsWith(packages) && !moduleName.startsWith('.');
      return context.resolveRequest(
        fromPackages ? { ...context, originModulePath: asApp } : context,
        moduleName,
        platform
      );
    },
  },
});

// React Native DevTools with the SQLive panel (`npm start` sets WITH_ROZENITE). Only that plugin:
// it is linked into node_modules by `link-plugins.js`, not listed in package.json.
module.exports = withRozenite(config, {
  enabled: process.env.WITH_ROZENITE === 'true',
  include: ['@sqlive/devtools-rozenite'],
});
