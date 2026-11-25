import React, { useState } from 'react';
import { Modal, Platform, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';
import type { StyleProp, ViewStyle } from 'react-native';
import { sqliteVersion } from './device';

const BUILD = __DEV__ ? 'debug' : 'release';
export const DEVICE = `${Platform.OS} ${Platform.Version} · ${BUILD} · SQLite ${sqliteVersion()}`;

export const colors = {
  bg: '#f6f6f4',
  card: '#ffffff',
  text: '#1b1b1b',
  muted: '#6b6b6b',
  border: '#e2e2de',
  accent: '#1f5eff',
  accentSoft: '#e6edff',
  danger: '#c0262d',
  ok: '#17803d',
  warn: '#b45309',
  flash: '#fff3b0',
};

export const mono = Platform.select({ ios: 'Menlo', default: 'monospace' });

export function Button({
  label,
  onPress,
  disabled,
  kind = 'primary',
  style,
}: {
  label: string;
  onPress: () => void;
  disabled?: boolean;
  kind?: 'primary' | 'plain' | 'active' | 'danger';
  style?: StyleProp<ViewStyle>;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      onPress={onPress}
      disabled={disabled}
      style={({ pressed }) => [
        styles.button,
        styles[kind],
        disabled && styles.disabled,
        pressed && styles.pressed,
        style,
      ]}
    >
      <Text style={[styles.buttonText, kind === 'plain' && styles.plainText]} numberOfLines={1}>
        {label}
      </Text>
    </Pressable>
  );
}

/** A small toggle button: the chips of the filters and the segmented controls. */
export function Chip({ label, on, onPress }: { label: string; on: boolean; onPress: () => void }) {
  return (
    <Pressable onPress={onPress} style={[styles.chip, on && styles.chipOn]} hitSlop={4}>
      <Text style={[styles.chipText, on && styles.chipTextOn]}>{label}</Text>
    </Pressable>
  );
}

export function Segmented<T extends string | number>({
  options,
  value,
  onChange,
}: {
  options: readonly T[];
  value: T;
  onChange: (value: T) => void;
}) {
  return (
    <View style={styles.row}>
      {options.map((option) => (
        <Chip key={String(option)} label={String(option)} on={option === value} onPress={() => onChange(option)} />
      ))}
    </View>
  );
}

export function Check({ label, value, onChange }: { label: string; value: boolean; onChange: (v: boolean) => void }) {
  return (
    <Pressable onPress={() => onChange(!value)} style={styles.check} hitSlop={4}>
      <View style={[styles.box, value && styles.boxOn]}>{value && <Text style={styles.tick}>✓</Text>}</View>
      <Text style={styles.checkText}>{label}</Text>
    </Pressable>
  );
}

export function NumField({ label, value, onChange }: { label: string; value: number; onChange: (n: number) => void }) {
  return (
    <View style={styles.field}>
      <Text style={styles.fieldLabel}>{label}</Text>
      <TextInput
        style={styles.input}
        keyboardType="number-pad"
        defaultValue={String(value)}
        onEndEditing={(e) => {
          const n = Number(e.nativeEvent.text);
          if (Number.isFinite(n) && n >= 0) onChange(n);
        }}
      />
    </View>
  );
}

/**
 * A dropdown: a field showing the picked option, or `placeholder`, that opens the options in a
 * sheet over the screen. Picking one closes it.
 */
export function Select<T>({
  options,
  value,
  placeholder,
  onChange,
  style,
}: {
  options: { value: T; label: string }[];
  value?: T;
  placeholder: string;
  onChange: (value: T) => void;
  style?: StyleProp<ViewStyle>;
}) {
  const [open, setOpen] = useState(false);
  const picked = options.find((o) => o.value === value);
  return (
    <>
      <Pressable onPress={() => setOpen(true)} style={[styles.select, style]} hitSlop={4}>
        <Text style={[styles.selectText, !picked && styles.selectPlaceholder]} numberOfLines={1}>
          {picked ? picked.label : placeholder}
        </Text>
        <Text style={styles.selectArrow}>▾</Text>
      </Pressable>
      <Modal visible={open} transparent animationType="fade" onRequestClose={() => setOpen(false)}>
        <Pressable style={styles.backdrop} onPress={() => setOpen(false)}>
          <View style={styles.menu}>
            <Text style={styles.menuTitle}>{placeholder}</Text>
            <ScrollView>
              {options.map((o, i) => (
                <Pressable
                  key={i}
                  onPress={() => {
                    setOpen(false);
                    onChange(o.value);
                  }}
                  style={({ pressed }) => [styles.option, pressed && styles.optionPressed]}
                >
                  <Text style={[styles.optionText, o === picked && styles.optionPicked]}>
                    {o === picked ? '✓ ' : ''}
                    {o.label}
                  </Text>
                </Pressable>
              ))}
            </ScrollView>
          </View>
        </Pressable>
      </Modal>
    </>
  );
}

export function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <View style={styles.section}>
      <Text style={styles.sectionTitle}>{title}</Text>
      {children}
    </View>
  );
}

