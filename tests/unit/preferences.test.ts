import { describe, expect, it } from 'vitest';
import { BindingSnapshot } from '../../src/core/binding-types';

import { KEY_GUIDE_CONFIG } from '../../src/core/key-guide';
import { advanceInput } from '../../src/input/engine';
import { DEFAULT_BINDINGS } from '../../src/input/bindings';
import { guideEntries } from '../../src/input/key-guide';
import { bindingSequenceTokens } from '../../src/input/key-sequence';

import {
  BINDING_SCHEMA_VERSION,
  DEFAULT_TAG_SEPARATOR,
  KEY_GUIDE_DELAY_PREFERENCE_KEY,
  KEY_GUIDE_ENABLED_PREFERENCE_KEY,
  KEY_GUIDE_FONT_SIZE_PREFERENCE_KEY,
  LANGUAGE_PREFERENCE_KEY,
  LEADER_PREFERENCE_KEY,
  PICKER_MOUSE_ENABLED_PREFERENCE_KEY,
  READER_SCROLL_MODE_PREFERENCE_KEY,
  TAG_SEPARATOR_PREFERENCE_KEY,
  configuredNeoLanguage,
  keyGuideConfig,
  migrateInteractionPreferences,
  neoCommandLanguage,
  normalizeKeyGuideNumber,
  migrateReaderPreferences,
  pickerMouseEnabled,
  readerDefaultHighlightColor,
  readerMarksPersist,
  readerVisualEnabled,
  readerScrollConfig,
  readerScrollNumber,
  scrollModeFromPreferences,
  tagSeparatorFromPreferences,
  type PreferenceWriter,
} from '../../src/core/preferences';
import {
  bindingsFromPreferences,
  migrateBindingPreferences,
  saveBindings,
} from '../../src/input/binding-preferences';

class TestPreferences implements PreferenceWriter {
  readonly writes: Array<readonly [string, boolean | number | string]> = [];
  failKey: string | null = null;
  private readonly values: Record<string, boolean | number | string>;
  constructor(values: Readonly<Record<string, boolean | number | string>>) {
    this.values = { ...values };
  }
  has(key: string): boolean {
    return Object.hasOwn(this.values, key);
  }

  get(key: string, fallback: boolean): boolean;
  get(key: string, fallback: number): number;
  get(key: string, fallback: string): string;
  get(key: string, fallback: boolean | number | string): boolean | number | string {
    return this.values[key] ?? fallback;
  }
  set(key: string, value: boolean | number | string): void {
    if (key === this.failKey) throw new Error('Write failed');
    this.values[key] = value;
    this.writes.push([key, value]);
  }
  clear(key: string): void {
    delete this.values[key];
  }
}

describe('configurable leader', () => {
  it('moves defaults and their tombstones without moving explicit shortcuts', () => {
    const preferences = new TestPreferences({
      [LEADER_PREFERENCE_KEY]: ';',
      bindings: '{"main-normal:<Space>ff":null,"main-normal:<Space>x":"openNeoSettings"}',
    });
    const configured = bindingsFromPreferences(preferences);
    expect(configured.bindings['main-normal:;ff']).toBeUndefined();
    expect(configured.bindings['main-normal:;fc']).toBe('findCollectionItems');
    expect(configured.bindings['reader-normal:;fc']).toBe('findCollectionItems');
    expect(configured.bindings['main-normal:<Space>fc']).toBeUndefined();
    expect(configured.bindings['main-normal:<Space>x']).toBe('openNeoSettings');
    expect(
      guideEntries(configured, 'main-normal', bindingSequenceTokens(';')!, 'en'),
    ).toContainEqual({ key: 'f', label: 'Find', isGroup: true });
  });

  it('persists unbinding a moved default when the leader changes again', () => {
    const preferences = new TestPreferences({
      [LEADER_PREFERENCE_KEY]: ';',
      'bindings.schemaVersion': BINDING_SCHEMA_VERSION,
    });
    const configured = bindingsFromPreferences(preferences);
    saveBindings(
      preferences,
      new BindingSnapshot(
        configured.entries.filter((entry) => entry.key !== 'main-normal:;fc'),
        configured.leader,
      ),
    );
    preferences.set(LEADER_PREFERENCE_KEY, '<C-Space>');
    const next = bindingsFromPreferences(preferences);
    expect(next.bindings['main-normal:<C-Space>fc']).toBeUndefined();
    expect(next.bindings['main-normal:<C-Space>ff']).toBe('findAllItems');
  });
});

describe('advanced preferences', () => {
  it('normalizes the configured command language and otherwise follows the host locale', () => {
    const automatic = new TestPreferences({});
    expect(configuredNeoLanguage(automatic)).toBe('');
    expect(neoCommandLanguage(automatic, 'zh-TW')).toBe('zh-CN');

    const explicit = new TestPreferences({ [LANGUAGE_PREFERENCE_KEY]: 'en' });
    expect(configuredNeoLanguage(explicit)).toBe('en');
    expect(neoCommandLanguage(explicit, 'zh-CN')).toBe('en');

    const invalid = new TestPreferences({ [LANGUAGE_PREFERENCE_KEY]: 'fr' });
    expect(configuredNeoLanguage(invalid)).toBe('');
    expect(neoCommandLanguage(invalid, 'en-US')).toBe('en');
  });

  it('uses slash for tag namespaces while preserving explicit flat and custom separators', () => {
    expect(tagSeparatorFromPreferences(new TestPreferences({}))).toBe(DEFAULT_TAG_SEPARATOR);
    expect(
      tagSeparatorFromPreferences(new TestPreferences({ [TAG_SEPARATOR_PREFERENCE_KEY]: '' })),
    ).toBe('');
    expect(
      tagSeparatorFromPreferences(new TestPreferences({ [TAG_SEPARATOR_PREFERENCE_KEY]: '::' })),
    ).toBe('::');
  });
});

