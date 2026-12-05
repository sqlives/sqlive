const path = require('node:path');
const { getDefaultConfig, mergeConfig } = require('@react-native/metro-config');

/**
 * The app is outside the pnpm workspace (React Native stays out of it) and runs SQLive, the driver
 * and the shared bench code from their sources: no build step, and edits to them show up on reload.
 */
const packages = path.resolve(__dirname, '../../packages');
const sources = {
  sqlive: `${packages}/sqlive/src/index.ts`,
  'sqlive/testing': `${packages}/sqlive/src/testing/index.ts`,
  'sqlive/plugins': `${packages}/sqlive/src/plugins/index.ts`,
  '@sqlive/driver-op-sqlite': `${packages}/driver-op-sqlite/src/index.ts`,
  '@sqlive/bench': `${packages}/bench/src/index.ts`,
  '@sqlive/bench/react': `${packages}/bench/src/react/index.ts`,
};
// Anything else those sources import (React) resolves as if this app imported it: one React.
const asApp = path.resolve(__dirname, 'index.js');

module.exports = mergeConfig(getDefaultConfig(__dirname), {
  watchFolders: ['sqlive', 'driver-op-sqlite', 'bench'].map((name) => `${packages}/${name}/src`),
  resolver: {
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
