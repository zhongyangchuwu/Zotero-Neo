import {
  OPTIONAL_MODULE_DEFAULTS,
  modulePreferenceKey,
  type ModuleFlags,
  type OptionalModuleId,
} from '../../src/core/module-catalog';
import type { PreferenceReader } from '../../src/core/preferences';

/** Captures applied requests without using the shared Zotero process state. */
export function appliedModuleFlags(preferences: PreferenceReader): ModuleFlags {
  const read = (id: OptionalModuleId) =>
    preferences.get(modulePreferenceKey(id), OPTIONAL_MODULE_DEFAULTS[id]);
  return Object.freeze({ 'reader-hints': read('reader-hints'), extensions: read('extensions') });
}