describe('scroll preferences', () => {
  it('uses follow mode when the configured mode is absent or invalid', () => {
    expect(scrollModeFromPreferences(new TestPreferences({}))).toBe('follow');
    expect(scrollModeFromPreferences(new TestPreferences({ 'scroll.mode': 'freeform' }))).toBe(
      'follow',
    );
  });

  it('migrates a present legacy smooth-scroll preference when scroll mode is absent or invalid', () => {
    expect(scrollModeFromPreferences(new TestPreferences({ smoothScroll: true }))).toBe(
      'trapezoid',
    );
    expect(
      scrollModeFromPreferences(
        new TestPreferences({
          'scroll.mode': 'freeform',
          smoothScroll: true,
        }),
      ),
    ).toBe('trapezoid');
    expect(scrollModeFromPreferences(new TestPreferences({ smoothScroll: false }))).toBe('step');
    expect(
      scrollModeFromPreferences(
        new TestPreferences({
          'scroll.mode': 'freeform',
          smoothScroll: false,
        }),
      ),
    ).toBe('step');
  });

  it('accepts supported scroll modes and resolves a complete smooth-scroll configuration', () => {
    const preferences = new TestPreferences({
      'scroll.mode': 'trapezoid',
      'smoothScroll.initialSpeed': 900,
      'smoothScroll.maxSpeed': 2400,
      'smoothScroll.acceleration': 3100,
      'smoothScroll.deceleration': 4700,
      'smoothScroll.stopOnRelease': true,
      'smoothScroll.followSpeed': 1800,
    });

    expect(scrollModeFromPreferences(preferences)).toBe('trapezoid');
    expect(readerScrollConfig(preferences)).toEqual({
      mode: 'trapezoid',
      initialSpeed: 900,
      maxSpeed: 2400,
      acceleration: 3100,
      deceleration: 4700,
      stopOnRelease: true,
      followSpeed: 1800,
      scrollStep: 60,
    });
  });

  it('keeps maximum speed at least as high as the configured initial speed', () => {
    const preferences = new TestPreferences({
      'smoothScroll.initialSpeed': 2000,
      'smoothScroll.maxSpeed': 1200,
    });

    expect(readerScrollConfig(preferences)).toEqual({
      mode: 'follow',
      initialSpeed: 2000,
      maxSpeed: 2000,
      acceleration: 2600,
      deceleration: 4200,
      stopOnRelease: false,
      followSpeed: 2000,
      scrollStep: 60,
    });
  });

  it('persists the legacy smoothScroll boolean into scroll.mode once', () => {
    const enabled = new TestPreferences({ smoothScroll: true });
    migrateReaderPreferences(enabled);
    expect(enabled.writes).toEqual([[READER_SCROLL_MODE_PREFERENCE_KEY, 'trapezoid']]);
    expect(scrollModeFromPreferences(enabled)).toBe('trapezoid');
    migrateReaderPreferences(enabled);
    expect(enabled.writes).toHaveLength(1);

    const disabled = new TestPreferences({ smoothScroll: false });
    migrateReaderPreferences(disabled);
    expect(disabled.writes).toEqual([[READER_SCROLL_MODE_PREFERENCE_KEY, 'step']]);

    const explicit = new TestPreferences({ 'scroll.mode': 'follow', smoothScroll: true });
    migrateReaderPreferences(explicit);
    expect(explicit.writes).toEqual([]);

    const fresh = new TestPreferences({});
    migrateReaderPreferences(fresh);
    expect(fresh.writes).toEqual([]);
  });

  it('normalizes Reader scroll numbers through one canonical configuration', () => {
    const preferences = new TestPreferences({
      scrollStep: -40,
      'smoothScroll.followSpeed': 9000,
      'smoothScroll.initialSpeed': 2500,
      'smoothScroll.maxSpeed': 100,
      'smoothScroll.acceleration': 50,
      'smoothScroll.deceleration': 20000,
      'smoothScroll.stopOnRelease': true,
    });

    expect(readerScrollConfig(preferences)).toEqual({
      mode: 'follow',
      scrollStep: 10,
      followSpeed: 6000,
      initialSpeed: 2000,
      maxSpeed: 2000,
      acceleration: 100,
      deceleration: 12000,
      stopOnRelease: true,
    });
    preferences.set('scrollStep', Number.NaN);
    preferences.set('smoothScroll.followSpeed', 1234.9);
    expect(readerScrollNumber(preferences, 'scrollStep')).toBe(60);
    expect(readerScrollNumber(preferences, 'followSpeed')).toBe(1234.9);
  });

  it('normalizes Reader mode, marks, and highlight preferences', () => {
    const defaults = new TestPreferences({});
    expect(readerVisualEnabled(defaults)).toBe(true);
    expect(readerMarksPersist(defaults)).toBe(false);
    expect(readerDefaultHighlightColor(defaults)).toBe('yellow');

    const configured = new TestPreferences({
      'mode.visual.enabled': false,
      'marks.persist': true,
      defaultHighlightColor: 'purple',
    });
    expect(readerVisualEnabled(configured)).toBe(false);
    expect(readerMarksPersist(configured)).toBe(true);
    expect(readerDefaultHighlightColor(configured)).toBe('purple');

    expect(
      readerDefaultHighlightColor(new TestPreferences({ defaultHighlightColor: 'orange' })),
    ).toBe('yellow');
  });
});

describe('retired editor preferences', () => {
  it('ignores both former feature flags and preserves current interaction preferences', () => {
    const preferences = new TestPreferences({
      'noteEditor.enabled': true,
      'annotationCommentEditor.enabled': false,
      'mode.insert.enabled': true,
      'scroll.mode': 'step',
      'picker.mouse.enabled': true,
    });

    migrateInteractionPreferences(preferences);
    migrateReaderPreferences(preferences);

    expect(preferences.writes).toEqual([['interaction.defaultsVersion', 1]]);
    expect(scrollModeFromPreferences(preferences)).toBe('step');
    expect(pickerMouseEnabled(preferences)).toBe(true);
  });
});

