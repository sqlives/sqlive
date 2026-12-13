import { useEffect } from 'react';
import { useRozeniteDevToolsClient } from '@rozenite/plugin-bridge';
import { PLUGIN_ID } from './protocol';
import type { Events } from './protocol';
import type { SqliveDevtoolsLink } from './link';

/** Shares the link's databases with the SQLive panel while the app runs: call it once, in the root component. */
export function useSqliveDevtools(link: SqliveDevtoolsLink): void {
  const client = useRozeniteDevToolsClient<Events>({ pluginId: PLUGIN_ID });
  useEffect(() => (client ? link.connect(client) : undefined), [client, link]);
}
