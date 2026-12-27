import { describe, expect, it } from 'vitest';

import {
  DEFAULT_BINDINGS,
  DEFAULT_BINDING_SNAPSHOT,
  DEFAULT_PREFIX_BINDINGS,
  compileBindings,
  migrateBindingOverrides,
  parseBindingKey,
  resolveBindings,
} from '../../src/input/bindings';
import type { BindingContext, BindingSnapshot } from '../../src/core/binding-types';
import { advanceInput, resolveInputTimeout } from '../../src/input/engine';
import { guideEntries } from '../../src/input/key-guide';
import {
  bindingSequenceTokens,
  serializeBindingTokens,
  tokenPrefix,
} from '../../src/input/key-sequence';

function strictPrefixPairs(bindings: BindingSnapshot, mode?: BindingContext): string[] {
  const pairs: string[] = [];
  for (const exact of bindings.entries) {
    if (mode && exact.mode !== mode) continue;
    for (const longer of bindings.entries) {
      if (
        exact.mode === longer.mode &&
        exact.tokens.length < longer.tokens.length &&
        tokenPrefix(exact.tokens, longer.tokens)
      )
        pairs.push(`${exact.key} -> ${longer.sequence}`);
    }
  }
  return pairs.sort();
}

const token = (sequence: string) => bindingSequenceTokens(sequence)![0];

function press(mode: BindingContext, sequence: string, bindings = DEFAULT_BINDING_SNAPSHOT) {
  return advanceInput(
    {
      mode,
      keyBuffer: [],
      countBuffer: '',
      bindings,
      allowCountPrefix: mode === 'reader-normal' || mode === 'main-normal',
    },
    token(sequence),
  );
}

