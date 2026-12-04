import { describe, expect, it } from 'vitest';
import { inspectShortcut } from '../../src/input/binding-editor';
import { compileBindings } from '../../src/input/bindings';
import { bindingSequenceTokens } from '../../src/input/key-sequence';

describe('single shortcut validation', () => {
  it('finds the exact named key without confusing it with similar tokens or text', () => {
    const bindings = compileBindings({
      'reader-normal:<CR>': 'editAnnotation',
      'reader-normal:<Return>': 'nextPage',
      'reader-normal:e': 'scrollUp',
    });
    const target = { context: 'reader-normal', action: 'scrollDown', previous: 'j' } as const;
    expect(inspectShortcut(bindings, target, bindingSequenceTokens('<Enter>')!)).toEqual({
      exact: 'editAnnotation',
      prefixes: [],
    });
    expect(
      inspectShortcut(
        bindings,
        { ...target, action: 'editAnnotation', previous: '<Enter>' },
        bindingSequenceTokens('<Enter>')!,
      ),
    ).toEqual({ exact: undefined, prefixes: [] });
  });

  it('names prefix conflicts in either direction, excluding the replaced key and other contexts', () => {
    const bindings = compileBindings({
      'reader-normal:g': 'scrollTop',
      'reader-normal:g<Enter>a': 'firstPage',
      'reader-normal:g<Enter>b': 'lastPage',
      'main-normal:g<Enter>': 'mainNavUp',
      'reader-normal:g<Return>': 'nextPage',
    });
    expect(
      inspectShortcut(
        bindings,
        { context: 'reader-normal', action: 'lastPage', previous: 'g<Enter>b' },
        bindingSequenceTokens('g<Enter>')!,
      ),
    ).toMatchObject({
      exact: undefined,
      prefixes: [
        { sequence: 'g', action: 'scrollTop' },
        { sequence: 'g<Enter>a', action: 'firstPage' },
      ],
    });
  });

  it('rejects an empty draft', () => {
    expect(
      inspectShortcut(
        compileBindings({}),
        { context: 'reader-normal', action: 'scrollDown', previous: null },
        [],
      ),
    ).toEqual({ problem: 'empty' });
  });
});
