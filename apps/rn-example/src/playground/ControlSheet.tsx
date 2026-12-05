import React from 'react';
import { Modal, ScrollView, StyleSheet, Text, View } from 'react-native';
import { formatBytes, freeBytesOf, LOADS } from '@sqlive/bench';
import type { LoadConfig, LoadState, MetricGroup, SizeDetail } from '@sqlive/bench';
import type { WindowMode } from '@sqlive/bench/react';
import { SafeAreaView } from 'react-native-safe-area-context';
import type { Mode } from '../device';
import { MODE_HINTS, MODES } from '../device';
import { Button, Check, colors, mono, NumField, Section, Segmented } from '../ui';

export type SeedConfig = { tasks: number; withComments: number; perTask: number };
export type ViewOptions = {
  pageSize: number;
  windowMode: WindowMode;
  throttleMs: number;
  filterChurn: boolean;
  verify: boolean;
  flash: boolean;
  showComments: boolean;
};

/** The web bench's sidebar, as a sheet: data, sustained load, live query options, metrics, log. */
export function ControlSheet({
  visible,
  onClose,
  mode,
  onMode,
  busy,
  seed,
  onSeedConfig,
  actions,
  load,
  onLoadConfig,
  running,
  onToggleLoad,
  onStopAll,
  view,
  onView,
  groups,
  size,
  onCompact,
  log,
}: {
  visible: boolean;
  onClose: () => void;
  mode: Mode;
  onMode: (mode: Mode) => void;
  busy: boolean;
  seed: SeedConfig;
  onSeedConfig: (seed: SeedConfig) => void;
  actions: { label: string; run: () => void }[];
  load: LoadConfig;
  onLoadConfig: (load: LoadConfig) => void;
  running: LoadState[];
  onToggleLoad: (kind: LoadState['kind']) => void;
  onStopAll: () => void;
  view: ViewOptions;
  onView: (view: ViewOptions) => void;
  groups: MetricGroup[];
  size?: SizeDetail;
  onCompact: () => void;
  log: string[];
}) {
  const setView = (patch: Partial<ViewOptions>) => onView({ ...view, ...patch });
  return (
    <Modal visible={visible} animationType="slide" presentationStyle="pageSheet" onRequestClose={onClose}>
      <SafeAreaView style={s.screen} edges={['bottom']}>
        <View style={s.header}>
          <Text style={s.title}>Controls</Text>
          <Button label="Done" kind="plain" onPress={onClose} />
        </View>
        <ScrollView contentContainerStyle={s.content} keyboardShouldPersistTaps="handled">
          <Section title="Driver">
            <Segmented options={MODES} value={mode} onChange={onMode} />
            <Text style={s.hint}>
              op-sqlite {mode}: {MODE_HINTS[mode]}. Switching reopens the database.
            </Text>
          </Section>

          <Section title="Data">
            <View style={s.fields}>
              <NumField label="Tasks" value={seed.tasks} onChange={(tasks) => onSeedConfig({ ...seed, tasks })} />
              <NumField
                label="With comments"
                value={seed.withComments}
                onChange={(withComments) => onSeedConfig({ ...seed, withComments })}
              />
              <NumField
                label="Comments/task"
                value={seed.perTask}
                onChange={(perTask) => onSeedConfig({ ...seed, perTask })}
              />
            </View>
            <View style={s.buttons}>
              {actions.map((action) => (
                <Button key={action.label} label={action.label} onPress={action.run} disabled={busy} kind="plain" />
              ))}
            </View>
          </Section>

          <Section title="Sustained load">
            <View style={s.fields}>
              <NumField label="Events/s" value={load.rate} onChange={(rate) => onLoadConfig({ ...load, rate })} />
              <NumField
                label="Seconds"
                value={load.seconds}
                onChange={(seconds) => onLoadConfig({ ...load, seconds })}
              />
              <NumField
                label="Hot tasks"
                value={load.hotTasks}
                onChange={(hotTasks) => onLoadConfig({ ...load, hotTasks })}
              />
            </View>
            <Check
              label="await every write (off = fire and forget, group commit)"
              value={load.awaitWrites}
              onChange={(awaitWrites) => onLoadConfig({ ...load, awaitWrites })}
            />
            {LOADS.map((item) => {
              const state = running.find((r) => r.kind === item.kind);
              return (
                <View key={item.kind} style={s.load}>
                  <Button
                    label={state ? `■ ${item.label} ${state.done}/${state.total}` : `▶ ${item.label}`}
                    kind={state ? 'active' : 'primary'}
                    onPress={() => onToggleLoad(item.kind)}
                  />
                  <Text style={s.hint}>{item.hint}</Text>
                </View>
              );
            })}
            <Button label="Stop all" kind="danger" onPress={onStopAll} disabled={!running.length} />
          </Section>

          <Section title="Live query / render">
            <Text style={s.label}>Page size</Text>
            <Segmented
              options={[20, 50, 100, 200]}
              value={view.pageSize}
              onChange={(pageSize) => setView({ pageSize })}
            />
            <Text style={s.label}>Task window</Text>
            <Segmented
              options={['range', 'grow'] as const}
              value={view.windowMode}
              onChange={(windowMode) => setView({ windowMode })}
            />
            <Text style={s.label}>throttleMs</Text>
            <Segmented
              options={[0, 16, 50, 100, 250]}
              value={view.throttleMs}
              onChange={(throttleMs) => setView({ throttleMs })}
            />
            <Check
              label="random filter every 500 ms"
              value={view.filterChurn}
              onChange={(filterChurn) => setView({ filterChurn })}
            />
            <Check
              label="verify (compare the fast path with SQL, slower)"
              value={view.verify}
              onChange={(verify) => setView({ verify })}
            />
            <Check label="flash rows that re-render" value={view.flash} onChange={(flash) => setView({ flash })} />
            <Check
              label="subscribe to the comment list"
              value={view.showComments}
              onChange={(showComments) => setView({ showComments })}
            />
          </Section>

          {groups.map((group) => (
            <Section key={group.title} title={group.title}>
              {group.rows.map(([label, value, warn]) => (
                <View key={label} style={s.metric}>
                  <Text style={s.metricLabel}>{label}</Text>
                  <Text style={[s.metricValue, warn && s.warn]}>{value}</Text>
                </View>
              ))}
            </Section>
          ))}

          {size && (
            <Section title="Size detail">
              {size.lines.map((line, i) => (
                <View key={i} style={s.metric}>
                  <Text style={line.depth ? [s.metricLabel, s.sizePart] : s.sizeHead}>{line.label}</Text>
                  <Text style={s.metricValue}>
                    {formatBytes(line.bytes)} · {line.share}
                  </Text>
                </View>
              ))}
              {size.note && <Text style={s.hint}>{size.note}</Text>}
              <Button
                label={busy ? 'Working…' : `Compact (${formatBytes(freeBytesOf(size))} free)`}
                kind="plain"
                disabled={busy || !freeBytesOf(size)}
                onPress={onCompact}
              />
            </Section>
          )}

          <Section title="Log">
            {log.map((line, i) => (
              <Text key={i} style={s.log}>
                {line}
              </Text>
            ))}
          </Section>
        </ScrollView>
      </SafeAreaView>
    </Modal>
  );
}

const s = StyleSheet.create({
  screen: { flex: 1, backgroundColor: colors.bg },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    padding: 14,
    backgroundColor: colors.card,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderColor: colors.border,
  },
  title: { fontSize: 17, fontWeight: '700', color: colors.text },
  content: { padding: 12, gap: 12 },
  fields: { flexDirection: 'row', gap: 8 },
  buttons: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  load: { gap: 2 },
  label: { fontSize: 12, color: colors.muted },
  hint: { fontSize: 12, color: colors.muted },
  metric: { flexDirection: 'row', justifyContent: 'space-between', gap: 8 },
  metricLabel: { fontSize: 13, color: colors.muted, flexShrink: 1 },
  metricValue: { fontSize: 13, color: colors.text, fontFamily: mono },
  warn: { color: colors.warn, fontWeight: '700' },
  log: { fontSize: 11, fontFamily: mono, color: colors.text },
  sizeHead: { fontSize: 13, fontWeight: '600', color: colors.text, flexShrink: 1 },
  sizePart: { paddingLeft: 12 },
});
