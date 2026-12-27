import type { BindingSnapshot } from '../core/binding-types';
import {
  BINDING_SCHEMA_VERSION,
  BINDING_VERSION_KEY,
  BINDINGS_PREFERENCE_KEY,
  DEFAULT_LEADER,
  LEADER_PREFERENCE_KEY,
  type PreferenceReader,
  type PreferenceWriter,
} from '../core/preferences';
import {
  encodeBindingOverrides,
  migrateBindingOverrides,
  normalizeLeader,
  resolveBindings,
} from './bindings';

function writeOverrides(preferences: PreferenceWriter, raw: string): void {
  preferences.set(BINDINGS_PREFERENCE_KEY, raw);
  if (preferences.get(BINDINGS_PREFERENCE_KEY, raw === '\0' ? '' : '\0') !== raw)
    throw new Error('Binding overrides did not persist');
}

export function migrateBindingPreferences(preferences: PreferenceWriter): void {
  const version = preferences.get(BINDING_VERSION_KEY, 0);
  if (version >= BINDING_SCHEMA_VERSION) return;
  const raw = preferences.get(BINDINGS_PREFERENCE_KEY, '');
  const migrated = migrateBindingOverrides(version, raw);
  try {
    if (migrated !== raw) {
      writeOverrides(preferences, migrated);
      // A preference observer may have published another schema during the payload write.
      if (preferences.get(BINDING_VERSION_KEY, 0) !== version)
        throw new Error('Binding schema changed during migration');
    }
    preferences.set(BINDING_VERSION_KEY, BINDING_SCHEMA_VERSION);
    if (preferences.get(BINDING_VERSION_KEY, 0) !== BINDING_SCHEMA_VERSION)
      throw new Error('Binding schema did not persist');
  } catch (error) {
    // A setter can report failure after storing the payload. Restore only our
    // still-unpublished pair; replaying a migrated chord as legacy is unsafe.
    if (
      migrated !== raw &&
      preferences.get(BINDING_VERSION_KEY, 0) === version &&
      preferences.get(BINDINGS_PREFERENCE_KEY, '') === migrated
    )
      writeOverrides(preferences, raw);
    throw error;
  }
}

export function saveBindings(preferences: PreferenceWriter, bindings: BindingSnapshot): void {
  const version = preferences.get(BINDING_VERSION_KEY, 0);
  if (version > BINDING_SCHEMA_VERSION) throw new Error('Unsupported binding schema');
  // A settings reset can remove both keys while the editor remains open.
  if (version < BINDING_SCHEMA_VERSION) migrateBindingPreferences(preferences);
  writeOverrides(preferences, encodeBindingOverrides(bindings, configuredLeader(preferences)));
}

export function configuredLeader(preferences: PreferenceReader): string {
  return normalizeLeader(preferences.get(LEADER_PREFERENCE_KEY, DEFAULT_LEADER));
}

export function bindingsFromPreferences(preferences: PreferenceReader): BindingSnapshot {
  return resolveBindings(
    preferences.get(BINDINGS_PREFERENCE_KEY, ''),
    configuredLeader(preferences),
  );
}
