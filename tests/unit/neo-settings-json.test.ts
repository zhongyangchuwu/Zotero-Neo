import { describe, expect, it } from 'vitest';
import {
  BINDING_SCHEMA_VERSION,
  scrollModeFromPreferences,
  type PreferencePresenceReader,
} from '../../src/core/preferences';
import {
  MAX_SETTINGS_BYTES,
  exportSettingsJSON,
  prepareSettingsImport,
  type SettingsJSONPreferences,
} from '../../src/settings-snapshots/json';

type Value = Parameters<SettingsJSONPreferences['write']>[1];
function preferences(initial: Record<string, Value> = {}) {
  const values = new Map(Object.entries(initial));
  const writes: string[] = [];
  const port: SettingsJSONPreferences = {
    read: (key) => values.get(key),
    write(key, value) {
      writes.push(key);
      values.set(key, value);
    },
    clear(key) {
      writes.push(key);
      values.delete(key);
    },
  };
  return { port, values, writes };
}

const set = (key: string, value: unknown) => ({ key, state: { kind: 'set', value } });
const reset = (key: string) => ({ key, state: { kind: 'reset' } });
const section = (adapterID: string, entries: unknown[]) => ({
  adapterID,
  entries,
  schemaVersion: 1,
  sourceVersion: '1',
});
const versions = { neo: '1', zotero: '8' };
function document(sections: unknown[]) {
  return JSON.stringify({
    format: 'zotero-neo-settings',
    schemaVersion: 1,
    createdAt: '2026-01-01T00:00:00Z',
    producer: { name: 'Zotero Neo', version: versions.neo },
    zoteroVersion: versions.zotero,
    sections,
    extensions: { notRead: true },
  });
}
const neo = (...entries: unknown[]) => document([section('zotero-neo', entries)]);
const bindings = (schemaVersion: number, overrides: string) =>
  set('bindings', { schemaVersion, overrides });

