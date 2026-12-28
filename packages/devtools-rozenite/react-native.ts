/**
 * What an app imports from `@sqlive/devtools-rozenite`. In a production build (`NODE_ENV` is
 * `production`) the link shares nothing and its plugin does nothing, so the plugin can stay in the
 * database's plugins.
 */
import type { Plugin } from '@sqlive/core';
import { useSqliveDevtools as useDevHook } from './src/hook';
import { sqliveDevtools as createLink } from './src/link';
import type { SqliveDevtoolsLink } from './src/link';

export type { LinkPluginOptions, SqliveDevtoolsLink } from './src/link';

// Metro sets it, as bundlers do; typed here, as React Native's types have no Node.
declare const process: { env: { NODE_ENV?: string } };
const isDev = process.env.NODE_ENV !== 'production';

// No `afterCommit` (not even an empty one): with it, collections would work out every change for nobody.
const noopLink: SqliveDevtoolsLink = {
  plugin: (): Plugin => ({ name: 'devtools-rozenite' }),
  connect: () => () => undefined,
};

/**
 * Creates the link between the app's databases and the SQLive panel of React Native DevTools.
 * Make one at module level, give each database `link.plugin({ title })` in place of `devtools()`,
 * and call `useSqliveDevtools(link)` in the root component.
 */
export const sqliveDevtools: () => SqliveDevtoolsLink = isDev ? createLink : () => noopLink;

/** Shares the link's databases with the panel while the app runs. Does nothing in production. */
export const useSqliveDevtools: (link: SqliveDevtoolsLink) => void = isDev ? useDevHook : () => undefined;