describe('binding preferences', () => {
  it('drops retired item attribute actions from schema 22 without losing other overrides', () => {
    const retained = {
      'main-normal:<Space>pa': 'openNeoSettings',
      'main-normal:<Space>ps': null,
      'reader-normal:j': 'scrollUp',
    };
    const preferences = new TestPreferences({
      'bindings.schemaVersion': 22,
      bindings: JSON.stringify({
        'main-normal:<F9>': 'manageItemAttributes',
        'main-select:<Space>ia': 'editItemAttributes',
        ...retained,
      }),
    });

    migrateBindingPreferences(preferences);

    expect(JSON.parse(preferences.get('bindings', ''))).toEqual(retained);
    expect(preferences.get('bindings.schemaVersion', 0)).toBe(BINDING_SCHEMA_VERSION);
  });

  it.each([7, 16])('removes only inactive Reader Insert rows upgrading schema %s', (version) => {
    const retained = {
      'reader-normal:j': 'scrollUp',
      'reader-normal:k': null,
      'reader-select:z': 'copySelection',
      'reader-select:y': null,
      'main-normal:x': 'mainActivate',
      'main-normal:j': null,
      'main-select:x': 'mainToggleSelection',
      'main-select:j': null,
    };
    const preferences = new TestPreferences({
      'bindings.schemaVersion': version,
      bindings: JSON.stringify({
        ...retained,
        'reader-insert:x': 'exitMode',
        'reader-insert:<Esc>': null,
        'insert:y': 'exitMode',
        'insert:<Esc>': null,
      }),
    });
    migrateBindingPreferences(preferences);
    expect(JSON.parse(preferences.get('bindings', ''))).toEqual(retained);
    expect(preferences.get('bindings.schemaVersion', 0)).toBe(BINDING_SCHEMA_VERSION);
    const { bindings: resolved } = bindingsFromPreferences(preferences);
    expect(Object.keys(resolved).some((key) => key.startsWith('reader-insert:'))).toBe(false);
    expect(resolved['reader-normal:j']).toBe('scrollUp');
    expect(resolved['reader-normal:k']).toBeUndefined();
    const persisted = preferences.get('bindings', '');
    migrateBindingPreferences(preferences);
    expect(preferences.get('bindings', '')).toBe(persisted);
  });

  it('does not advance schema 16 or erase bindings when retirement persistence fails', () => {
    const raw = JSON.stringify({ 'reader-insert:<Esc>': null, 'main-normal:x': 'mainActivate' });
    const preferences = new TestPreferences({ 'bindings.schemaVersion': 16, bindings: raw });
    preferences.failKey = 'bindings';
    expect(() => migrateBindingPreferences(preferences)).toThrow('Write failed');
    expect(preferences.get('bindings.schemaVersion', 0)).toBe(16);
    expect(preferences.get('bindings', '')).toBe(raw);
  });

  it('leaves unrelated schema-16 binding storage unchanged', () => {
    const raw = '{ "main-normal:x": "mainActivate" }';
    const preferences = new TestPreferences({ 'bindings.schemaVersion': 16, bindings: raw });
    migrateBindingPreferences(preferences);
    expect(preferences.get('bindings', '')).toBe(raw);
    expect(preferences.get('bindings.schemaVersion', 0)).toBe(BINDING_SCHEMA_VERSION);
  });

  it('ignores inactive Reader Insert shortcuts in a current-schema profile', () => {
    const preferences = new TestPreferences({
      'bindings.schemaVersion': BINDING_SCHEMA_VERSION,
      bindings: JSON.stringify({
        'reader-insert:x': 'exitMode',
        'insert:y': 'exitMode',
        'main-normal:<F12>': 'findNotes',
      }),
    });
    migrateBindingPreferences(preferences);
    const { bindings } = bindingsFromPreferences(preferences);
    expect(bindings).toEqual({ ...DEFAULT_BINDINGS, 'main-normal:<F12>': 'findNotes' });
  });

  it('merges valid custom bindings over the defaults', () => {
    const preferences = new TestPreferences({
      bindings: JSON.stringify({ 'reader-normal:j': 'scrollUp', 'main-normal:x': 'mainActivate' }),
    });

    const { bindings } = bindingsFromPreferences(preferences);
    expect(bindings['reader-normal:j']).toBe('scrollUp');
    expect(bindings['reader-normal:k']).toBe('scrollUp');
    expect(bindings['main-normal:x']).toBe('mainActivate');
  });

  it('falls back to default bindings when the preference is malformed', () => {
    const preferences = new TestPreferences({ bindings: '{"reader-normal:j":' });

    const { bindings } = bindingsFromPreferences(preferences);
    expect(bindings).toEqual(DEFAULT_BINDINGS);
  });

  it('canonicalizes pre-release Tag action aliases without changing custom key sequences', () => {
    const { bindings } = bindingsFromPreferences(
      new TestPreferences({
        bindings: JSON.stringify({
          'reader-normal: custom-add': 'mainTagEditor',
          'main-normal: custom-filter': 'mainTagPicker',
          'main-normal: custom-find': 'mainFuzzyAll',
          'main-normal: custom-tab': 'mainTabPick',
        }),
      }),
    );

    expect(bindings['reader-normal:<Space>custom-add']).toBe('addTag');
    expect(bindings['main-normal:<Space>custom-filter']).toBe('toggleTagFilter');
    expect(bindings['main-normal:<Space>custom-find']).toBe('findAllItems');
    expect(bindings['main-normal:<Space>custom-tab']).toBe('switchTab');
  });

  it('migrates retired defaults and removes legacy native-search actions without dropping unrelated remaps', () => {
    const preferences = new TestPreferences({
      'bindings.schemaVersion': 4,
      bindings: JSON.stringify({
        'reader-normal: fb': 'mainFuzzyCollection',
        'main-normal: bj': 'mainTabPick',
        'main-normal: legacy-search': 'mainFocusSearch',
        'main-normal: old-advanced': 'mainAdvancedSearch',
        'main-normal:x': 'mainActivate',
      }),
    });

    migrateBindingPreferences(preferences);

    expect(JSON.parse(preferences.get('bindings', ''))).toEqual({
      'main-normal:x': 'mainActivate',
    });
    const { bindings: resolved } = bindingsFromPreferences(preferences);
    expect(resolved['main-normal: legacy-search']).toBeUndefined();
    expect(resolved['main-normal: old-advanced']).toBeUndefined();
    expect(preferences.get('bindings.schemaVersion', 0)).toBe(BINDING_SCHEMA_VERSION);

    preferences.set('bindings', JSON.stringify({ 'main-normal: q': 'closeCurrentTab' }));
    migrateBindingPreferences(preferences);
    expect(JSON.parse(preferences.get('bindings', ''))).toEqual({
      'main-normal: q': 'closeCurrentTab',
    });
  });

  it('retires only exact old H/L and J/K defaults while preserving custom rows', () => {
    const exact = new TestPreferences({
      'bindings.schemaVersion': 5,
      bindings: JSON.stringify({
        'reader-normal:H': 'scrollLeft',
        'reader-normal:L': 'scrollRight',
        'reader-normal:J': 'mainPrevTab',
        'reader-normal:K': 'mainNextTab',
        'main-normal:J': 'mainPrevTab',
        'main-normal:K': 'mainNextTab',
        'main-normal:x': 'mainActivate',
      }),
    });
    migrateBindingPreferences(exact);
    expect(JSON.parse(exact.get('bindings', ''))).toEqual({ 'main-normal:x': 'mainActivate' });
    expect(exact.get('bindings.schemaVersion', 0)).toBe(BINDING_SCHEMA_VERSION);
    expect(bindingsFromPreferences(exact).bindings['reader-normal:H']).toBe('previousTab');
    expect(bindingsFromPreferences(exact).bindings['reader-normal:zh']).toBe('scrollLeft');

    const custom = new TestPreferences({
      'bindings.schemaVersion': 5,
      bindings: JSON.stringify({
        'reader-normal:H': 'scrollRight',
        'reader-normal:L': 'scrollLeft',
        'reader-normal:J': 'mainNextTab',
        'reader-normal:K': 'mainPrevTab',
        'main-normal:J': 'mainNextTab',
        'main-normal:K': 'mainPrevTab',
      }),
    });
    migrateBindingPreferences(custom);
    expect(JSON.parse(custom.get('bindings', ''))).toEqual({
      'reader-normal:H': 'scrollRight',
      'reader-normal:L': 'scrollLeft',
      'reader-normal:J': 'nextTab',
      'reader-normal:K': 'previousTab',
      'main-normal:J': 'nextTab',
      'main-normal:K': 'previousTab',
    });
    expect(custom.get('bindings.schemaVersion', 0)).toBe(BINDING_SCHEMA_VERSION);
    expect(bindingsFromPreferences(custom).bindings['reader-normal:H']).toBe('scrollRight');
    expect(bindingsFromPreferences(custom).bindings['main-normal:J']).toBe('nextTab');
  });
  it('moves schema-10 explicit unbindings to the final semantic leader keys', () => {
    const preferences = new TestPreferences({
      'bindings.schemaVersion': 10,
      bindings: JSON.stringify({
        'reader-normal: ft': null,
        'reader-normal: td': null,
        'note-normal: ft': null,
        'note-normal: td': null,
        'note-normal: fT': null,
        'main-normal: ft': null,
        'main-normal: td': null,
        'main-normal: fT': null,
        'main-normal: custom-tab': 'mainTabPick',
      }),
    });

    migrateBindingPreferences(preferences);

    expect(JSON.parse(preferences.get('bindings', ''))).toEqual({
      'main-normal:<Space>,': null,
      'main-normal:<Space>q': null,
      'main-normal:<Space>tf': null,
      'main-normal:custom-tab': 'switchTab',
      'reader-normal:<Space>,': null,
      'reader-normal:<Space>q': null,
    });
    const { bindings: resolved } = bindingsFromPreferences(preferences);
    expect(resolved['reader-normal:<Space>,']).toBeUndefined();
    expect(resolved['reader-normal:<Space>q']).toBeUndefined();
    expect(resolved['main-normal:<Space>,']).toBeUndefined();
    expect(resolved['main-normal:<Space>q']).toBeUndefined();
    expect(resolved['main-normal:<Space>tf']).toBeUndefined();
    expect(resolved['main-normal:custom-tab']).toBe('switchTab');
    expect(resolved['main-normal:<Space>ta']).toBe('addTag');
  });

  it('preserves schema-11 literal keys and carries Main unbindings through the restored leader', () => {
    const preferences = new TestPreferences({
      'bindings.schemaVersion': 11,
      bindings: JSON.stringify({
        'main-normal: ff': null,
        'main-normal: ta': null,
        'main-normal: q': null,
        'main-normal: e': null,
        'main-normal: custom': 'nextTab',
        'normal:<': 'scrollDown',
        'main:ctrl+F10': 'mainActivate',
      }),
    });

    migrateBindingPreferences(preferences);

    expect(JSON.parse(preferences.get('bindings', ''))).toEqual({
      'main-normal:<Space>ff': null,
      'main-normal:<Space>q': null,
      'main-normal:<Space>ta': null,
      'main-normal:custom': 'nextTab',
      'main-normal:e': null,
      'main-normal:<C-F10>': 'mainActivate',
      'reader-normal:<lt>': 'scrollDown',
    });
    expect(preferences.get('bindings.schemaVersion', 0)).toBe(BINDING_SCHEMA_VERSION);
    const { bindings: resolved } = bindingsFromPreferences(preferences);
    expect(resolved['main-normal:<Space>ff']).toBeUndefined();
    expect(resolved['main-normal:<Space>ta']).toBeUndefined();
    expect(resolved['main-normal:<Space>q']).toBeUndefined();
    expect(resolved['main-normal:e']).toBeUndefined();
    expect(resolved['main-normal:<Space>fc']).toBe('findCollectionItems');
    expect(resolved['reader-normal:<Space>ff']).toBe('findAllItems');
    expect(resolved['reader-normal:<lt>']).toBe('scrollDown');
  });

  it('migrates schema-12 flat key strings to Neovim notation', () => {
    const preferences = new TestPreferences({
      'bindings.schemaVersion': 12,
      bindings: JSON.stringify({
        'main-normal:ctrl+dg': 'mainActivate',
        'main-normal:enter': 'mainFocusTree',
        'reader-normal: ff': null,
      }),
    });

    migrateBindingPreferences(preferences);

    expect(JSON.parse(preferences.get('bindings', ''))).toEqual({
      'main-normal:<C-d>g': 'mainActivate',
      'main-normal:<Enter>': 'mainFocusTree',
      'reader-normal:<Space>ff': null,
    });
    expect(preferences.get('bindings.schemaVersion', 0)).toBe(BINDING_SCHEMA_VERSION);
  });

  it('preserves schema-13 custom direct migrations while restoring Space as leader', () => {
    const preferences = new TestPreferences({
      'bindings.schemaVersion': 13,
      bindings: JSON.stringify({
        'main-normal:<Space>': 'previousTab',
        'main-normal:<Space>zx': 'nextTab',
        'main-normal:<Space>ff': 'previousTab',
        'main-normal:ff': 'findNotes',
        'reader-normal:<Space>zx': 'nextTab',
      }),
    });

    migrateBindingPreferences(preferences);

    expect(JSON.parse(preferences.get('bindings', ''))).toEqual({
      'main-normal:ff': 'findNotes',
      'main-normal:zx': 'nextTab',
      'reader-normal:<Space>zx': 'nextTab',
    });
    expect(preferences.get('bindings.schemaVersion', 0)).toBe(BINDING_SCHEMA_VERSION);

    const { bindings: resolved } = bindingsFromPreferences(preferences);
    expect(resolved['main-normal:<Space>']).toBeUndefined();
    expect(resolved['main-normal:s']).toBe('mainToggleSelection');
    expect(resolved['main-normal:<Space>zx']).toBeUndefined();
    expect(resolved['main-normal:zx']).toBe('nextTab');
    expect(resolved['main-normal:ff']).toBe('findNotes');
    expect(resolved['main-normal:<Space>ff']).toBe('findAllItems');
    expect(resolved['reader-normal:<Space>zx']).toBe('nextTab');
  });

  it('moves schema-14 Selection Space overrides to s and default tombstones back under Space', () => {
    const preferences = new TestPreferences({
      'bindings.schemaVersion': 14,
      bindings: JSON.stringify({
        'main-normal:<Space>': 'previousTab',
        'main-select:<Space>': null,
        'main-normal:ff': null,
        'main-normal:ta': null,
        'main-normal:q': null,
        'main-normal:custom': 'nextTab',
      }),
    });

    migrateBindingPreferences(preferences);

    expect(JSON.parse(preferences.get('bindings', ''))).toEqual({
      'main-normal:<Space>ff': null,
      'main-normal:<Space>q': null,
      'main-normal:<Space>ta': null,
      'main-normal:custom': 'nextTab',
      'main-normal:s': 'previousTab',
      'main-select:s': null,
    });
    const { bindings: resolved } = bindingsFromPreferences(preferences);
    expect(resolved['main-normal:<Space>ff']).toBeUndefined();
    expect(resolved['main-normal:<Space>ta']).toBeUndefined();
    expect(resolved['main-normal:<Space>q']).toBeUndefined();
    expect(resolved['main-normal:s']).toBe('previousTab');
    expect(resolved['main-select:s']).toBeUndefined();
    expect(resolved['main-normal:custom']).toBe('nextTab');
    expect(preferences.get('bindings.schemaVersion', 0)).toBe(BINDING_SCHEMA_VERSION);
  });

  it('preserves schema-15 custom Space-s dispatch around new Selection defaults', () => {
    const exact = new TestPreferences({
      'bindings.schemaVersion': 15,
      bindings: JSON.stringify({ 'main-normal:<Space>s': 'nextTab' }),
    });
    migrateBindingPreferences(exact);
    expect(JSON.parse(exact.get('bindings', ''))).toEqual({
      'main-normal:<Space>s': 'nextTab',
      'main-normal:<Space>sc': null,
      'main-normal:<Space>ss': null,
    });
    const bindings = bindingsFromPreferences(exact);
    const leader = advanceInput(
      { mode: 'main-normal', keyBuffer: [], countBuffer: '', bindings, allowCountPrefix: true },
      bindingSequenceTokens('<Space>')![0]!,
    );
    expect(leader.kind).toBe('pending');
    expect(
      advanceInput(
        { ...leader.state, bindings, allowCountPrefix: true },
        bindingSequenceTokens('s')![0]!,
      ),
    ).toMatchObject({ kind: 'execute', action: 'nextTab' });

    const descendants = new TestPreferences({
      'bindings.schemaVersion': 15,
      bindings: JSON.stringify({
        'main-normal:<Space>ssx': 'nextTab',
        'main-normal:<Space>scx': 'previousTab',
      }),
    });
    migrateBindingPreferences(descendants);
    expect(JSON.parse(descendants.get('bindings', ''))).toEqual({
      'main-normal:<Space>sc': null,
      'main-normal:<Space>scx': 'previousTab',
      'main-normal:<Space>ss': null,
      'main-normal:<Space>ssx': 'nextTab',
    });

    const explicit = new TestPreferences({
      'bindings.schemaVersion': 15,
      bindings: JSON.stringify({
        'main-normal:<Space>s': 'nextTab',
        'main-normal:<Space>ss': 'manageSelection',
      }),
    });
    migrateBindingPreferences(explicit);
    expect(JSON.parse(explicit.get('bindings', ''))).toEqual({
      'main-normal:<Space>s': 'nextTab',
      'main-normal:<Space>sc': null,
      'main-normal:<Space>ss': 'manageSelection',
    });
  });

  it('migrates schema 9 yank unbindings to Y while preserving genuine custom yy chords', () => {
    const unbound = new TestPreferences({
      'bindings.schemaVersion': 9,
      bindings: JSON.stringify({
        'reader-normal:yy': null,
        'reader-select:yy': null,
      }),
    });

    migrateBindingPreferences(unbound);

    expect(JSON.parse(unbound.get('bindings', ''))).toEqual({
      'reader-normal:Y': null,
    });
    expect(unbound.get('bindings.schemaVersion', 0)).toBe(BINDING_SCHEMA_VERSION);
    const { bindings: resolvedUnbound } = bindingsFromPreferences(unbound);
    expect(resolvedUnbound['reader-normal:Y']).toBeUndefined();
    expect(resolvedUnbound['reader-normal:yy']).toBeUndefined();
    expect(resolvedUnbound['reader-select:y']).toBe('copySelection');
    expect(resolvedUnbound['reader-select:yy']).toBeUndefined();

    const custom = new TestPreferences({
      'bindings.schemaVersion': 9,
      bindings: JSON.stringify({
        'reader-normal:Y': null,
        'reader-normal:yy': 'scrollDown',
        'reader-select:yy': 'searchSelection',
      }),
    });

    migrateBindingPreferences(custom);

    expect(JSON.parse(custom.get('bindings', ''))).toEqual({
      'reader-normal:Y': null,
      'reader-normal:yy': 'scrollDown',
      'reader-select:yy': 'searchSelection',
    });
    expect(custom.get('bindings.schemaVersion', 0)).toBe(BINDING_SCHEMA_VERSION);
    const { bindings: resolvedCustom } = bindingsFromPreferences(custom);
    expect(resolvedCustom['reader-normal:Y']).toBeUndefined();
    expect(resolvedCustom['reader-normal:yy']).toBe('scrollDown');
    expect(resolvedCustom['reader-select:yy']).toBe('searchSelection');
  });

  it('migrates schema 6 to compact storage before versioning and remains idempotent', () => {
    const preferences = new TestPreferences({
      'bindings.schemaVersion': 6,
      bindings: JSON.stringify({
        'reader-normal:j': 'scrollDown',
        'reader-normal:H': 'scrollRight',
        'reader-normal:L': 'scrollLeft',
        'reader-normal:J': 'nextTab',
        'reader-normal:K': 'previousTab',
        'main-normal:J': 'nextTab',
        'main-normal:K': 'previousTab',
        'main-normal:x': 'mainActivate',
        'main-normal:enter': 'mainActivate',
      }),
    });

    migrateBindingPreferences(preferences);

    const persisted = preferences.get('bindings', '');
    expect(JSON.parse(persisted)).toEqual({
      'main-normal:J': 'nextTab',
      'main-normal:K': 'previousTab',
      'main-normal:x': 'mainActivate',
      'reader-normal:H': 'scrollRight',
      'reader-normal:J': 'nextTab',
      'reader-normal:K': 'previousTab',
      'reader-normal:L': 'scrollLeft',
    });
    expect(preferences.writes).toHaveLength(2);
    expect(preferences.writes[0]).toEqual(['bindings', persisted]);
    expect(preferences.writes[1]).toEqual(['bindings.schemaVersion', BINDING_SCHEMA_VERSION]);
    expect(preferences.get('bindings.schemaVersion', 0)).toBe(BINDING_SCHEMA_VERSION);

    const { bindings: resolved } = bindingsFromPreferences(preferences);
    expect(resolved['reader-normal:H']).toBe('scrollRight');
    expect(resolved['reader-normal:L']).toBe('scrollLeft');
    expect(resolved['reader-normal:J']).toBe('nextTab');
    expect(resolved['reader-normal:K']).toBe('previousTab');
    expect(resolved['main-normal:J']).toBe('nextTab');
    expect(resolved['main-normal:K']).toBe('previousTab');
    expect(resolved['reader-normal:zh']).toBe('scrollLeft');
    expect(resolved['reader-normal:zl']).toBe('scrollRight');
    expect(resolved['main-normal:H']).toBe('previousTab');
    expect(resolved['main-normal:L']).toBe('nextTab');

    const writeCount = preferences.writes.length;
    migrateBindingPreferences(preferences);
    expect(preferences.writes).toHaveLength(writeCount);
  });
});