describe('0.1.0 default keymap freeze', () => {
  it('contains no exact default binding that is also a longer-command prefix', () => {
    expect(strictPrefixPairs(DEFAULT_BINDING_SNAPSHOT)).toEqual([]);

    expect(strictPrefixPairs(DEFAULT_BINDING_SNAPSHOT, 'main-select')).toEqual([]);
  });

  it('keeps non-Normal mode keymaps exact with no sibling-mode inheritance', () => {
    expect(press('main-select', ':')).toMatchObject({ kind: 'pass' });
    expect(press('main-select', 'd')).toMatchObject({ kind: 'pass' });
    expect(press('reader-select', ':')).toMatchObject({ kind: 'pass' });
  });

  it('keeps Main native View search actions under the shared Space Find group', () => {
    expect(DEFAULT_BINDINGS['main-normal:<Space>fq']).toBe('mainQuickSearch');
    expect(DEFAULT_BINDINGS['main-normal:<Space>fa']).toBe('mainAdvancedSearch');
    expect(press('main-normal', '<Space>')).toMatchObject({ kind: 'pending' });
  });

  it('opens the Jump Trail only from Normal mode, with Alt+Up or the active leader', () => {
    for (const mode of ['main-normal', 'reader-normal'] as const) {
      expect(press(mode, '<M-Up>')).toMatchObject({ kind: 'execute', action: 'jump-trail.open' });
      for (const leader of ['<Space>', '<F8>']) {
        const bindings = resolveBindings('', leader);
        const start = press(mode, leader, bindings);
        expect(start.kind).toBe('pending');
        expect(
          advanceInput({ ...start.state, bindings, allowCountPrefix: true }, token('j')),
        ).toMatchObject({ kind: 'execute', action: 'jump-trail.open' });
      }
    }
    for (const mode of ['main-select', 'reader-select'] as const) {
      expect(press(mode, '<M-Up>')).toMatchObject({ kind: 'pass' });
      expect(press(mode, '<Space>')).toMatchObject({ kind: 'pass' });
    }
  });

  it('keeps Reader Find available without dispatching the former references shortcut', () => {
    const bindings = resolveBindings('');
    const leader = press('reader-normal', '<Space>', bindings);
    expect(leader.kind).toBe('pending');
    const find = advanceInput({ ...leader.state, bindings, allowCountPrefix: true }, token('f'));
    expect(find.kind).toBe('pending');
    const context = { ...find.state, bindings, allowCountPrefix: true };
    expect(advanceInput(context, token('r'))).toMatchObject({ kind: 'pass' });
    expect(advanceInput(context, token('f'))).toMatchObject({
      kind: 'execute',
      action: 'findAllItems',
    });
  });

  it('resolves Space p s to Neo Settings in Main and Reader without a strict-prefix collision', () => {
    expect(DEFAULT_BINDINGS['main-normal:<Space>pp']).toBe('managePlugins');
    expect(DEFAULT_BINDINGS['main-normal:<Space>ps']).toBe('openNeoSettings');
    expect(DEFAULT_BINDINGS['reader-normal:<Space>pp']).toBe('managePlugins');
    expect(DEFAULT_BINDINGS['reader-normal:<Space>ps']).toBe('openNeoSettings');
    const bindings = resolveBindings('');
    for (const mode of ['main-normal', 'reader-normal'] as const) {
      const start = press(mode, '<Space>', bindings);
      const prefix = advanceInput(
        { ...start.state, mode, bindings, allowCountPrefix: true },
        token('p'),
      );
      expect(prefix.kind).toBe('pending');
      expect(
        advanceInput({ ...prefix.state, mode, bindings, allowCountPrefix: true }, token('s')),
      ).toMatchObject({ kind: 'execute', action: 'openNeoSettings' });
    }
  });

  it('keeps the Notes finder in both Main and Reader', () => {
    expect(DEFAULT_BINDINGS['main-normal:<Space>fn']).toBe('findNotes');
    expect(DEFAULT_BINDINGS['reader-normal:<Space>fn']).toBe('findNotes');
  });

  it('opens Zotero Bases under Space o without changing item bindings', () => {
    const bindings = resolveBindings('{"main-normal:q":"openCommandPalette"}');
    for (const mode of ['main-normal', 'reader-normal'] as const) {
      expect(guideEntries(bindings, mode, bindingSequenceTokens('<Space>')!, 'en')).toContainEqual({
        key: 'o',
        label: 'Open',
        isGroup: true,
      });
      expect(bindings.bindings[`${mode}:<Space>ob`]).toBe('openZoteroBases');
    }
    expect(bindings.bindings['main-normal:o']).toBe('mainOpenPDF');
  });

  it('keeps newly added defaults on first resolution with existing compact overrides', () => {
    const bindings = resolveBindings('{"main-normal:q":"openCommandPalette"}');
    expect(bindings.bindings['main-normal:<Space>ps']).toBe('openNeoSettings');
    expect(bindings.bindings['reader-normal:<Space>ps']).toBe('openNeoSettings');
  });

  it('shares collection membership keys with Reader item context', () => {
    expect(DEFAULT_BINDINGS['reader-normal:<Space>ca']).toBe('addToCollection');
    expect(DEFAULT_BINDINGS['reader-normal:<Space>cr']).toBe('removeFromCollection');
  });

  it('shares collection membership under the Space c group', () => {
    expect(DEFAULT_BINDINGS['main-normal:<Space>ca']).toBe('addToCollection');
    expect(DEFAULT_BINDINGS['main-normal:<Space>cr']).toBe('removeFromCollection');
    expect(press('main-normal', '<Space>')).toMatchObject({ kind: 'pending' });
  });

  it('preserves explicit gr overrides without reinstating the old defaults', () => {
    const bindings = resolveBindings(
      JSON.stringify({
        'reader-normal:gr': 'mainReturnContext',
        'main-normal:gr': 'mainReturnContext',
      }),
    );
    for (const mode of ['reader-normal', 'main-normal'] as const) {
      const pending = press(mode, 'g', bindings);
      expect(
        advanceInput({ ...pending.state, bindings, allowCountPrefix: true }, token('r')),
      ).toMatchObject({ kind: 'execute', action: 'navigateBack' });
    }
    expect(
      resolveBindings('{"reader-normal:gr":null}').bindings['reader-normal:gr'],
    ).toBeUndefined();
  });

  it('reserves Vim-style Main local find keys without colliding with direct prefixes', () => {
    expect(DEFAULT_BINDINGS['main-normal:/']).toBe('openSearch');
    expect(DEFAULT_BINDINGS['main-normal:n']).toBe('findNext');
    expect(DEFAULT_BINDINGS['main-normal:N']).toBe('findPrevious');
    expect(press('main-normal', '/')).toMatchObject({ kind: 'execute', action: 'openSearch' });
    expect(press('main-normal', 'n')).toMatchObject({ kind: 'execute', action: 'findNext' });
    expect(press('main-normal', 'N')).toMatchObject({ kind: 'execute', action: 'findPrevious' });
  });

  it('uses Space as the Main command leader and s as the persistent-set operation', () => {
    expect(DEFAULT_BINDINGS['main-normal:s']).toBe('mainToggleSelection');
    expect(DEFAULT_BINDINGS['main-select:s']).toBe('mainSelectFinish');
    expect(DEFAULT_BINDINGS['main-normal:<Space>ss']).toBe('manageSelection');
    expect(DEFAULT_BINDINGS['main-normal:<Space>sc']).toBe('mainClearSelection');
    expect(DEFAULT_BINDINGS['main-normal:<Esc>']).toBe('mainCancelTarget');
    expect('main-normal:<Space>' in DEFAULT_BINDINGS).toBe(false);
    expect('main-select:<Space>' in DEFAULT_BINDINGS).toBe(false);
    expect(DEFAULT_BINDINGS['main-normal:<Space>ta']).toBe('addTag');
    expect(DEFAULT_BINDINGS['main-normal:<Space>ff']).toBe('findAllItems');
    expect(DEFAULT_BINDINGS['main-select:v']).toBe('mainSelectCancel');
    expect(DEFAULT_BINDINGS['main-select:<Esc>']).toBe('mainSelectCancel');
    expect(press('main-normal', 's')).toMatchObject({
      kind: 'execute',
      action: 'mainToggleSelection',
    });
    expect(press('main-normal', '<Esc>')).toMatchObject({
      kind: 'execute',
      action: 'mainCancelTarget',
    });
    expect(press('main-normal', '<Space>')).toMatchObject({ kind: 'pending' });

    expect(press('main-select', 's')).toMatchObject({
      kind: 'execute',
      action: 'mainSelectFinish',
    });
    expect(DEFAULT_BINDING_SNAPSHOT.bindings['main-select:<Space>ia']).toBeUndefined();
  });

  it('does not confuse named keys with printable prefixes', () => {
    const bindings = compileBindings({
      'main-normal:e': 'mainFocusTree',
      'main-normal:<Enter>': 'mainActivate',
      'main-normal:<Esc>': 'mainSelectCancel',
      'main-normal:d': 'mainNavDown',
      'main-normal:<Del>': 'mainTrashItems',
    });

    expect(strictPrefixPairs(bindings)).toEqual([]);
    expect(press('main-normal', 'e', bindings)).toMatchObject({
      kind: 'execute',
      action: 'mainFocusTree',
    });
    expect(press('main-normal', '<Enter>', bindings)).toMatchObject({
      kind: 'execute',
      action: 'mainActivate',
    });
    expect(press('main-normal', 'd', bindings)).toMatchObject({
      kind: 'execute',
      action: 'mainNavDown',
    });
    expect(press('main-normal', '<Del>', bindings)).toMatchObject({
      kind: 'execute',
      action: 'mainTrashItems',
    });
  });

  it('uses y for copyTarget while preserving f, Y and Select y', () => {
    expect(press('reader-normal', 'f')).toMatchObject({
      kind: 'execute',
      action: 'followLink',
      count: 0,
    });
    expect(press('reader-normal', 'y')).toMatchObject({
      kind: 'execute',
      action: 'copyTarget',
      count: 0,
    });
    expect(press('reader-normal', 'Y')).toMatchObject({
      kind: 'execute',
      action: 'yankAnnotationComment',
      count: 0,
    });
    expect(press('reader-select', 'y')).toMatchObject({
      kind: 'execute',
      action: 'copySelection',
      count: 0,
    });
  });

  it('retires development-era yy defaults instead of preserving them as overrides', () => {
    const migrated = migrateBindingOverrides(
      0,
      JSON.stringify({
        'reader-normal:yy': 'yankAnnotationComment',
        'reader-select:yy': 'yankParagraph',
      }),
    );

    expect(migrated).toBe('');
    const bindings = resolveBindings(migrated);
    expect(bindings.bindings['reader-normal:Y']).toBe('yankAnnotationComment');
    expect(bindings.bindings['reader-normal:yy']).toBeUndefined();
    expect(bindings.bindings['reader-select:yy']).toBeUndefined();
  });
});