describe('Neo settings JSON', () => {
  it('exports only portable Neo preferences and round-trips false, zero and empty string', () => {
    const source = preferences({
      'picker.mouse.enabled': false,
      'keyGuide.delayMs': 0,
      'appearance.customCss': '',
      'modules.reader-hints.enabled': false,
      'extensions.zotero.sync.username': 'native-account',
      'interaction.defaultsVersion': 1,
      'bindings.schemaVersion': BINDING_SCHEMA_VERSION,
      'appearance.interaction.customThemes': 'https://test.invalid/?token=private',
    });
    const dest = preferences({ 'tags.separator': 'unchanged' });
    const output = exportSettingsJSON(versions, source.port);
    expect(output).not.toMatch(
      /native-account|defaultsVersion|bindings\.schemaVersion|token=private/u,
    );
    const prepared = prepareSettingsImport(output);
    expect(prepared).toMatchObject({ count: 4, ignored: 0 });
    expect(prepared.apply(dest.port)).toEqual({ applied: 4 });
    expect(Object.fromEntries(dest.values)).toEqual({
      'picker.mouse.enabled': false,
      'keyGuide.delayMs': 0,
      'appearance.customCss': '',
      'modules.reader-hints.enabled': false,
      'tags.separator': 'unchanged',
    });
  });

  it('honors explicit reset without treating omitted settings as reset or importing foreign data', () => {
    const dest = preferences({ 'appearance.customCss': 'remove me', 'tags.separator': '/' });
    const text = document([
      section('zotero', [null, { ['__proto__']: 'not inspected' }]),
      section('zotero-neo', [
        reset('appearance.customCss'),
        set('future.setting', { a: [1] }),
        set('interaction.defaultsVersion', 1),
      ]),
      { adapterID: 'plugin.legacy', opaque: true },
    ]);
    const prepared = prepareSettingsImport(text);
    expect(prepared).toMatchObject({ count: 1, ignored: 4 });
    expect(dest.writes).toEqual([]);
    expect(prepared.apply(dest.port)).toEqual({ applied: 1 });
    expect(Object.fromEntries(dest.values)).toEqual({ 'tags.separator': '/' });
  });

  it('uses the legacy Reader scrolling mode immediately after a JSON reset', () => {
    const dest = preferences({ 'scroll.mode': 'follow', smoothScroll: false });
    const reader: PreferencePresenceReader = {
      has: (key) => dest.values.has(key),
      get: <T extends Value>(key: string, fallback: T): T => (dest.port.read(key) ?? fallback) as T,
    };
    expect(scrollModeFromPreferences(reader)).toBe('follow');
    expect(prepareSettingsImport(neo(reset('scroll.mode'))).apply(dest.port)).toEqual({
      applied: 1,
    });
    expect(scrollModeFromPreferences(reader)).toBe('step');
  });

  it.each([
    ['armored AGE', '-----BEGIN AGE ENCRYPTED FILE-----\nabcdef', 'encrypted'],
    ['binary AGE header', 'age-encryption.org/v1\n-> stanza\n\0', 'encrypted'],
    ['not JSON', '{not JSON', 'invalid'],
    ['no Neo section', document([section('zotero', [])]), 'no-neo'],
  ])('reports a stable error for %s', (_label, text, code) => {
    expect(() => prepareSettingsImport(text)).toThrow(expect.objectContaining({ code }));
  });

  it('measures UTF-8 bytes instead of UTF-16 code units', () => {
    const oversized = '"' + '🦉'.repeat(MAX_SETTINGS_BYTES / 4) + '"';
    expect(() => prepareSettingsImport(oversized)).toThrow(
      expect.objectContaining({ code: 'oversized' }),
    );
  });

  it.each([
    ['out of range', set('scrollStep', 501)],
    ['not signed 32-bit', set('keyGuide.delayMs', 2 ** 31)],
    ['non-integer', set('scrollStep', 10.5)],
    ['incorrect primitive type', set('keyGuide.enabled', 1)],
    ['duplicate key', reset('picker.mouse.enabled')],
    ['dangerous key', reset('future.__proto__.value')],
    ['absolute key', set('extensions.zotero-neo.scrollStep', 50)],
    ['dangerous value', set('future.setting', { ['constructor']: 1 })],
    ['credential URL', set('appearance.customCss', 'url(https://user:private@test.invalid/file)')],
    ['unknown binding action', bindings(BINDING_SCHEMA_VERSION, '{"main-normal:x":"constructor"}')],
    ['broken binding JSON', bindings(11, '{"reader-normal:<":"scrollDown')],
    ['unknown binding mode', bindings(11, '{"constructor:<":"scrollDown"}')],
    ['modern literal <', bindings(BINDING_SCHEMA_VERSION, '{"reader-normal:<":"scrollDown"}')],
    ['unknown inactive action', bindings(11, '{"reader-insert:<":"notAnAction"}')],
    [
      'duplicate binding after legacy normalization',
      bindings(11, '{"normal:<":null,"reader-normal:<lt>":null}'),
    ],
    [
      'duplicate binding key',
      bindings(BINDING_SCHEMA_VERSION, '{"main-normal:x":null,"main-normal:x":null}'),
    ],
  ])('rejects an invalid final entry (%s) before applying any setting', (_label, entry) => {
    const dest = preferences();
    expect(() =>
      prepareSettingsImport(neo(set('picker.mouse.enabled', false), entry)).apply(dest.port),
    ).toThrow(
      expect.objectContaining({
        code: 'invalid',
        message: 'This is not a valid Neo settings file.',
      }),
    );
    expect(dest.writes).toEqual([]);
  });

  it('rejects duplicate JSON members even when the decoded names use different escapes', () => {
    const text = neo(set('picker.mouse.enabled', false)).replace(
      '"key":',
      '"\\u006bey":"constructor","key":',
    );
    expect(() => prepareSettingsImport(text)).toThrow(expect.objectContaining({ code: 'invalid' }));
  });

  it('migrates legacy bindings and their unbindings as one portable entry, then clears both on reset', () => {
    const dest = preferences({ 'bindings.schemaVersion': 19 });
    const legacy = bindings(
      21,
      '{"main-normal:<F9>":"openSettingsTransfer","main-normal:<F10>":null}',
    );
    const prepared = prepareSettingsImport(neo(legacy, set('bindings.schemaVersion', 0)));
    expect(prepared).toMatchObject({ count: 1, ignored: 1 });
    expect(prepared.apply(dest.port)).toEqual({ applied: 1 });
    expect(dest.values.get('bindings.schemaVersion')).toBe(BINDING_SCHEMA_VERSION);
    expect(JSON.parse(String(dest.values.get('bindings')))).toEqual({
      'main-normal:<F9>': 'openSettingsSnapshots',
      'main-normal:<F10>': null,
    });
    const copy = preferences();
    expect(prepareSettingsImport(exportSettingsJSON(versions, dest.port)).apply(copy.port)).toEqual(
      { applied: 1 },
    );
    expect(copy.values).toEqual(dest.values);
    expect(prepareSettingsImport(neo(reset('bindings'))).apply(copy.port)).toEqual({ applied: 1 });
    expect(copy.values.has('bindings')).toBe(false);
    expect(copy.values.has('bindings.schemaVersion')).toBe(false);
  });

  it('reads schema-11 keys with the old grammar on both import and export', () => {
    const overrides =
      '{"normal:<":"scrollDown","normal:ctrl+F10":"scrollUp","reader-insert:<":null,"main: ff":null}';
    const source = preferences({ 'bindings.schemaVersion': 11, bindings: overrides });
    for (const input of [neo(bindings(11, overrides)), exportSettingsJSON(versions, source.port)]) {
      const dest = preferences();
      expect(prepareSettingsImport(input).apply(dest.port)).toEqual({ applied: 1 });
      expect(dest.values.get('bindings.schemaVersion')).toBe(BINDING_SCHEMA_VERSION);
      expect(JSON.parse(String(dest.values.get('bindings')))).toEqual({
        'reader-normal:<lt>': 'scrollDown',
        'reader-normal:<C-F10>': 'scrollUp',
        'main-normal:<Space>ff': null,
      });
    }
    expect(source.values.get('bindings')).toBe(overrides);
    expect(source.writes).toEqual([]);
  });

  it('recognizes retired action IDs even in a current-schema snapshot', () => {
    const dest = preferences();
    const raw =
      '{"main-normal:x":"manageItemAttributes","main-normal:<F9>":"openSettingsTransfer","main-normal:j":null}';

    expect(
      prepareSettingsImport(neo(bindings(BINDING_SCHEMA_VERSION, raw))).apply(dest.port),
    ).toEqual({ applied: 1 });
    expect(JSON.parse(String(dest.values.get('bindings')))).toEqual({
      'main-normal:<F9>': 'openSettingsSnapshots',
      'main-normal:j': null,
    });
  });

  it('preserves effective portable bindings over export and repeated import from every supported schema', () => {
    for (let version = 0; version <= BINDING_SCHEMA_VERSION; version++) {
      const overrides = JSON.stringify({
        'reader-normal:gc': 'copyIdentifier',
        'reader-normal:yy': null,
        'main-normal:<Space>ff': null,
        'main-normal:<C-F10>': 'findNotes',
        'reader-select:h': null,
      });
      const source = preferences({ 'bindings.schemaVersion': version, bindings: overrides });
      const direct = preferences();
      const throughExport = preferences();
      const input = prepareSettingsImport(neo(bindings(version, overrides)));
      expect(input.apply(direct.port)).toEqual({ applied: 1 });
      const exported = exportSettingsJSON(versions, source.port);
      expect(prepareSettingsImport(exported).apply(throughExport.port)).toEqual({ applied: 1 });
      expect(throughExport.values).toEqual(direct.values);
      const once = new Map(direct.values);
      expect(
        prepareSettingsImport(exportSettingsJSON(versions, direct.port)).apply(direct.port),
      ).toEqual({ applied: 1 });
      expect(direct.values).toEqual(once);
      expect(JSON.parse(String(direct.values.get('bindings')))).toMatchObject({
        'main-normal:<C-F10>': 'findNotes',
        'reader-normal:gc': 'copyTarget',
      });
      expect(source.writes).toEqual([]);
    }
  });

  it.each(['set', 'reset'])(
    'retains the prior binding pair on failed schema %s without undoing earlier entries',
    (mode) => {
      const original = { bindings: '{"main: enter":"findNotes"}', 'bindings.schemaVersion': 11 };
      const dest = preferences(original);
      const apply = prepareSettingsImport(
        neo(
          set('keyGuide.enabled', false),
          mode === 'reset'
            ? reset('bindings')
            : bindings(BINDING_SCHEMA_VERSION, '{"reader-normal:j":null}'),
        ),
      );
      const write = dest.port.write;
      const clear = dest.port.clear;
      dest.port.write = (key, value) => {
        if (key === 'bindings.schemaVersion') throw new Error('locked');
        write(key, value);
      };
      dest.port.clear = (key) => {
        if (key === 'bindings.schemaVersion') throw new Error('locked');
        clear(key);
      };
      expect(apply.apply(dest.port)).toEqual({ applied: 1, failedKey: 'bindings' });
      expect(Object.fromEntries(dest.values)).toEqual({ ...original, 'keyGuide.enabled': false });
    },
  );

  it.each(['bindings', 'bindings.schemaVersion'])(
    'stops after a write to %s fails readback',
    (blocked) => {
      const dest = preferences();
      const write = dest.port.write;
      dest.port.write = (key, value) => {
        if (key === blocked) throw new Error('Preference failed readback');
        write(key, value);
      };
      const prepared = prepareSettingsImport(
        neo(
          set('keyGuide.enabled', false),
          bindings(BINDING_SCHEMA_VERSION, ''),
          set('tags.separator', '#'),
        ),
      );
      expect(prepared.apply(dest.port)).toEqual({ applied: 1, failedKey: 'bindings' });
      expect(dest.values.get('keyGuide.enabled')).toBe(false);
      expect(dest.values.has('bindings')).toBe(false);
      expect(dest.values.has('bindings.schemaVersion')).toBe(false);
      expect(dest.values.has('tags.separator')).toBe(false);
    },
  );
});
