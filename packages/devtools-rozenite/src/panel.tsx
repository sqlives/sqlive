import { useEffect, useRef, useState } from 'react';
import { useRozeniteDevToolsClient } from '@rozenite/plugin-bridge';
import { mount } from '@sqlive/devtools';
import type { Devtools } from '@sqlive/devtools';
import { PLUGIN_ID } from './protocol';
import type { DatabaseInfo, Events } from './protocol';
import { PanelBridge } from './remote';

const message = { padding: 16, margin: 0, fontFamily: 'system-ui, sans-serif', fontSize: 13 } as const;

/**
 * The SQLive panel in React Native DevTools: the devtools page of `@sqlive/devtools`, on the
 * databases the app shares through `useSqliveDevtools`. Their statements run in the app.
 */
export default function SqlivePanel() {
  const client = useRozeniteDevToolsClient<Events>({ pluginId: PLUGIN_ID });
  const [bridge, setBridge] = useState<PanelBridge>();
  const [list, setList] = useState<DatabaseInfo[]>();
  const box = useRef<HTMLDivElement>(null);
  // The database shown, kept when the list changes (another database opened or closed).
  const shown = useRef<string | undefined>(undefined);

  useEffect(() => {
    if (!client) return;
    const next = new PanelBridge(client, setList);
    setBridge(next);
    return () => {
      next.close();
      setBridge(undefined);
    };
  }, [client]);

  useEffect(() => {
    const element = box.current;
    if (!bridge || !element || !list?.length) return;
    const initial = Math.max(
      0,
      list.findIndex((info) => info.id === shown.current)
    );
    shown.current = list[initial].id;
    let devtools: Devtools | undefined;
    let removed = false;
    void mount(element, {
      databases: list.map((info) => ({ title: info.title, driver: bridge.driver(info), stats: bridge.stats(info) })),
      initial,
      onSelect: (index) => (shown.current = list[index].id),
    }).then((mounted) => {
      devtools = mounted;
      if (removed) void mounted.unmount();
    });
    return () => {
      removed = true;
      void devtools?.unmount();
    };
  }, [bridge, list]);

  return (
    <>
      {!list && <p style={message}>Waiting for the app…</p>}
      {list && !list.length && (
        <p style={message}>
          No database is shared. Give a database <code>link.plugin()</code> and call{' '}
          <code>useSqliveDevtools(link)</code> in the app.
        </p>
      )}
      <div ref={box} style={{ position: 'fixed', inset: 0, display: list?.length ? 'block' : 'none' }} />
    </>
  );
}
