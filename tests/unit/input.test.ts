import { describe, expect, it } from 'vitest';
import { ACTION_IDS, isActionId, type ActionId } from '../../src/core/actions';
import type { BindingMap, KeyToken } from '../../src/core/binding-types';
import {
  DEFAULT_BINDINGS,
  compileBindings,
  encodeBindingOverrides,
  migrateBindingOverrides,
  parseBindingKey,
  parseBindingOverrides,
  preparePortableBindingOverrides,
  resolveBindings,
} from '../../src/input/bindings';
import {
  advanceInput,
  backspacePendingInput,
  cancelPendingInput,
  resolveInputTimeout,
  type InputContext,
  type InputDecision,
  type InputState,
} from '../../src/input/engine';
import { bindingSequenceTokens } from '../../src/input/key-sequence';
import { keyString, type KeyEventLike } from '../../src/input/keys';
import { shortcutCatalog } from '../../src/input/shortcut-catalog';

const lookup = (raw: string) => resolveBindings(raw).bindings;
const key = (token: string) => token as KeyToken;
const buffer = (notation: string) => bindingSequenceTokens(notation)!;
const event = (key: string, modifiers: Partial<KeyEventLike> = {}): KeyEventLike => ({
  key,
  ctrlKey: false,
  altKey: false,
  metaKey: false,
  shiftKey: false,
  ...modifiers,
});

const normalState = (overrides: Partial<InputState> = {}): InputState => ({
  mode: 'reader-normal',
  keyBuffer: [],
  countBuffer: '',
  ...overrides,
});

const context = (
  state: InputState = normalState(),
  bindings: BindingMap = {},
  allowCountPrefix = true,
): InputContext => ({ ...state, bindings: compileBindings(bindings), allowCountPrefix });

const press = (context: InputContext, token: string) => advanceInput(context, key(token));

function expectPending(decision: InputDecision): Extract<InputDecision, { kind: 'pending' }> {
  expect(decision.kind).toBe('pending');
  if (decision.kind !== 'pending') {
    throw new Error('Expected input to remain pending');
  }
  return decision;
}

describe('keyString', () => {
  it('normalizes platform and modifier chords into binding syntax', () => {
    expect(keyString(event('d', { metaKey: true }))).toBe('ctrl+d');
    expect(keyString(event('f', { ctrlKey: true, altKey: true }))).toBe('ctrl+alt+f');
    expect(keyString(event('ArrowDown'))).toBe('arrowdown');
    expect(keyString(event('Tab', { shiftKey: true }))).toBe('shift+tab');
    expect(keyString(event(' ', { shiftKey: true }))).toBe('shift+ ');
    expect(keyString(event('ArrowDown', { ctrlKey: true, shiftKey: true }))).toBe(
      'ctrl+shift+arrowdown',
    );
  });

  it('preserves printable key case and ignores modifier-only or unusable events', () => {
    expect(keyString(event('G'))).toBe('G');
    expect(keyString(event('🙂'))).toBe('🙂');
    expect(keyString(event('Control', { ctrlKey: true }))).toBe('');
    expect(keyString(event('Dead'))).toBe('');
    expect(keyString(event('Unidentified'))).toBe('');
    expect(keyString(event(''))).toBe('');
    expect(keyString(event('constructor'))).toBe('constructor');
  });
});