describe('key guide preferences', () => {
  it('uses configured defaults and clamps display delay and font size', () => {
    expect(keyGuideConfig(new TestPreferences({}))).toEqual({
      enabled: true,
      delayMs: KEY_GUIDE_CONFIG.defaultDelayMs,
      fontSizePx: KEY_GUIDE_CONFIG.defaultFontSizePx,
    });
    expect(
      keyGuideConfig(
        new TestPreferences({
          [KEY_GUIDE_DELAY_PREFERENCE_KEY]: KEY_GUIDE_CONFIG.maxDelayMs + 1_000,
          [KEY_GUIDE_FONT_SIZE_PREFERENCE_KEY]: KEY_GUIDE_CONFIG.maxFontSizePx + 10,
        }),
      ),
    ).toEqual({
      enabled: true,
      delayMs: KEY_GUIDE_CONFIG.maxDelayMs,
      fontSizePx: KEY_GUIDE_CONFIG.maxFontSizePx,
    });
    expect(
      keyGuideConfig(
        new TestPreferences({
          [KEY_GUIDE_ENABLED_PREFERENCE_KEY]: false,
          [KEY_GUIDE_DELAY_PREFERENCE_KEY]: -10,
          [KEY_GUIDE_FONT_SIZE_PREFERENCE_KEY]: 1,
        }),
      ),
    ).toEqual({
      enabled: false,
      delayMs: 0,
      fontSizePx: KEY_GUIDE_CONFIG.minFontSizePx,
    });
    expect(normalizeKeyGuideNumber('delayMs', Number.NaN)).toBe(KEY_GUIDE_CONFIG.defaultDelayMs);
    expect(normalizeKeyGuideNumber('fontSizePx', 18.9)).toBe(18);
  });
});

