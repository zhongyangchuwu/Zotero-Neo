import type { BindingMap } from '../core/binding-types';
import {
  BINDING_SCHEMA_VERSION,
  BINDINGS_PREFERENCE_KEY,
  type PreferenceReader,
  type PreferenceWriter,
} from '../core/preferences';
import {
  migrateBindingModeOverrides,
  migrateFrozenKeymapOverrides,
  migrateKeySequenceOverrides,
  migrateLegacyBindingOverrides,
  migrateMainDirectPrefixOverrides,
  migrateMainSelectionCommandOverrides,
  migrateMainSpaceSelectionOverrides,
  migrateUnifiedSpaceLeaderOverrides,
  migrateSemanticKeymapOverrides,
  migrateRetiredReaderInsertOverrides,
  migrateShortcutSystemOverrides,
  migrateRetiredShortcutActions,
  migrateTokenSelectionOverrides,
  resolveBindings,
} from './bindings';

export function migrateBindingPreferences(preferences: PreferenceWriter): void {
  const version = preferences.get('bindings.schemaVersion', 0);
  if (version >= BINDING_SCHEMA_VERSION) return;
  const raw = preferences.get(BINDINGS_PREFERENCE_KEY, '');
  const currentActions = migrateRetiredShortcutActions(raw);
  const canonical =
    version >= 8
      ? currentActions
      : version >= 7
        ? migrateBindingModeOverrides(currentActions)
        : migrateLegacyBindingOverrides(currentActions);
  let migrated = canonical;
  if (version < 10) migrated = migrateFrozenKeymapOverrides(migrated);
  if (version < 11) migrated = migrateSemanticKeymapOverrides(migrated);
  if (version < 12) migrated = migrateMainDirectPrefixOverrides(migrated);
  if (version < 13) migrated = migrateKeySequenceOverrides(migrated);
  if (version < 14) migrated = migrateMainSpaceSelectionOverrides(migrated);
  if (version < 15) migrated = migrateUnifiedSpaceLeaderOverrides(migrated);
  if (version < 16) migrated = migrateMainSelectionCommandOverrides(migrated);
  if (version < 17) migrated = migrateRetiredReaderInsertOverrides(migrated);
  if (version < 18) migrated = migrateShortcutSystemOverrides(migrated);
  if (version < 20) migrated = migrateTokenSelectionOverrides(migrated);
  if (migrated !== raw) preferences.set(BINDINGS_PREFERENCE_KEY, migrated);
  preferences.set('bindings.schemaVersion', BINDING_SCHEMA_VERSION);
}

export function bindingsFromPreferences(preferences: PreferenceReader): BindingMap {
  return resolveBindings(preferences.get(BINDINGS_PREFERENCE_KEY, ''));
}