export const styles = StyleSheet.create({
  row: { flexDirection: 'row', flexWrap: 'wrap', gap: 6, alignItems: 'center' },
  button: { paddingVertical: 9, paddingHorizontal: 12, borderRadius: 8, alignItems: 'center' },
  primary: { backgroundColor: colors.accent },
  plain: { backgroundColor: colors.card, borderWidth: 1, borderColor: colors.border },
  active: { backgroundColor: colors.ok },
  danger: { backgroundColor: colors.danger },
  disabled: { opacity: 0.4 },
  pressed: { opacity: 0.7 },
  buttonText: { color: 'white', fontWeight: '600', fontSize: 14 },
  plainText: { color: colors.text },
  chip: {
    paddingVertical: 5,
    paddingHorizontal: 10,
    borderRadius: 14,
    borderWidth: 1,
    borderColor: colors.border,
    backgroundColor: colors.card,
  },
  chipOn: { backgroundColor: colors.accent, borderColor: colors.accent },
  chipText: { fontSize: 13, color: colors.text },
  chipTextOn: { color: 'white', fontWeight: '600' },
  check: { flexDirection: 'row', alignItems: 'center', gap: 8, paddingVertical: 4 },
  box: {
    width: 20,
    height: 20,
    borderRadius: 4,
    borderWidth: 1.5,
    borderColor: colors.muted,
    alignItems: 'center',
    justifyContent: 'center',
  },
  boxOn: { backgroundColor: colors.accent, borderColor: colors.accent },
  tick: { color: 'white', fontSize: 13, fontWeight: '700' },
  checkText: { fontSize: 14, color: colors.text, flexShrink: 1 },
  field: { flex: 1, gap: 2 },
  fieldLabel: { fontSize: 12, color: colors.muted },
  input: {
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: 6,
    paddingHorizontal: 8,
    paddingVertical: 6,
    fontSize: 15,
    backgroundColor: colors.card,
    color: colors.text,
  },
  select: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: 8,
    paddingHorizontal: 10,
    paddingVertical: 7,
    backgroundColor: colors.card,
  },
  selectText: { flex: 1, fontSize: 14, color: colors.text },
  selectPlaceholder: { color: colors.muted },
  selectArrow: { fontSize: 12, color: colors.muted },
  backdrop: { flex: 1, backgroundColor: 'rgba(0,0,0,0.35)', justifyContent: 'flex-end' },
  menu: {
    backgroundColor: colors.card,
    borderTopLeftRadius: 14,
    borderTopRightRadius: 14,
    paddingBottom: 28,
    maxHeight: '70%',
  },
  menuTitle: {
    fontSize: 13,
    fontWeight: '700',
    color: colors.muted,
    padding: 14,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderColor: colors.border,
  },
  option: { paddingVertical: 13, paddingHorizontal: 16 },
  optionPressed: { backgroundColor: colors.accentSoft },
  optionText: { fontSize: 15, color: colors.text },
  optionPicked: { color: colors.accent, fontWeight: '600' },
  section: { backgroundColor: colors.card, borderRadius: 10, padding: 12, gap: 8 },
  sectionTitle: { fontSize: 12, fontWeight: '700', color: colors.muted, textTransform: 'uppercase' },
});
