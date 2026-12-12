import { describe, expect, it } from 'vitest';
import { ACTION_IDS } from '../../src/core/actions';
import {
  DEFAULT_BINDINGS,
  DEFAULT_BINDING_SNAPSHOT,
  compileBindings,
  parseBindingKey,
  resolveBindings,
} from '../../src/input/bindings';
import { BINDING_CONTEXTS } from '../../src/core/binding-types';
import { bindingSequenceTokens } from '../../src/input/key-sequence';
import { actionsForBindingMode } from '../../src/input/binding-capabilities';
import {
  shortcutCatalog,
  nativeShortcutCatalog,
  nativeTokenReservation,
} from '../../src/input/shortcut-catalog';
import { guideEntries } from '../../src/input/key-guide';
import { inspectShortcut } from '../../src/input/binding-editor';
import {
  PICKER_INPUT_ACTIONS,
  PICKER_LIST_ACTIONS,
} from '../../src/main/picker/action-capabilities';
import {
  PLUGINS_INPUT_ACTIONS,
  PLUGINS_LIST_ACTIONS,
} from '../../src/modules/extensions/capabilities';
import {
  READER_OUTLINE_ACTIONS,
  READER_MARKS_ACTIONS,
  READER_ANNOTATIONS_ACTIONS,
  READER_THUMBNAILS_ACTIONS,
  isReaderActionForMode,
} from '../../src/reader/action-capabilities';

const EMPTY_BINDINGS = compileBindings({});

function token(notation: string) {
  return bindingSequenceTokens(notation)![0]!;
}

