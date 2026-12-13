import React, { useCallback, useEffect, useRef, useState } from 'react';
import { ActivityIndicator, StatusBar, StyleSheet, Text, View } from 'react-native';
import { SafeAreaProvider, SafeAreaView } from 'react-native-safe-area-context';
import { useSqliveDevtools } from '@sqlive/devtools-rozenite';
import { BenchScreen } from './src/BenchScreen';
import { devtoolsLink, openPlayground } from './src/device';
import type { Mode, PlaygroundDB } from './src/device';
import { Playground } from './src/playground/Playground';
import { colors, Segmented } from './src/ui';

type Tab = 'playground' | 'bench';
type Opened = { db: PlaygroundDB; mode: Mode; openMs: number };

export default function App() {
  const [tab, setTab] = useState<Tab>('playground');
  const [opened, setOpened] = useState<Opened>();
  const [error, setError] = useState<string>();
  const current = useRef<Opened | undefined>(undefined);
  useSqliveDevtools(devtoolsLink);

  /** Closes the playground's database, if open, and opens it again in `mode`. */
  const openIn = useCallback(async (mode: Mode) => {
    const previous = current.current;
    current.current = undefined;
    setOpened(undefined);
    setError(undefined);
    try {
      if (previous) {
        // Let the playground unmount first: its live queries and loads stop before the close.
        await new Promise((resolve) => setTimeout(resolve, 50));
        await previous.db.close();
      }
      const next = { ...(await openPlayground(mode)), mode };
      current.current = next;
      setOpened(next);
    } catch (err) {
      setError(String((err as Error)?.message || err));
    }
  }, []);

  useEffect(() => {
    void openIn('async');
  }, [openIn]);

  return (
    <SafeAreaProvider>
      <StatusBar barStyle="dark-content" />
      <SafeAreaView style={s.screen} edges={['top', 'left', 'right', 'bottom']}>
        <View style={s.header}>
          <Text style={s.title}>SQLive · op-sqlite</Text>
          <Segmented options={['playground', 'bench'] as const} value={tab} onChange={setTab} />
        </View>
        {tab === 'bench' && <BenchScreen />}
        {/* Kept mounted behind the bench tab: its filters, window and loads survive a look at the bench. */}
        <View style={[s.screen, tab !== 'playground' && s.hidden]}>
          {opened ? (
            <Playground
              key={opened.mode}
              db={opened.db}
              mode={opened.mode}
              openMs={opened.openMs}
              onMode={(mode) => void openIn(mode)}
            />
          ) : (
            <View style={s.center}>
              {error ? <Text style={s.error}>Could not open the database: {error}</Text> : <ActivityIndicator />}
            </View>
          )}
        </View>
      </SafeAreaView>
    </SafeAreaProvider>
  );
}

const s = StyleSheet.create({
  screen: { flex: 1, backgroundColor: colors.bg },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 12,
    paddingVertical: 8,
    backgroundColor: colors.card,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderColor: colors.border,
  },
  title: { fontSize: 16, fontWeight: '700', color: colors.text },
  center: { flex: 1, alignItems: 'center', justifyContent: 'center', padding: 24 },
  error: { color: colors.danger },
  hidden: { display: 'none' },
});
