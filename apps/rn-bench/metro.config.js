const path = require('node:path');
const { getDefaultConfig, mergeConfig } = require('@react-native/metro-config');

/**
 * The app is outside the pnpm workspace (React Native stays out of it) and runs sqlive and the
 * driver from their sources: no build step, and edits to them show up on reload.
 */
const packages = path.resolve(__dirname, '../../packages');
const sources = {
  sqlive: `${packages}/sqlive/src/index.ts`,
  'sqlive/testing': `${packages}/sqlive/src/testing/index.ts`,
  'sqlive/plugins': `${packages}/sqlive/src/plugins/index.ts`,
  '@sqlive/driver-op-sqlite': `${packages}/driver-op-sqlite/src/index.ts`,
};

module.exports = mergeConfig(getDefaultConfig(__dirname), {
  watchFolders: [`${packages}/sqlive/src`, `${packages}/driver-op-sqlite/src`],
  resolver: {
    nodeModulesPaths: [path.resolve(__dirname, 'node_modules')],
    resolveRequest: (context, moduleName, platform) =>
      sources[moduleName]
        ? { type: 'sourceFile', filePath: sources[moduleName] }
        : context.resolveRequest(context, moduleName, platform),
  },
});
