import React, { useCallback, useState } from 'react';
import { Platform, Pressable, ScrollView, StatusBar, StyleSheet, Text, View } from 'react-native';
import { SafeAreaProvider, SafeAreaView } from 'react-native-safe-area-context';
import { MODES, runBench, runChecks, saveResult, sqliteVersion } from './src/bench';
import type { BenchResult } from './src/bench';
import type { DriverCheckResult } from 'sqlive/testing';

const BUILD = __DEV__ ? 'debug' : 'release';
const DEVICE = `${Platform.OS} ${Platform.Version} · ${BUILD} · SQLite ${sqliteVersion()}`;

type Checks = Record<string, DriverCheckResult[]>;

export default function App() {
  const [busy, setBusy] = useState(false);
  const [log, setLog] = useState<string[]>([]);
  const [checks, setChecks] = useState<Checks>({});
  const [results, setResults] = useState<BenchResult[]>([]);

  const append = useCallback((line: string) => setLog((lines) => [...lines.slice(-30), line]), []);

  const run = useCallback(
    (what: string, body: () => Promise<void>) => async () => {
      setBusy(true);
      append(`— ${what}`);
      try {
        await body();
      } catch (err) {
        append(`error: ${String((err as Error)?.message || err)}`);
      } finally {
        setBusy(false);
      }
    },
    [append]
  );

  const doChecks = run('driver checks', async () => {
    const all: Checks = {};
    for (const mode of MODES) {
      all[mode] = await runChecks(mode);
      const failed = all[mode].filter((c) => !c.ok).length;
      append(`${mode}: ${all[mode].length - failed}/${all[mode].length} checks pass`);
    }
    setChecks(all);
    await saveResult('checks', { device: DEVICE, checks: all });
  });

  const doBench = (rows: number) =>
    run(`bench ${rows} rows`, async () => {
      const runResults: BenchResult[] = [];
      for (const mode of MODES) runResults.push(await runBench(mode, rows, append));
      setResults(runResults);
      await saveResult('bench', { device: DEVICE, results: runResults });
    });

  return (
    <SafeAreaProvider>
      <StatusBar barStyle="dark-content" />
      <SafeAreaView style={styles.screen}>
        <ScrollView contentContainerStyle={styles.content}>
          <Text style={styles.title}>sqlive · op-sqlite</Text>
          <Text style={styles.muted}>{DEVICE}</Text>

          <View style={styles.buttons}>
            <Button label="Driver checks" onPress={doChecks} disabled={busy} />
            <Button label="Bench 10k" onPress={doBench(10_000)} disabled={busy} />
            <Button label="Bench 100k" onPress={doBench(100_000)} disabled={busy} />
          </View>

          {Object.entries(checks).map(([mode, list]) => (
            <View key={mode} style={styles.card}>
              <Text style={styles.heading}>Checks · {mode}</Text>
              {list.map((c) => (
                <Text key={c.name} style={c.ok ? styles.ok : styles.fail}>
                  {c.ok ? '✓' : '✗'} {c.name}
                  {c.error ? `\n   ${c.error}` : ''}
                </Text>
              ))}
            </View>
          ))}

          {results.length > 0 && <ResultTable results={results} />}

          <View style={styles.card}>
            <Text style={styles.heading}>Log</Text>
            {log.map((line, i) => (
              <Text key={i} style={styles.mono}>
                {line}
              </Text>
            ))}
          </View>
        </ScrollView>
      </SafeAreaView>
    </SafeAreaProvider>
  );
}

function Button({ label, onPress, disabled }: { label: string; onPress: () => void; disabled: boolean }) {
  return (
    <Pressable
      accessibilityRole="button"
      onPress={onPress}
      disabled={disabled}
      style={[styles.button, disabled && styles.buttonDisabled]}
    >
      <Text style={styles.buttonText}>{label}</Text>
    </Pressable>
  );
}

function ResultTable({ results }: { results: BenchResult[] }) {
  const keys = Object.keys(results[0]).filter((k) => k !== 'mode');
  return (
    <View style={styles.card}>
      <Text style={styles.heading}>Bench</Text>
      <View style={styles.row}>
        <Text style={[styles.cell, styles.key]} />
        {results.map((r) => (
          <Text key={String(r.mode)} style={[styles.cell, styles.bold]}>
            {r.mode}
          </Text>
        ))}
      </View>
      {keys.map((key) => (
        <View key={key} style={styles.row}>
          <Text style={[styles.cell, styles.key]}>{key}</Text>
          {results.map((r) => (
            <Text key={String(r.mode)} style={styles.cell}>
              {String(r[key])}
            </Text>
          ))}
        </View>
      ))}
    </View>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: '#f6f6f4' },
  content: { padding: 16, gap: 12 },
  title: { fontSize: 22, fontWeight: '700', color: '#1b1b1b' },
  muted: { color: '#666', fontSize: 13 },
  buttons: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  button: { backgroundColor: '#1f5eff', paddingVertical: 10, paddingHorizontal: 14, borderRadius: 8 },
  buttonDisabled: { opacity: 0.4 },
  buttonText: { color: 'white', fontWeight: '600' },
  card: { backgroundColor: 'white', borderRadius: 10, padding: 12, gap: 4 },
  heading: { fontWeight: '700', marginBottom: 4, color: '#1b1b1b' },
  ok: { color: '#17803d', fontSize: 13 },
  fail: { color: '#c0262d', fontSize: 13 },
  mono: { fontFamily: Platform.select({ ios: 'Menlo', default: 'monospace' }), fontSize: 12, color: '#333' },
  row: { flexDirection: 'row', borderBottomWidth: StyleSheet.hairlineWidth, borderColor: '#ddd', paddingVertical: 3 },
  cell: { flex: 1, fontSize: 13, color: '#1b1b1b', textAlign: 'right' },
  key: { flex: 1.6, textAlign: 'left', color: '#555' },
  bold: { fontWeight: '700' },
});