describe('unified shortcut catalog consumers', () => {
  it('projects owner capabilities for every context without creating Reader surface modes', () => {
    const owners = {
      'reader-outline': READER_OUTLINE_ACTIONS,
      'reader-marks': READER_MARKS_ACTIONS,
      'reader-annotations': READER_ANNOTATIONS_ACTIONS,
      'reader-thumbnails': READER_THUMBNAILS_ACTIONS,
      'picker-input': PICKER_INPUT_ACTIONS,
      'picker-list': PICKER_LIST_ACTIONS,
      'plugins-input': PLUGINS_INPUT_ACTIONS,
      'plugins-list': PLUGINS_LIST_ACTIONS,
    } as const;
    for (const [context, actions] of Object.entries(owners)) {
      const parsed = parseBindingKey(`${context}:x`);
      if (!parsed) throw new Error(`Missing binding context ${context}`);
      expect(actionsForBindingMode(parsed.mode)).toEqual(actions);
      expect(isReaderActionForMode('normal', 'uiNext')).toBe(false);
    }
    const catalog = shortcutCatalog(DEFAULT_BINDING_SNAPSHOT, 'en');
    for (const context of BINDING_CONTEXTS) {
      const actions = catalog
        .filter((entry) => entry.context === context)
        .map((entry) => entry.action);
      expect(new Set(actions)).toEqual(new Set(actionsForBindingMode(context)));
      expect(actions.every((action) => ACTION_IDS.includes(action))).toBe(true);
    }
    for (const { mode, action } of DEFAULT_BINDING_SNAPSHOT.entries) {
      expect(actionsForBindingMode(mode)).toContain(action);
    }
  });

  it('keeps retired Reader shortcuts out of the default bindings', () => {
    expect('reader-normal:[' in DEFAULT_BINDINGS).toBe(false);
    expect('reader-normal:]' in DEFAULT_BINDINGS).toBe(false);
    expect('reader-normal:<Space>e' in DEFAULT_BINDINGS).toBe(false);
    expect('reader-normal:<Space>m' in DEFAULT_BINDINGS).toBe(false);
  });

  it('projects default, custom and available unbound origins from the actual effective map', () => {
    const bindings = resolveBindings(
      JSON.stringify({
        'reader-normal:<Space>ro': null,
        'reader-normal:x': 'focusReaderOutline',
        'reader-normal:]a': null,
        'reader-normal:]f': null,
        'reader-normal:zx': 'nextFigure',
        'reader-normal:]t': null,
      }),
    );
    const catalog = shortcutCatalog(bindings, 'zh-CN');
    expect(
      catalog.find(
        (entry) => entry.context === 'reader-normal' && entry.action === 'focusReaderOutline',
      ),
    ).toMatchObject({ keys: ['x'], defaultKeys: ['<Space>ro'], source: 'custom' });
    expect(
      catalog.find(
        (entry) => entry.context === 'reader-outline' && entry.action === 'focusReaderOutline',
      ),
    ).toMatchObject({ keys: ['<Space>ro'], source: 'default' });
    expect(catalog.filter((entry) => entry.action === 'nextFigure')).toMatchObject([
      { context: 'reader-normal', keys: ['zx'], defaultKeys: [']f'], source: 'custom' },
    ]);
    expect(
      catalog.find((entry) => entry.context === 'reader-normal' && entry.action === 'nextTable'),
    ).toMatchObject({ keys: [], defaultKeys: [']t'], source: 'unbound' });
    expect(
      catalog.find(
        (entry) => entry.context === 'reader-normal' && entry.action === 'nextAnnotation',
      ),
    ).toMatchObject({ keys: [], defaultKeys: [']a'], source: 'unbound' });
    expect(
      catalog.find((entry) => entry.context === 'reader-normal' && entry.action === 'nextHeading'),
    ).toMatchObject({ keys: [']s'], source: 'default' });
    expect(
      catalog.find((entry) => entry.context === 'picker-input' && entry.action === 'uiNextPane'),
    ).toMatchObject({ keys: [], defaultKeys: [], source: 'unbound' });
    expect(
      catalog.find((entry) => entry.context === 'reader-normal' && entry.action === 'copyTarget'),
    ).toMatchObject({ group: 'reader', keys: ['y'], defaultKeys: ['y'], source: 'default' });
  });

  it('drives local guides from saved shortcut overrides', () => {
    const modified = resolveBindings('{"reader-marks:gg":null,"reader-marks:zx":"uiFirst"}');
    const entry = shortcutCatalog(modified, 'en').find(
      (candidate) => candidate.context === 'reader-marks' && candidate.action === 'uiFirst',
    );
    expect(guideEntries(modified, 'reader-marks', bindingSequenceTokens('z')!, 'en')).toEqual([
      { key: 'x', label: entry?.label, isGroup: false },
    ]);
    expect(guideEntries(modified, 'reader-marks', bindingSequenceTokens('g')!, 'en')).toEqual([]);
  });

  it('keeps native read-only controls outside the editable map', () => {
    const native = nativeShortcutCatalog('en');
    expect(native).toContainEqual(
      expect.objectContaining({
        context: 'reader-outline',
        key: '<Down>',
        reservation: 'exclusive',
      }),
    );
    expect(native).toContainEqual(
      expect.objectContaining({
        context: 'reader-outline',
        key: '<Enter>',
        reservation: 'exclusive',
      }),
    );
    expect('reader-outline:<Down>' in DEFAULT_BINDINGS).toBe(false);
    expect(nativeTokenReservation('reader-outline', token('<C-S-Down>'))).toBe('exclusive');
    expect(nativeTokenReservation('reader-marks', token('<C-Tab>'))).toBe('exclusive');
    expect(nativeTokenReservation('picker-input', token('x'))).toBe('exclusive');
    expect(nativeTokenReservation('picker-input', token('<C-v>'))).toBe('exclusive');
    expect(nativeTokenReservation('picker-input', token('<Down>'))).toBeNull();
    expect(nativeTokenReservation('picker-list', token('x'))).toBeNull();
  });
  it('rejects native continuation tokens while accepting configurable multi-key controls', () => {
    for (const key of [
      '<F1>j',
      '<F1><Tab>',
      '<F1><C-v>',
      '<F1><Left>',
      '<C-Insert>',
      '<S-Insert>',
      '<F1><C-Insert>',
      '<F1><S-Insert>',
    ]) {
      expect(
        inspectShortcut(
          EMPTY_BINDINGS,
          { context: 'picker-input', action: 'uiConfirm', previous: null },
          bindingSequenceTokens(key)!,
        ),
      ).toEqual({ problem: 'native' });
      expect(
        inspectShortcut(
          EMPTY_BINDINGS,
          { context: 'plugins-input', action: 'uiFocusList', previous: null },
          bindingSequenceTokens(key)!,
        ),
      ).toEqual({ problem: 'native' });
    }
    expect(
      inspectShortcut(
        EMPTY_BINDINGS,
        { context: 'picker-input', action: 'uiConfirm', previous: null },
        bindingSequenceTokens('<F1><F2>')!,
      ),
    ).toEqual({ exact: undefined, prefixes: [] });
  });

  it('still lists saved shortcuts whose native continuations make them locally unexecutable', () => {
    const bindings = resolveBindings('{"picker-input:<F1>j":"uiPrevious"}');
    const record = shortcutCatalog(bindings, 'en').find(
      (entry) => entry.context === 'picker-input' && entry.action === 'uiPrevious',
    );
    expect(record?.keys).toContain('<F1>j');
  });

  it('reserves distinct native Outline Enter and Return tokens without reserving them globally', () => {
    const enter = token('<Enter>');
    const returnKey = token('<Return>');
    expect(returnKey).not.toBe(enter);
    expect(nativeShortcutCatalog('en')).toContainEqual(
      expect.objectContaining({
        context: 'reader-outline',
        key: '<Return>',
        reservation: 'exclusive',
      }),
    );
    expect(nativeTokenReservation('reader-outline', returnKey)).toBe('exclusive');
    expect(nativeTokenReservation('reader-marks', returnKey)).toBeNull();
    for (const key of [
      '<Enter>',
      '<Enter>x',
      '<F1><Enter>',
      '<C-Enter>',
      '<Return>',
      '<Return>x',
      '<F1><Return>',
      '<C-Return>',
    ]) {
      expect(
        inspectShortcut(
          EMPTY_BINDINGS,
          { context: 'reader-outline', action: 'uiCancel', previous: null },
          bindingSequenceTokens(key)!,
        ),
      ).toEqual({ problem: 'native' });
    }
    expect(
      inspectShortcut(
        EMPTY_BINDINGS,
        { context: 'reader-outline', action: 'uiConfirm', previous: null },
        bindingSequenceTokens('<F2>')!,
      ),
    ).toEqual({ exact: undefined, prefixes: [] });
    expect(
      shortcutCatalog(DEFAULT_BINDING_SNAPSHOT, 'en').find(
        (entry) => entry.context === 'reader-outline' && entry.action === 'uiConfirm',
      ),
    ).toMatchObject({ keys: [], defaultKeys: [], source: 'unbound' });
  });
});