describe('default prefix namespaces', () => {
  it('names every built-in strict prefix and gives each label an executable descendant', () => {
    for (const { mode, tokens } of DEFAULT_BINDING_SNAPSHOT.entries) {
      for (let length = 1; length < tokens.length; length += 1) {
        const prefix = `${mode}:${serializeBindingTokens(tokens.slice(0, length))}`;
        expect(
          Object.hasOwn(DEFAULT_PREFIX_BINDINGS, prefix),
          `Missing explicit label: ${prefix}`,
        ).toBe(true);
      }
    }
    for (const [key, node] of Object.entries(DEFAULT_PREFIX_BINDINGS)) {
      expect(node.label.en).not.toBe('');
      const parsed = parseBindingKey(key);
      if (!parsed) throw new Error(`Invalid default prefix: ${key}`);
      expect(
        DEFAULT_BINDING_SNAPSHOT.entries.some(
          (child) =>
            child.mode === parsed.mode &&
            child.tokens.length > parsed.tokens.length &&
            tokenPrefix(parsed.tokens, child.tokens),
        ),
      ).toBe(true);
    }
  });

  it('waits on a named prefix without executing, then executes its child action', () => {
    const bindings = DEFAULT_BINDING_SNAPSHOT;
    let pending = press('main-normal', '<Space>', bindings);
    expect(pending).toMatchObject({ kind: 'pending', timeoutAction: null });
    if (pending.kind !== 'pending') throw new Error('Expected Space prefix');
    expect(resolveInputTimeout(pending)).toMatchObject({ kind: 'pass' });
    pending = advanceInput({ ...pending.state, bindings, allowCountPrefix: true }, token('f'));
    expect(pending).toMatchObject({ kind: 'pending', timeoutAction: null });
    if (pending.kind !== 'pending') throw new Error('Expected Find prefix');
    expect(resolveInputTimeout(pending)).toMatchObject({ kind: 'pass' });
    expect(
      advanceInput({ ...pending.state, bindings, allowCountPrefix: true }, token('q')),
    ).toMatchObject({ kind: 'execute', action: 'mainQuickSearch' });
  });

  it('keeps unbindings and new shortcuts within their own modes', () => {
    const bindings = resolveBindings(
      JSON.stringify({
        'main-select:gg': null,
        'reader-normal:<Space>fq': 'scrollDown',
      }),
    );
    expect(bindings.bindings['reader-normal:<Space>fq']).toBe('scrollDown');
    expect(bindings.bindings['main-normal:<Space>fq']).toBe('mainQuickSearch');
    expect(press('main-select', 'g', bindings)).toMatchObject({ kind: 'pass' });
    expect(press('main-normal', 'g', bindings)).toMatchObject({ kind: 'pending' });
  });

  it('matches every step of a custom strict prefix only in its own mode', () => {
    const bindings = resolveBindings(
      JSON.stringify({ 'main-select:<Space>xy': 'mainSelectFinish' }),
    );
    const start = press('main-select', '<Space>', bindings);
    expect(start).toMatchObject({ kind: 'pending', timeoutAction: null });
    const next = advanceInput({ ...start.state, bindings, allowCountPrefix: false }, token('x'));
    expect(next).toMatchObject({ kind: 'pending', timeoutAction: null });
    expect(
      advanceInput({ ...next.state, bindings, allowCountPrefix: false }, token('y')),
    ).toMatchObject({ kind: 'execute', action: 'mainSelectFinish' });
    expect(press('reader-select', '<Space>', bindings)).toMatchObject({ kind: 'pass' });
  });

  it('keeps legacy ambiguous overrides available on timeout', () => {
    const bindings = resolveBindings(JSON.stringify({ 'main-normal:g': 'mainNavFirst' }));
    expect(press('main-normal', 'g', bindings)).toMatchObject({
      kind: 'pending',
      timeoutAction: 'mainNavFirst',
    });
  });
});
