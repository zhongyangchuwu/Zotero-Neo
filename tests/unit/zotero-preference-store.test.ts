import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  APPEARANCE_CUSTOM_CSS_KEY,
  migrateAppearancePreferences,
} from '../../src/core/appearance-preferences';
import { ZoteroPreferenceStore } from '../../src/platform/zotero-preference-store';

const PREFIX = 'extensions.zotero-neo';
const LEGACY_CSS = 'picker.customCss';

type GeckoPreference = { boolean: boolean; number: number; string: string };
type PreferenceValue = GeckoPreference[keyof GeckoPreference];

function fixture(initial: Record<string, PreferenceValue> = {}, unreadable: string[] = []) {
  const values = new Map(
    Object.entries(initial).map(([key, value]) => [`${PREFIX}.${key}`, value]),
  );
  const failures = new Set(unreadable.map((key) => `${PREFIX}.${key}`));
  function read<T extends keyof GeckoPreference>(key: string, type: T): GeckoPreference[T] {
    const value = values.get(key);
    if (failures.has(key) || typeof value !== type) throw new Error(`Unable to read ${key}`);
    return value as GeckoPreference[T];
  }
  vi.stubGlobal('Services', {
    prefs: {
      getPrefType(key: string) {
        const type = typeof values.get(key);
        if (type === 'boolean') return 128;
        if (type === 'number') return 64;
        if (type === 'string') return 32;
        return 0;
      },
      getBoolPref: (key: string) => read(key, 'boolean'),
      getIntPref: (key: string) => read(key, 'number'),
      getStringPref: (key: string) => read(key, 'string'),
      setStringPref: (key: string, value: string) => values.set(key, value),
      clearUserPref: (key: string) => values.delete(key),
    },
  });
  return new ZoteroPreferenceStore();
}

afterEach(() => vi.unstubAllGlobals());

describe('Zotero preference reads', () => {
  it('uses the fallback type instead of the stored type', () => {
    const store = fixture({ bool: false, int: 0, text: 'false' });
    expect(store.get('text', true)).toBe(true);
    expect(store.get('bool', 42)).toBe(42);
    expect(store.get('int', 'default')).toBe('default');
    expect(store.getString('int')).toBeUndefined();
  });

  it('uses defaults when values are missing or their Gecko reads fail', () => {
    const store = fixture({ bool: true, int: 42, text: 'saved' }, ['bool', 'int', 'text']);
    expect(store.get('missing', false)).toBe(false);
    expect(store.get('missing', 0)).toBe(0);
    expect(store.get('missing', 'default')).toBe('default');
    expect(store.getString('missing')).toBeUndefined();
    expect(store.get('bool', false)).toBe(false);
    expect(store.get('int', 0)).toBe(0);
    expect(store.get('text', 'default')).toBe('default');
    expect(store.getString('text')).toBeUndefined();
  });

  it('keeps valid false, zero, and empty strings', () => {
    const store = fixture({ bool: false, int: 0, text: '' });
    expect(store.get('bool', true)).toBe(false);
    expect(store.get('int', 42)).toBe(0);
    expect(store.get('text', 'default')).toBe('');
    expect(store.getString('text')).toBe('');
  });
});

describe('Legacy CSS migration through the Zotero store', () => {
  it('does not create canonical CSS from a wrong-type legacy value', () => {
    const store = fixture({ [LEGACY_CSS]: false });
    migrateAppearancePreferences(store);
    expect(store.has(APPEARANCE_CUSTOM_CSS_KEY)).toBe(false);
    expect(store.has(LEGACY_CSS)).toBe(false);
  });

  it('does not create canonical CSS when reading the legacy value fails', () => {
    const store = fixture({ [LEGACY_CSS]: '.neo-settings { color: red; }' }, [LEGACY_CSS]);
    migrateAppearancePreferences(store);
    expect(store.has(APPEARANCE_CUSTOM_CSS_KEY)).toBe(false);
  });

  it('copies an explicitly empty legacy string', () => {
    const store = fixture({ [LEGACY_CSS]: '' });
    migrateAppearancePreferences(store);
    expect(store.getString(APPEARANCE_CUSTOM_CSS_KEY)).toBe('');
    expect(store.has(LEGACY_CSS)).toBe(false);
  });

  it('keeps canonical CSS even when it is explicitly empty', () => {
    const store = fixture({
      [APPEARANCE_CUSTOM_CSS_KEY]: '',
      [LEGACY_CSS]: '.neo-settings { color: red; }',
    });
    migrateAppearancePreferences(store);
    expect(store.getString(APPEARANCE_CUSTOM_CSS_KEY)).toBe('');
    expect(store.has(LEGACY_CSS)).toBe(false);
  });
});
