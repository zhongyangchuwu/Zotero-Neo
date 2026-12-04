import type { BindingSnapshot } from '../core/binding-types';
import {
  BINDING_SCHEMA_VERSION,
  BINDINGS_PREFERENCE_KEY,
  type PreferenceReader,
  type PreferenceWriter,
} from '../core/preferences';
import { migrateBindingOverrides, resolveBindings } from './bindings';

export function migrateBindingPreferences(preferences: PreferenceWriter): void {
  const version = preferences.get('bindings.schemaVersion', 0);
  if (version >= BINDING_SCHEMA_VERSION) return;
  const raw = preferences.get(BINDINGS_PREFERENCE_KEY, '');
  const migrated = migrateBindingOverrides(version, raw);
  if (migrated !== raw) preferences.set(BINDINGS_PREFERENCE_KEY, migrated);
  preferences.set('bindings.schemaVersion', BINDING_SCHEMA_VERSION);
}

export function bindingsFromPreferences(preferences: PreferenceReader): BindingSnapshot {
  return resolveBindings(preferences.get(BINDINGS_PREFERENCE_KEY, ''));
}