describe('interaction preference migration', () => {
  it('keeps a new installation mouse-friendly after binding initialization and later reloads', () => {
    const preferences = new TestPreferences({});
    expect(migrateInteractionPreferences(preferences)).toBe(true);
    migrateBindingPreferences(preferences);
    expect(migrateInteractionPreferences(preferences)).toBe(false);
    expect(pickerMouseEnabled(preferences)).toBe(true);
    preferences.set(PICKER_MOUSE_ENABLED_PREFERENCE_KEY, false);
    migrateInteractionPreferences(preferences);
    expect(pickerMouseEnabled(preferences)).toBe(false);
  });

  it.each<Readonly<Record<string, string | number | boolean>>>([
    { 'bindings.schemaVersion': BINDING_SCHEMA_VERSION },
    { bindings: '{}' },
  ])('preserves implicit legacy behavior when upgrading %j', (existing) => {
    const preferences = new TestPreferences(existing);
    expect(migrateInteractionPreferences(preferences)).toBe(false);
    migrateBindingPreferences(preferences);
    migrateInteractionPreferences(preferences);
    expect(pickerMouseEnabled(preferences)).toBe(false);
  });

  it.each([true, false])(
    'does not replace explicit interaction choices with defaults (%s)',
    (value) => {
      const preferences = new TestPreferences({
        'bindings.schemaVersion': BINDING_SCHEMA_VERSION,
        [PICKER_MOUSE_ENABLED_PREFERENCE_KEY]: value,
      });
      migrateInteractionPreferences(preferences);
      expect(pickerMouseEnabled(preferences)).toBe(value);
    },
  );

  it('can finish an interrupted migration without changing the original installation policy', () => {
    const preferences = new TestPreferences({ 'bindings.schemaVersion': BINDING_SCHEMA_VERSION });
    preferences.failKey = 'interaction.defaultsVersion';
    expect(() => migrateInteractionPreferences(preferences)).toThrow('Write failed');
    preferences.failKey = null;
    migrateInteractionPreferences(preferences);
    expect(pickerMouseEnabled(preferences)).toBe(false);
  });
});

