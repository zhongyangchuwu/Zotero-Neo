import { describe, expect, it } from 'vitest';

import {
  bindingSequenceIsStrictPrefix,
  bindingSequenceTokens,
  canonicalBindingSequence,
  parseLegacyBindingSequence,
  serializeBindingTokens,
} from '../../src/input/key-sequence';

describe('Neovim-style key notation', () => {
  it('keeps printable text literal and reserves angle notation for symbolic keys', () => {
    expect(bindingSequenceTokens('enter')).toEqual(['e', 'n', 't', 'e', 'r']);
    expect(bindingSequenceTokens('f1')).toEqual(['f', '1']);
    expect(bindingSequenceTokens('<Enter>')).toEqual(['enter']);
    expect(bindingSequenceTokens('<F1>')).toEqual(['f1']);
    expect(bindingSequenceTokens('<f>')).toBeNull();
    expect(bindingSequenceTokens('<lt>')).toEqual(['<']);
  });

  it('parses modifiers and longer mixed sequences by token boundaries', () => {
    expect(bindingSequenceTokens('<C-d>g')).toEqual(['ctrl+d', 'g']);
    expect(bindingSequenceTokens('<S-Tab>')).toEqual(['shift+tab']);
    expect(bindingSequenceTokens('<C-S-Left>')).toEqual(['ctrl+shift+arrowleft']);
    expect(bindingSequenceTokens('<M-a>')).toEqual(['alt+a']);
    expect(bindingSequenceTokens('<C-->')).toEqual(['ctrl+-']);
    expect(bindingSequenceTokens('<C->>')).toEqual(['ctrl+>']);
    expect(bindingSequenceTokens('<C-lt>')).toEqual(['ctrl+<']);
    expect(bindingSequenceIsStrictPrefix('e', '<Enter>')).toBe(false);
    expect(bindingSequenceIsStrictPrefix('f', '<F1>')).toBe(false);
    expect(bindingSequenceIsStrictPrefix('g', 'gg')).toBe(true);
  });

  it('canonicalizes aliases without creating a second printable-key syntax', () => {
    expect(canonicalBindingSequence('<CR>')).toBe('<Enter>');
    expect(canonicalBindingSequence('<Escape>')).toBe('<Esc>');
    expect(canonicalBindingSequence('<Backspace>')).toBe('<BS>');
    expect(canonicalBindingSequence('<C-d>g')).toBe('<C-d>g');
    expect(canonicalBindingSequence('enter')).toBe('enter');
  });

  it('round-trips modifiers with literal plus, angle brackets and named keys', () => {
    const notation = '<C-+><C-M-+><C->><lt><F10>🙂';
    const tokens = bindingSequenceTokens(notation);
    expect(tokens).toEqual(['ctrl++', 'ctrl+alt++', 'ctrl+>', '<', 'f10', '🙂']);
    expect(serializeBindingTokens(tokens!)).toBe(notation);
    expect(serializeBindingTokens(['constructor'])).toBe('');
    expect(canonicalBindingSequence('<constructor>')).toBeNull();
  });

  it('migrates the ambiguous legacy flat grammar toward special-key behavior', () => {
    for (const [legacy, expected] of [
      ['enter', '<Enter>'],
      ['f10', '<F10>'],
      ['ctrl+d', '<C-d>'],
      ['ctrl+dg', '<C-d>g'],
      ['ctrl+f10', '<C-F10>'],
      ['shift+f24g', '<S-F24>g'],
      [' ff', '<Space>ff'],
      ['<', '<lt>'],
      ['custom-tab', 'custom-tab'],
      ['enterg', 'enterg'],
    ]) {
      const parsed = parseLegacyBindingSequence(legacy!);
      expect(parsed?.sequence).toBe(expected);
      expect(bindingSequenceTokens(parsed!.sequence)).toEqual(parsed?.tokens);
    }
  });
});