describe('binding parsing and overrides', () => {
  it('ignores removed tab enhancement bindings while retaining Workspace actions', () => {
    for (const action of [
      'tabFocusSidebar',
      'tabToggleSidebar',
      'mainCreateReadingGroup',
      'mainAppendReadingGroup',
      'tabCreateGroup',
      'tabRenameGroup',
      'tabCloseEntry',
      'tabToggleGroup',
      'tabCloseGroup',
      'tabUngroup',
      'tabRemoveFromGroup',
    ]) {
      expect(isActionId(action)).toBe(false);
    }
    expect(parseBindingKey('tabs-input:<Enter>')).toBeNull();
    expect(parseBindingKey('tabs-list:j')).toBeNull();
    expect(
      parseBindingOverrides(
        JSON.stringify({
          'tabs-list:j': 'uiNext',
          'main-normal:<Space>bb': 'tabFocusSidebar',
          'main-normal:q': 'switchTab',
        }),
      ),
    ).toEqual({ 'main-normal:q': 'switchTab' });
    for (const action of ['switchTab', 'closeCurrentTab', 'previousTab', 'nextTab']) {
      expect(isActionId(action)).toBe(true);
    }
  });

  it('ignores the retired body selection action without reserving its old shortcut', () => {
    const retired = JSON.stringify({
      'reader-normal:<Space>rb': 'toggleBodySelection',
      'reader-normal:x': 'toggleBodySelection',
      'reader-normal:<Space>ro': 'toggleBodySelection',
    });
    expect(isActionId('toggleBodySelection')).toBe(false);
    expect(lookup('')['reader-normal:<Space>rb']).toBeUndefined();
    expect(parseBindingOverrides(retired)).toEqual({});
    expect(migrateBindingOverrides(0, retired)).toBe('');
    expect(lookup(retired)['reader-normal:x']).toBeUndefined();
    expect(lookup(retired)['reader-normal:<Space>ro']).toBe('focusReaderOutline');

    const replacement = JSON.stringify({ 'reader-normal:<Space>rb': 'toggleReadingMode' });
    expect(parseBindingOverrides(replacement)).toEqual({
      'reader-normal:<Space>rb': 'toggleReadingMode',
    });
    expect(lookup(replacement)['reader-normal:<Space>rb']).toBe('toggleReadingMode');
  });

  it('ignores saved reference and metadata actions without hiding surviving defaults', () => {
    const retired = JSON.stringify({
      'reader-normal:<Space>fr': 'openReferences',
      'main-normal:<Space>ff': 'inspectMetadata',
      'main-normal:<Space>fc': 'inspectCollectionMetadata',
    });
    expect(parseBindingOverrides(retired)).toEqual({});
    const bindings = lookup(retired);
    expect(bindings['reader-normal:<Space>fr']).toBeUndefined();
    expect(bindings['main-normal:<Space>ff']).toBe('findAllItems');
    expect(bindings['main-normal:<Space>fc']).toBe('findCollectionItems');
  });

  it('executes token defaults while keeping separate character fallback actions', () => {
    const bindings = resolveBindings('');
    for (const [key, action] of [
      ['h', 'extendTokenBackward'],
      ['l', 'extendTokenForward'],
      ['j', 'extendTokenDown'],
      ['k', 'extendTokenUp'],
      ['H', 'extendLeft'],
      ['L', 'extendRight'],
    ]) {
      expect(
        press(
          {
            mode: 'reader-select',
            keyBuffer: [],
            countBuffer: '',
            bindings,
            allowCountPrefix: false,
          },
          key!,
        ),
      ).toMatchObject({ kind: 'execute', action });
    }
  });

  it('does not freeze retired Select defaults when migrating full legacy tables', () => {
    const migrated = migrateBindingOverrides(
      0,
      JSON.stringify({
        'visual:h': 'extendLeft',
        'visual:l': 'extendRight',
        'visual:j': 'extendDown',
        'visual:k': 'extendUp',
        'visual:q': 'extendLeft',
      }),
    );
    expect(JSON.parse(migrated)).toEqual({ 'reader-select:q': 'extendLeft' });
    expect(lookup(migrated)['reader-select:h']).toBe('extendTokenBackward');
    expect(lookup(migrated)['reader-select:q']).toBe('extendLeft');
  });
  it('parses known modes and retains complete key sequences', () => {
    expect(parseBindingKey('reader-normal:<C-d>')).toMatchObject({
      mode: 'reader-normal',
      sequence: '<C-d>',
    });
    expect(parseBindingKey('main-normal:<Space>gg')).toMatchObject({
      mode: 'main-normal',
      sequence: '<Space>gg',
    });
    expect(parseBindingKey('note-normal:diw')).toBeNull();
    expect(parseBindingKey('note-insert:<Esc>')).toBeNull();
  });

  it('parses colon command bindings without widening their mode', () => {
    expect(parseBindingKey('reader-normal::')).toMatchObject({
      mode: 'reader-normal',
      sequence: ':',
    });
    expect(parseBindingKey('main-normal::')).toMatchObject({ mode: 'main-normal', sequence: ':' });
  });

  it('rejects malformed binding keys', () => {
    expect(parseBindingKey('normal')).toBeNull();
    expect(parseBindingKey(':j')).toBeNull();
    expect(parseBindingKey('reader:j')).toBeNull();
    expect(parseBindingKey('reader-normal:')).toBeNull();
  });

  it('round-trips notation aliases, literal delimiters and Unicode without changing the key path', () => {
    const chords = [
      ['<M-c-C-s-a>', '<C-M-A>', ['ctrl+alt+A']],
      ['<C->>>', '<C->>>', ['ctrl+>', '>']],
      ['<M-<>', '<M-lt>', ['alt+<']],
      ['<C-+>', '<C-+>', ['ctrl++']],
      ['<s-SPAce>', '<S-Space>', ['shift+ ']],
      ['<cr><Return>', '<Enter><Return>', ['enter', 'return']],
      ['<s-f24>🟢', '<S-F24>🟢', ['shift+f24', '🟢']],
      ['<c-🟢>', '<C-🟢>', ['ctrl+🟢']],
    ] as const;
    for (const [authored, saved, tokens] of chords) {
      const expected = { key: `reader-normal:${saved}`, sequence: saved, tokens };
      expect(parseBindingKey(`normal:${authored}`)).toMatchObject(expected);
      expect(parseBindingKey(`reader-normal:${saved}`)).toMatchObject(expected);
    }

    for (const invalid of [
      '<C->',
      '<C-<x>',
      `<invalid${'>'.repeat(2048)}`,
      '<F25>',
      '<S-7>',
      '<constructor>',
    ]) {
      expect(parseBindingKey(`reader-normal:${invalid}`)).toBeNull();
    }
  });

  it('distinguishes legacy named keys from literal words without reinterpreting retired key names', () => {
    const raw = JSON.stringify({
      'normal:custom-tab': 'scrollDown',
      'normal:<broken>🟢': 'scrollUp',
      'normal:Ctrl+F24a': 'nextPage',
      'normal:Ctrl+F25a': 'prevPage',
      'normal:Ctrl+MeDiApLaYpAuSeG': 'nextTab',
    });
    const expected = {
      'reader-normal:custom-tab': 'scrollDown',
      'reader-normal:<lt>broken>🟢': 'scrollUp',
      'reader-normal:<C-F24>a': 'nextPage',
      'reader-normal:<C-F2>5a': 'prevPage',
    };
    expect(parseBindingOverrides(migrateBindingOverrides(12, raw))).toEqual(expected);
    expect(preparePortableBindingOverrides(12, raw)).toBeNull();
  });

  it('rejects ambiguous portable aliases but locally uses the last admissible override', () => {
    for (const [first, last] of [
      ['normal:<CR>', 'reader-normal:<Enter>'],
      ['main:<c-m-d>', 'main-normal:<M-C-C-d>'],
      ['visual:<S-h>', 'reader-select:H'],
    ] as const) {
      for (const keys of [
        [first, last],
        [last, first],
      ] as const) {
        const raw = JSON.stringify({ [keys[0]]: 'scrollDown', [keys[1]]: null });
        const canonical = parseBindingKey(first)!.key;
        expect(parseBindingOverrides(raw)).toEqual({ [canonical]: null });
        expect(lookup(raw)[canonical]).toBeUndefined();
        expect(preparePortableBindingOverrides(23, raw)).toBeNull();
      }
    }
  });

  it('accepts action and null overrides while rejecting invalid payload entries', () => {
    expect(
      parseBindingOverrides(
        JSON.stringify({
          'reader-normal:j': 'scrollUp',
          'reader-normal:x': null,
          normal: 'scrollDown',
          'reader:j': 'scrollUp',
          'reader-normal:': 'scrollDown',
          'reader-normal:q': 'notAnAction',
          'reader-normal:y': ['scrollDown'],
          'reader-normal:z': 42,
          'reader-normal:Z': false,
          'reader-normal:custom': { action: 'scrollDown' },
          'constructor:x': 'scrollDown',
          'reader-normal:W': 'constructor',
        }),
      ),
    ).toEqual({
      'reader-normal:j': 'scrollUp',
      'reader-normal:x': null,
    });

    expect(parseBindingOverrides(JSON.stringify(['reader-normal:j', 'scrollUp']))).toEqual({});
    expect(parseBindingOverrides(JSON.stringify(42))).toEqual({});
    expect(parseBindingOverrides('null')).toEqual({});
  });

  it('rejects malformed custom binding payloads and leaves defaults available', () => {
    expect(parseBindingOverrides('{')).toEqual({});
    expect(lookup('{')['reader-normal:j']).toBe('scrollDown');

    const bindings = lookup(
      JSON.stringify({
        'reader-normal:j': 'scrollUp',
        'reader-normal:': 'scrollDown',
        'reader-normal:x': 'notAnAction',
      }),
    );
    expect(bindings['reader-normal:j']).toBe('scrollUp');
    expect(bindings['reader-normal:k']).toBe('scrollUp');
    expect(bindings['reader-normal:']).toBeUndefined();
    expect(bindings['reader-normal:x']).toBeUndefined();
  });
  it('applies overrides and treats null as an authoritative unbind', () => {
    const bindings = lookup(
      JSON.stringify({
        'reader-normal:j': null,
        'reader-normal:x': 'scrollDown',
        'main-normal:<Enter>': null,
      }),
    );

    expect(bindings['reader-normal:j']).toBeUndefined();
    expect(bindings['reader-normal:x']).toBe('scrollDown');
    expect(bindings['reader-normal:k']).toBe('scrollUp');
    expect(bindings['reader-normal:h']).toBe('prevPage');
    expect(bindings['main-normal:<Enter>']).toBeUndefined();
    expect(bindings['main-normal:<Return>']).toBe('mainActivate');
  });

  it('observes override, unbind, reset, and restored preference transitions immediately', () => {
    const override = '{"reader-normal:j":"scrollUp"}';
    const unbound = '{"reader-normal:j":null}';
    for (const [raw, expected] of [
      [override, 'scrollUp'],
      [unbound, undefined],
      ['', 'scrollDown'],
      [override, 'scrollUp'],
    ] as const) {
      const active = resolveBindings(raw);
      const decision = press({ ...normalState(), bindings: active, allowCountPrefix: true }, 'j');
      if (expected === undefined) expect(decision.kind).toBe('pass');
      else expect(decision).toMatchObject({ kind: 'execute', action: expected });
    }
  });

  it('projects only the requested mode', () => {
    const bindings = compileBindings({
      'reader-normal:j': 'scrollDown',
      'main-normal:j': 'mainNavDown',
    });
    expect(bindings.node('reader-normal', [])?.children).toEqual({ j: { action: 'scrollDown' } });
    expect(bindings.node('main-normal', [])?.children).toEqual({ j: { action: 'mainNavDown' } });
  });

  it('honors explicit history-key overrides independently', () => {
    const bindings = lookup('{"reader-normal:<C-o>":"scrollDown","reader-normal:f":"scrollUp"}');
    expect(bindings['reader-normal:<C-o>']).toBe('scrollDown');
    expect(bindings['reader-normal:<C-i>']).toBe('navigateForward');
    expect(bindings['reader-normal:f']).toBe('scrollUp');
  });

  it('retains Jump Trail overrides and presents them in the Normal-mode shortcut catalog', () => {
    const overrides = JSON.stringify({
      'main-normal:<M-Up>': null,
      'main-normal:<F9>': 'jump-trail.open',
      'reader-normal:<Space>j': null,
      'reader-normal:<M-Up>': 'scrollUp',
      'reader-normal:<F8>': 'jump-trail.open',
    });
    const bindings = resolveBindings(overrides, ',');
    expect(keyString(event('ArrowUp', { altKey: true }))).toBe('alt+arrowup');
    expect(bindings.bindings['main-normal:<M-Up>']).toBeUndefined();
    expect(bindings.bindings['reader-normal:,j']).toBeUndefined();
    expect(bindings.bindings['reader-normal:<M-Up>']).toBe('scrollUp');
    expect(resolveBindings(encodeBindingOverrides(bindings, ','), ',').bindings).toEqual(
      bindings.bindings,
    );
    const rows = shortcutCatalog(bindings, 'en').filter(
      ({ action }) => action === 'jump-trail.open',
    );
    expect(rows).toHaveLength(2);
    expect(rows).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          context: 'main-normal',
          label: 'Open Jump Trail',
          keys: expect.arrayContaining([',j', '<F9>']),
          source: 'custom',
        }),
        expect.objectContaining({
          context: 'reader-normal',
          label: 'Open Jump Trail',
          keys: ['<F8>'],
          source: 'custom',
        }),
      ]),
    );
  });
  it('migrates persisted Reader history action values to unified navigation', () => {
    const legacy = JSON.stringify({
      'reader-normal:<C-o>': 'historyBack',
      'reader-normal:<C-i>': 'historyForward',
      'main-normal:x': 'historyBack',
      'note-normal:x': 'historyForward',
      'main-normal:<C-o>': null,
      'reader-normal:z': 'scrollDown',
    });
    const canonical = {
      'main-normal:<C-o>': null,
      'main-normal:x': 'navigateBack',
      'reader-normal:<C-i>': 'navigateForward',
      'reader-normal:<C-o>': 'navigateBack',
      'reader-normal:z': 'scrollDown',
    };

    expect(parseBindingOverrides(legacy)).toEqual(canonical);
    expect(JSON.parse(migrateBindingOverrides(7, legacy))).toEqual(canonical);
    expect(JSON.parse(migrateBindingOverrides(0, legacy))).toMatchObject({
      'main-normal:x': 'navigateBack',
      'reader-normal:z': 'scrollDown',
    });
    const resolved = lookup(legacy);
    expect(resolved['reader-normal:<C-o>']).toBe('navigateBack');
    expect(resolved['reader-normal:<C-i>']).toBe('navigateForward');
    expect(resolved['main-normal:<C-o>']).toBeUndefined();
    expect(resolved['main-normal:x']).toBe('navigateBack');
  });
  it('honors explicit Reader zoom overrides', () => {
    const bindings = lookup(
      JSON.stringify({
        'reader-normal:zI': 'zoomOut',
        'reader-normal:zO': 'zoomIn',
        'reader-normal:z0': 'zoomOut',
        'reader-normal:=': 'zoomIn',
      }),
    );
    expect(bindings['reader-normal:zI']).toBe('zoomOut');
    expect(bindings['reader-normal:zO']).toBe('zoomIn');
    expect(bindings['reader-normal:z0']).toBe('zoomOut');
    expect(bindings['reader-normal:=']).toBe('zoomIn');
  });
  it('carries Main explicit unbindings through the direct-prefix and Space leader migrations', () => {
    const migrated = migrateBindingOverrides(
      11,
      JSON.stringify({
        'main-normal: ff': null,
        'main-normal: ta': null,
        'main-normal: q': null,
        'main-normal: e': null,
        'main-normal: custom': 'nextTab',
        'reader-normal: ff': null,
      }),
    );

    expect(JSON.parse(migrated)).toEqual({
      'main-normal:custom': 'nextTab',
      'main-normal:e': null,
      'main-normal:<Space>ff': null,
      'main-normal:<Space>q': null,
      'main-normal:<Space>ta': null,
      'reader-normal:<Space>ff': null,
    });
  });

  it('encodes compact deterministic deltas from the defaults', () => {
    expect(encodeBindingOverrides(compileBindings(DEFAULT_BINDINGS))).toBe('');

    const changed: Record<string, ActionId> = { ...DEFAULT_BINDINGS };
    changed['reader-normal:j'] = 'scrollUp';
    changed['reader-normal:x'] = 'zoomIn';

    const reordered: Record<string, ActionId> = {
      'reader-normal:x': 'zoomIn',
      ...DEFAULT_BINDINGS,
      'reader-normal:j': 'scrollUp',
    };
    const expected = '{"reader-normal:j":"scrollUp","reader-normal:x":"zoomIn"}';

    expect(encodeBindingOverrides(compileBindings(changed))).toBe(expected);
    expect(encodeBindingOverrides(compileBindings(reordered))).toBe(expected);
  });

  it('encodes null tombstones for defaults missing from the effective map', () => {
    const missingDefault: Record<string, ActionId> = { ...DEFAULT_BINDINGS };
    delete missingDefault['reader-normal:j'];

    expect(encodeBindingOverrides(compileBindings(missingDefault))).toBe(
      '{"reader-normal:j":null}',
    );
  });

  it('migrates legacy tables to deterministic compact overrides without inferred tombstones', () => {
    const legacyRows: Record<string, unknown> = {
      'reader-normal:j': 'scrollDown',
      'reader-normal:gr': 'mainReturnContext',
      'main-normal:gr': 'mainReturnContext',
      'reader-normal:zh': 'scrollLeft',
      'main-normal:enter': 'mainActivate',
      'reader-normal:H': 'scrollLeft',
      'reader-normal:L': 'scrollRight',
      'reader-normal:J': 'mainPrevTab',
      'reader-normal:K': 'mainNextTab',
      'main-normal:J': 'mainPrevTab',
      'main-normal:K': 'mainNextTab',
      'reader-normal: fb': 'mainFuzzyCollection',
      'reader-normal: bj': 'mainTabPick',
      'reader-normal: o': 'mainOpenPDF',
      'reader-normal: q': 'mainClosePDF',
      'main-normal: fb': 'mainFuzzyCollection',
      'main-normal: bj': 'mainTabPick',
      'main-normal: q': 'mainClosePDF',
      'reader-normal: n': 'mainNotesLayout',
      'main-normal: n': 'mainNotesLayout',
      'reader-normal: tp': 'mainTabPick',
      'main-normal: tp': 'mainTabPick',
      'main-normal:ctrl+u': 'mainRestoreTrashedItems',
      'main-normal:legacy-search': 'mainFocusSearch',
      'main-normal:old-advanced': 'mainAdvancedSearch',
      'main-normal:x': 'mainActivate',
      'reader-normal:custom': 'zoomIn',
    };
    const legacy = JSON.stringify(legacyRows);
    const reorderedLegacy = JSON.stringify(
      Object.fromEntries(Object.entries(legacyRows).reverse()),
    );
    const migrated = migrateBindingOverrides(0, legacy);

    expect(migrated).toBe('{"main-normal:x":"mainActivate","reader-normal:custom":"zoomIn"}');
    expect(migrateBindingOverrides(0, reorderedLegacy)).toBe(migrated);

    const resolved = lookup(migrated);
    expect(resolved['main-normal:x']).toBe('mainActivate');
    expect(resolved['reader-normal:custom']).toBe('zoomIn');
    expect(resolved['reader-normal:zh']).toBe('scrollLeft');
    expect(resolved['reader-normal:zl']).toBe('scrollRight');
    expect(resolved['reader-normal:H']).toBe('previousTab');
    expect(resolved['reader-normal:L']).toBe('nextTab');
    expect(resolved['reader-normal:J']).toBeUndefined();
    expect(resolved['main-normal:J']).toBeUndefined();
    expect(resolved['main-normal:legacy-search']).toBeUndefined();
    expect(resolved['main-normal:old-advanced']).toBeUndefined();
  });
  it('retires historical gr defaults but preserves deliberate legacy remaps', () => {
    expect(
      migrateBindingOverrides(
        0,
        JSON.stringify({
          'reader-normal:gr': 'mainReturnContext',
          'main-normal:gr': 'nextTab',
        }),
      ),
    ).toBe('{"main-normal:gr":"nextTab"}');
    const resolved = lookup('{"main-normal:gr":"nextTab"}');
    expect(resolved['reader-normal:gr']).toBeUndefined();
    expect(resolved['main-normal:gr']).toBe('nextTab');
  });
  it('migrates explicit return-context overrides to Back', () => {
    const compact = '{"reader-normal:x":"mainReturnContext"}';
    expect(parseBindingOverrides(compact)).toEqual({ 'reader-normal:x': 'navigateBack' });
    expect(lookup(compact)['reader-normal:x']).toBe('navigateBack');
    expect(
      migrateBindingOverrides(0, JSON.stringify({ 'reader-normal:x': 'mainReturnContext' })),
    ).toBe('{"reader-normal:x":"navigateBack"}');
  });
});