describe('binding schema migrations', () => {
  it('replays every historic schema after either rejected write without interpreting modern entries as old input', () => {
    for (let version = 0; version < BINDING_SCHEMA_VERSION; version++) {
      const raw = JSON.stringify({
        'main: enter': 'findNotes',
        'main-normal:<Space><Space>zx': 'previousTab',
        'reader-normal:gc': 'copyIdentifier',
        'reader-normal:yy': null,
        'reader-select:h': null,
      });
      const original = { 'bindings.schemaVersion': version, bindings: raw };
      const uninterrupted = new TestPreferences(original);
      migrateBindingPreferences(uninterrupted);
      for (const key of ['bindings', 'bindings.schemaVersion']) {
        const retry = new TestPreferences(original);
        retry.failKey = key;
        expect(() => migrateBindingPreferences(retry)).toThrow('Write failed');
        expect(retry.get('bindings.schemaVersion', -1)).toBe(version);
        expect(retry.get('bindings', '')).toBe(raw);
        retry.failKey = null;
        migrateBindingPreferences(retry);
        expect(retry.get('bindings', '')).toBe(uninterrupted.get('bindings', ''));
        expect(retry.get('bindings.schemaVersion', -1)).toBe(BINDING_SCHEMA_VERSION);
        const writes = retry.writes.length;
        migrateBindingPreferences(retry);
        expect(retry.writes).toHaveLength(writes);
      }
    }
  });

  it.each(['bindings', 'bindings.schemaVersion'])(
    'detects silently rejected %s writes before marking a profile ready',
    (blocked) => {
      const raw = '{"main: enter":"findNotes"}';
      const prefs = new TestPreferences({ 'bindings.schemaVersion': 11, bindings: raw });
      const save = prefs.set.bind(prefs);
      prefs.set = (key, value) => {
        if (key !== blocked) save(key, value);
      };
      expect(() => migrateBindingPreferences(prefs)).toThrow(/did not persist/);
      expect(prefs.get('bindings.schemaVersion', 0)).toBe(11);
      expect(prefs.get('bindings', '')).toBe(raw);
      prefs.set = save;
      migrateBindingPreferences(prefs);
      expect(JSON.parse(prefs.get('bindings', ''))).toEqual({ 'main-normal:enter': 'findNotes' });
    },
  );

  it('restores the exact legacy payload when the host throws after writing its replacement', () => {
    const raw = ' { "main: enter": "findNotes" } ';
    const prefs = new TestPreferences({ 'bindings.schemaVersion': 11, bindings: raw });
    const save = prefs.set.bind(prefs);
    prefs.set = (key, value) => {
      save(key, value);
      if (key === 'bindings' && value !== raw)
        throw new Error('Payload write failed after storing');
    };
    expect(() => migrateBindingPreferences(prefs)).toThrow('Payload write failed after storing');
    expect(prefs.get('bindings.schemaVersion', 0)).toBe(11);
    expect(prefs.get('bindings', '')).toBe(raw);

    prefs.set = save;
    migrateBindingPreferences(prefs);
    const { bindings } = bindingsFromPreferences(prefs);
    expect(bindings['main-normal:enter']).toBe('findNotes');
    expect(bindings['main-normal:<Enter>']).toBe('mainActivate');
  });

  it('preserves an externally replaced payload when publishing the schema fails', () => {
    const prefs = new TestPreferences({
      'bindings.schemaVersion': 11,
      bindings: '{"main: enter":"findNotes"}',
    });
    const save = prefs.set.bind(prefs);
    const replacement = ' { "main:ctrl+f24": "findNotes" } ';
    prefs.set = (key, value) => {
      if (key === 'bindings.schemaVersion') {
        save('bindings', replacement);
        throw new Error('Schema publication failed');
      }
      save(key, value);
    };
    expect(() => migrateBindingPreferences(prefs)).toThrow('Schema publication failed');
    expect(prefs.get('bindings.schemaVersion', 0)).toBe(11);
    expect(prefs.get('bindings', '')).toBe(replacement);

    prefs.set = save;
    migrateBindingPreferences(prefs);
    const { bindings } = bindingsFromPreferences(prefs);
    expect(bindings['main-normal:enter']).toBeUndefined();
    expect(bindings['main-normal:<C-F24>']).toBe('findNotes');
  });

  it('does not overwrite a newer schema published reentrantly by the payload observer', () => {
    const prefs = new TestPreferences({
      'bindings.schemaVersion': 11,
      bindings: '{"main: enter":"findNotes"}',
    });
    const save = prefs.set.bind(prefs);
    const newerSchema = BINDING_SCHEMA_VERSION + 1;
    prefs.set = (key, value) => {
      save(key, value);
      if (key === 'bindings') save('bindings.schemaVersion', newerSchema);
    };
    expect(() => migrateBindingPreferences(prefs)).toThrow('Binding schema changed');
    expect(prefs.get('bindings.schemaVersion', 0)).toBe(newerSchema);
    migrateBindingPreferences(prefs);
    expect(bindingsFromPreferences(prefs).bindings['main-normal:enter']).toBe('findNotes');
  });

  it('keeps the migrated grammar when the host publishes the schema then reports failure', () => {
    const prefs = new TestPreferences({
      'bindings.schemaVersion': 11,
      bindings: '{"main: enter":"findNotes"}',
    });
    const save = prefs.set.bind(prefs);
    prefs.set = (key, value) => {
      save(key, value);
      if (key === 'bindings.schemaVersion') throw new Error('Schema write failed after storing');
    };
    expect(() => migrateBindingPreferences(prefs)).toThrow('Schema write failed after storing');
    expect(prefs.get('bindings.schemaVersion', 0)).toBe(BINDING_SCHEMA_VERSION);
    migrateBindingPreferences(prefs);
    expect(bindingsFromPreferences(prefs).bindings['main-normal:enter']).toBe('findNotes');
  });

  it('preserves schema-19 custom Select actions and carries explicit character unbindings to H/L', () => {
    const raw = JSON.stringify({
      'reader-select:h': null,
      'reader-select:l': null,
      'reader-select:L': 'copySelection',
      'reader-select:j': 'extendDown',
      'reader-select:q': 'extendRight',
      future: { untouched: true },
      'constructor:j': 'scrollDown',
      'main-normal:x': 'constructor',
    });
    const preferences = new TestPreferences({ 'bindings.schemaVersion': 19, bindings: raw });
    migrateBindingPreferences(preferences);
    const saved = JSON.parse(preferences.get('bindings', ''));
    expect(saved).toEqual({ ...JSON.parse(raw), 'reader-select:H': null });
    const { bindings } = bindingsFromPreferences(preferences);
    expect(Object.hasOwn(bindings, 'constructor:j')).toBe(false);
    expect(bindings['main-normal:x']).toBe('mainTrashItems');
    expect(preferences.get('bindings.schemaVersion', 0)).toBe(BINDING_SCHEMA_VERSION);
    const writes = preferences.writes.length;
    migrateBindingPreferences(preferences);
    expect(preferences.writes).toHaveLength(writes);
  });

  it('leaves explicit character overrides and unchanged raw binding bytes intact at schema 20', () => {
    const raw = ' { "reader-select:h": "extendLeft", "reader-select:l": "extendRight" } ';
    const preferences = new TestPreferences({ 'bindings.schemaVersion': 19, bindings: raw });
    migrateBindingPreferences(preferences);
    expect(preferences.get('bindings', '')).toBe(raw);
    expect(preferences.writes).toEqual([['bindings.schemaVersion', BINDING_SCHEMA_VERSION]]);
  });

  it('keeps malformed late-schema binding JSON intact while applying effective defaults', () => {
    const raw = '{"reader-select:h":';
    const preferences = new TestPreferences({ 'bindings.schemaVersion': 19, bindings: raw });

    migrateBindingPreferences(preferences);

    expect(preferences.get('bindings', '')).toBe(raw);
    expect(preferences.writes).toEqual([['bindings.schemaVersion', BINDING_SCHEMA_VERSION]]);
    expect(bindingsFromPreferences(preferences).bindings).toEqual(DEFAULT_BINDINGS);
  });

  it('preserves accepted legacy context aliases and explicit fallback overrides during migration', () => {
    const raw = JSON.stringify({ 'visual:h': null, 'visual:l': null, 'visual:H': 'copySelection' });
    const preferences = new TestPreferences({ 'bindings.schemaVersion': 19, bindings: raw });
    migrateBindingPreferences(preferences);
    expect(JSON.parse(preferences.get('bindings', ''))).toEqual({
      ...JSON.parse(raw),
      'reader-select:L': null,
    });
  });

  it('honors raw fallback presence unless a Reader shortcut move rebuilds the binding table', () => {
    const rawRows = {
      'reader-select:h': null,
      'reader-select:l': null,
      'visual:<S-h>': { futureAction: true },
      'visual:<S-l>': 'copySelection',
    };
    for (const version of [16, 17, 18, 19]) {
      const raw = ` ${JSON.stringify(rawRows)} `;
      const prefs = new TestPreferences({ 'bindings.schemaVersion': version, bindings: raw });
      migrateBindingPreferences(prefs);
      expect(prefs.get('bindings', '')).toBe(raw);
      const { bindings } = bindingsFromPreferences(prefs);
      expect(bindings['reader-select:h']).toBeUndefined();
      expect(bindings['reader-select:H']).toBe('extendLeft');
      expect(bindings['reader-select:l']).toBeUndefined();
      expect(bindings['reader-select:L']).toBe('copySelection');
    }

    const prefs = new TestPreferences({
      'bindings.schemaVersion': 17,
      bindings: JSON.stringify({ ...rawRows, 'reader-normal:[': null }),
    });
    migrateBindingPreferences(prefs);
    const { bindings } = bindingsFromPreferences(prefs);
    expect(bindings['reader-normal:[a']).toBeUndefined();
    expect(bindings['reader-select:H']).toBeUndefined();
    expect(bindings['reader-select:L']).toBe('copySelection');
  });

  it('does not advance the token schema when persisting the fallback unbinding fails', () => {
    const raw = '{"reader-select:l":null}';
    const preferences = new TestPreferences({ 'bindings.schemaVersion': 19, bindings: raw });
    preferences.failKey = 'bindings';
    expect(() => migrateBindingPreferences(preferences)).toThrow();
    expect(preferences.get('bindings.schemaVersion', 0)).toBe(19);
    preferences.failKey = null;
    migrateBindingPreferences(preferences);
    expect(JSON.parse(preferences.get('bindings', ''))).toEqual({
      'reader-select:l': null,
      'reader-select:L': null,
    });
    expect(preferences.get('bindings.schemaVersion', 0)).toBe(BINDING_SCHEMA_VERSION);
  });
  it('moves explicit unbindings without overwriting destinations or moving deliberate custom keys', () => {
    const preferences = new TestPreferences({
      'bindings.schemaVersion': 17,
      bindings: JSON.stringify({
        'reader-normal:<Space>e': null,
        'reader-normal:<Space>m': null,
        'reader-normal:[': null,
        'reader-normal:[a': 'nextPage',
        'reader-normal:]': 'scrollDown',
        'reader-normal:x': 'focusReaderSidebar',
      }),
    });
    migrateBindingPreferences(preferences);
    expect(JSON.parse(preferences.get('bindings', ''))).toEqual({
      'reader-normal:<Space>ro': null,
      'reader-normal:<Space>rm': null,
      'reader-normal:[a': 'nextPage',
      'reader-normal:]': 'scrollDown',
      'reader-normal:x': 'focusReaderOutline',
    });
    const bindings = bindingsFromPreferences(preferences);
    expect(bindings.bindings['reader-normal:<Space>ro']).toBeUndefined();
    expect(bindings.bindings['reader-normal:<Space>rm']).toBeUndefined();
    expect(bindings.bindings['reader-normal:[a']).toBe('nextPage');
    expect(bindings.bindings['reader-normal:]a']).toBe('nextAnnotation');
    const pending = advanceInput(
      { mode: 'reader-normal', keyBuffer: [], countBuffer: '', bindings, allowCountPrefix: true },
      bindingSequenceTokens(']')![0]!,
    );
    expect(pending).toMatchObject({ kind: 'pending', timeoutAction: 'scrollDown', timeoutMs: 800 });
    const writes = preferences.writes.length;
    migrateBindingPreferences(preferences);
    expect(preferences.writes).toHaveLength(writes);
  });

  it('preserves custom old panel commands and destination tombstones', () => {
    const overrides = {
      'reader-normal:<Space>e': 'toggleReaderSidebarOutline',
      'reader-normal:<Space>m': 'toggleMarksExplorer',
      'reader-normal:[': 'prevAnnotation',
      'reader-normal:]': null,
      'reader-normal:]a': null,
    };
    const preferences = new TestPreferences({
      'bindings.schemaVersion': 17,
      bindings: JSON.stringify(overrides),
    });
    migrateBindingPreferences(preferences);
    const migrated = JSON.parse(preferences.get('bindings', ''));
    expect(migrated).toEqual({
      'reader-normal:<Space>e': 'toggleReaderSidebarOutline',
      'reader-normal:<Space>m': 'toggleMarksExplorer',
      'reader-normal:[': 'prevAnnotation',
      'reader-normal:]a': null,
    });
    const { bindings } = bindingsFromPreferences(preferences);
    expect(bindings['reader-normal:<Space>e']).toBe('toggleReaderSidebarOutline');
    expect(bindings['reader-normal:[']).toBe('prevAnnotation');
    expect(bindings['reader-normal:]a']).toBeUndefined();
  });

  it('does not advance schema or erase overrides after a write failure and resumes safely', () => {
    const raw = '{"reader-normal:<Space>e":null,"reader-normal:]":null}';
    const preferences = new TestPreferences({ 'bindings.schemaVersion': 17, bindings: raw });
    preferences.failKey = 'bindings';
    expect(() => migrateBindingPreferences(preferences)).toThrow('Write failed');
    expect(preferences.get('bindings.schemaVersion', 0)).toBe(17);
    expect(preferences.get('bindings', '')).toBe(raw);
    preferences.failKey = null;
    migrateBindingPreferences(preferences);
    expect(preferences.get('bindings.schemaVersion', 0)).toBe(BINDING_SCHEMA_VERSION);
    expect(JSON.parse(preferences.get('bindings', ''))).toEqual({
      'reader-normal:<Space>ro': null,
      'reader-normal:]a': null,
    });
  });

  it('keeps the old grammar paired with its payload when schema persistence fails', () => {
    const preferences = new TestPreferences({
      'bindings.schemaVersion': 17,
      bindings: '{"reader-normal:[":null}',
    });
    preferences.failKey = 'bindings.schemaVersion';
    expect(() => migrateBindingPreferences(preferences)).toThrow('Write failed');
    expect(JSON.parse(preferences.get('bindings', ''))).toEqual({ 'reader-normal:[': null });
    preferences.failKey = null;
    migrateBindingPreferences(preferences);
    expect(JSON.parse(preferences.get('bindings', ''))).toEqual({ 'reader-normal:[a': null });
    expect(preferences.get('bindings.schemaVersion', 0)).toBe(BINDING_SCHEMA_VERSION);
  });

  it('rewrites schema-18 action IDs in place while preserving custom bindings and tombstones', () => {
    const raw = JSON.stringify({
      'reader-normal:y': 'yankAnnotation',
      'reader-normal:Y': 'yankAnnotationComment',
      'reader-normal:gc': 'copyIdentifier',
      'reader-normal:gf': 'followIdentifier',
      'reader-normal:f': null,
      'reader-normal:<C-y>': null,
    });
    const preferences = new TestPreferences({ 'bindings.schemaVersion': 18, bindings: raw });

    const { bindings: unmigrated } = bindingsFromPreferences(
      new TestPreferences({ bindings: raw }),
    );
    expect(unmigrated['reader-normal:gc']).toBeUndefined();
    expect(unmigrated['reader-normal:gf']).toBeUndefined();
    migrateBindingPreferences(preferences);

    expect(JSON.parse(preferences.get('bindings', ''))).toEqual({
      'reader-normal:y': 'yankAnnotation',
      'reader-normal:Y': 'yankAnnotationComment',
      'reader-normal:gc': 'copyTarget',
      'reader-normal:gf': 'followLink',
      'reader-normal:f': null,
      'reader-normal:<C-y>': null,
    });
    expect(preferences.get('bindings.schemaVersion', 0)).toBe(BINDING_SCHEMA_VERSION);
    const { bindings } = bindingsFromPreferences(preferences);
    expect(bindings['reader-normal:y']).toBe('yankAnnotation');
    expect(bindings['reader-normal:Y']).toBe('yankAnnotationComment');
    expect(bindings['reader-normal:gc']).toBe('copyTarget');
    expect(bindings['reader-normal:gf']).toBe('followLink');
    expect(bindings['reader-normal:f']).toBeUndefined();
    expect(bindings['reader-normal:<C-y>']).toBeUndefined();
  });

  it('retries a retired action rewrite without advancing the schema before persistence', () => {
    const raw =
      '{"reader-normal:gc":"copyIdentifier","reader-normal:gf":"followIdentifier","reader-normal:f":null}';
    const preferences = new TestPreferences({ 'bindings.schemaVersion': 18, bindings: raw });
    preferences.failKey = 'bindings';
    expect(() => migrateBindingPreferences(preferences)).toThrow();
    expect(preferences.get('bindings.schemaVersion', 0)).toBe(18);
    expect(preferences.get('bindings', '')).toBe(raw);

    preferences.failKey = null;
    migrateBindingPreferences(preferences);
    expect(JSON.parse(preferences.get('bindings', ''))).toEqual({
      'reader-normal:gc': 'copyTarget',
      'reader-normal:gf': 'followLink',
      'reader-normal:f': null,
    });
    expect(preferences.get('bindings.schemaVersion', 0)).toBe(BINDING_SCHEMA_VERSION);
    const persisted = preferences.get('bindings', '');
    const writes = preferences.writes.length;
    migrateBindingPreferences(preferences);
    expect(preferences.get('bindings', '')).toBe(persisted);
    expect(preferences.writes).toHaveLength(writes);
  });

  it('translates retired action IDs before older schema parsers discard them', () => {
    const preferences = new TestPreferences({
      'bindings.schemaVersion': 16,
      bindings: JSON.stringify({
        'reader-normal:x': 'focusReaderSidebar',
        'reader-normal:gc': 'copyIdentifier',
        'reader-normal:gf': 'followIdentifier',
        'reader-normal:y': 'yankAnnotation',
        'reader-normal:f': null,
      }),
    });
    migrateBindingPreferences(preferences);
    const { bindings } = bindingsFromPreferences(preferences);
    expect(bindings['reader-normal:x']).toBe('focusReaderOutline');
    expect(bindings['reader-normal:gc']).toBe('copyTarget');
    expect(bindings['reader-normal:gf']).toBe('followLink');
    expect(bindings['reader-normal:y']).toBe('yankAnnotation');
    expect(bindings['reader-normal:f']).toBeUndefined();
    expect(preferences.get('bindings.schemaVersion', 0)).toBe(BINDING_SCHEMA_VERSION);
  });
});