describe('input matcher', () => {
  it('executes an unambiguous exact binding and clears input state', () => {
    const bindings: BindingMap = { 'reader-normal:x': 'scrollDown' };

    expect(press(context(normalState(), bindings), 'x')).toEqual({
      kind: 'execute',
      state: normalState(),
      action: 'scrollDown',
      count: 0,
    });
  });

  it('executes a saved modified plus binding with the native key token', () => {
    const bindings = resolveBindings('{"reader-normal:<C-+>":"nextPage"}');
    const token = keyString(event('+', { ctrlKey: true }));
    expect(token).toBe('ctrl++');
    const decision = press({ ...normalState(), bindings, allowCountPrefix: true }, token);
    expect(decision).toMatchObject({ kind: 'execute', action: 'nextPage' });
  });

  it('waits for an exact binding that has a longer continuation, then resolves it on timeout', () => {
    const bindings: BindingMap = {
      'reader-normal:y': 'yankAnnotation',
      'reader-normal:yy': 'yankAnnotationComment',
    };
    const first = expectPending(press(context(normalState({ countBuffer: '12' }), bindings), 'y'));

    expect(first).toEqual({
      kind: 'pending',
      state: normalState({ keyBuffer: buffer('y'), countBuffer: '12' }),
      timeoutMs: 800,
      timeoutAction: 'yankAnnotation',
    });
    expect(resolveInputTimeout(first)).toEqual({
      kind: 'execute',
      state: normalState(),
      action: 'yankAnnotation',
      count: 12,
    });
  });

  it('executes the longer binding instead when its continuation arrives', () => {
    const bindings: BindingMap = {
      'reader-normal:y': 'yankAnnotation',
      'reader-normal:yy': 'yankAnnotationComment',
    };
    const first = expectPending(press(context(normalState({ countBuffer: '3' }), bindings), 'y'));

    expect(press(context(first.state, bindings), 'y')).toEqual({
      kind: 'execute',
      state: normalState(),
      action: 'yankAnnotationComment',
      count: 3,
    });
  });

  it('matches named-key and modifier tokens inside multi-key sequences', () => {
    const special: BindingMap = { 'reader-normal:<Enter>g': 'firstPage' };
    const firstSpecial = expectPending(press(context(normalState(), special), 'enter'));
    expect(press(context(firstSpecial.state, special), 'g')).toMatchObject({
      kind: 'execute',
      action: 'firstPage',
    });

    const chord: BindingMap = { 'reader-normal:<C-d>g': 'lastPage' };
    const firstChord = expectPending(press(context(normalState(), chord), 'ctrl+d'));
    expect(press(context(firstChord.state, chord), 'g')).toMatchObject({
      kind: 'execute',
      action: 'lastPage',
    });
    expect(backspacePendingInput(firstChord.state)).toEqual(normalState());
  });

  it('keeps a prefix-only binding pending longer and passes after its timeout', () => {
    const bindings: BindingMap = { 'reader-normal:gg': 'firstPage' };
    const pending = expectPending(press(context(normalState(), bindings), 'g'));

    expect(pending).toEqual({
      kind: 'pending',
      state: normalState({ keyBuffer: buffer('g') }),
      timeoutMs: 1200,
      timeoutAction: null,
    });
    expect(resolveInputTimeout(pending)).toEqual({ kind: 'pass', state: normalState() });
  });

  it('uses a valid single-key binding after an incomplete sequence fails', () => {
    const bindings: BindingMap = {
      'reader-normal:gg': 'firstPage',
      'reader-normal:x': 'scrollDown',
    };

    expect(press(context(normalState({ keyBuffer: buffer('g') }), bindings), 'x')).toEqual({
      kind: 'execute',
      state: normalState(),
      action: 'scrollDown',
      count: 0,
    });
  });

  it('accumulates a count prefix and supplies it to the following action', () => {
    const bindings: BindingMap = { 'reader-normal:j': 'scrollDown' };
    const first = press(context(normalState(), bindings), '3');
    const second = press(context(first.state, bindings), '2');

    expect(second).toEqual({
      kind: 'count',
      state: normalState({ countBuffer: '32' }),
    });
    expect(press(context(second.state, bindings), 'j')).toEqual({
      kind: 'execute',
      state: normalState(),
      action: 'scrollDown',
      count: 32,
    });
  });

  it('does not mistake an unmodified key for a ctrl or alt chord prefix', () => {
    const bindings: BindingMap = {
      'reader-normal:<C-d>': 'halfPageDown',
      'reader-normal:<M-d>': 'scrollDown',
    };

    expect(press(context(normalState(), bindings), 'd')).toEqual({
      kind: 'pass',
      state: normalState(),
    });
    expect(press(context(normalState(), bindings), 'ctrl+d')).toEqual({
      kind: 'execute',
      state: normalState(),
      action: 'halfPageDown',
      count: 0,
    });
  });

  it('clears counts and removes the last whole pending token', () => {
    const pending = normalState({ keyBuffer: buffer('g<C-d>'), countBuffer: '2' });
    expect(cancelPendingInput(pending)).toEqual(normalState());
    expect(backspacePendingInput(pending)).toEqual(
      normalState({ keyBuffer: buffer('g'), countBuffer: '2' }),
    );
    expect(backspacePendingInput(normalState())).toBeNull();
  });
});
