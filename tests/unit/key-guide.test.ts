import { describe, expect, it } from 'vitest';

import { ACTION_LABELS } from '../../src/input/action-labels';
import { keyGuideLanguage } from '../../src/core/key-guide';
import {
  DEFAULT_BINDINGS,
  DEFAULT_PREFIX_BINDINGS,
  compileBindings,
  parseBindingKey,
  resolveBindings,
} from '../../src/input/bindings';
import { advanceInput, resolveInputTimeout } from '../../src/input/engine';
import {
  formatGuideKey,
  formatGuidePrefix,
  guideEntries,
  isGuidePrefix,
} from '../../src/input/key-guide';
import { bindingSequenceTokens } from '../../src/input/key-sequence';

const tokens = (sequence: string) => bindingSequenceTokens(sequence)!;
const key = (sequence: string) => tokens(sequence)[0];

const bindings = compileBindings({
  'reader-normal:<Space>e': 'toggleReaderSidebarOutline',
  'reader-normal:<Space>ff': 'findAllItems',
  'reader-normal:<Space>fc': 'findCollectionItems',
  'reader-normal:<Space>,': 'switchTab',
  'reader-normal:<Space>yy': 'mainYankCitekey',
});

describe('pending key guide projection', () => {
  it('projects only executable Space-leader continuations and group metadata', () => {
    expect(guideEntries(bindings, 'reader-normal', tokens('<Space>'), 'en')).toEqual([
      { key: ',', label: ACTION_LABELS.switchTab.en, isGroup: false },
      {
        key: 'e',
        label: ACTION_LABELS.toggleReaderSidebarOutline.en,
        isGroup: false,
      },
      {
        key: 'f',
        label: DEFAULT_PREFIX_BINDINGS['reader-normal:<Space>f'].label.en,
        isGroup: true,
      },
      {
        key: 'y',
        label: DEFAULT_PREFIX_BINDINGS['reader-normal:<Space>y'].label.en,
        isGroup: true,
      },
    ]);
  });

  it('uses every visible built-in PrefixBinding label from resolved bindings', () => {
    const resolved = resolveBindings('');
    const entries = guideEntries(resolved, 'main-normal', tokens('<Space>'), 'en');
    expect(entries).toContainEqual({ key: 's', label: 'Selection', isGroup: true });
    expect(entries).toContainEqual({
      key: ',',
      label: ACTION_LABELS.switchTab.en,
      isGroup: false,
    });

    for (const [key, node] of Object.entries(DEFAULT_PREFIX_BINDINGS)) {
      const binding = parseBindingKey(key);
      if (!binding) throw new Error(`Invalid built-in prefix: ${key}`);
      const { tokens } = binding;
      if (tokens.length < 2) continue; // No guide exists before the first key.
      const parent = tokens.slice(0, -1);
      const next = tokens[tokens.length - 1];
      for (const language of ['en', 'zh-CN'] as const) {
        const group = guideEntries(resolved, binding.mode, parent, language).find(
          (entry) => entry.key === next,
        );
        expect(group, `Missing ${language} guide group: ${key}`).toEqual({
          key: next,
          label: node.label[language],
          isGroup: true,
        });
        expect(group?.label).not.toMatch(/More commands|更多命令|^Prefix /);
      }
    }
  });

  it('shows generated labels for custom mode-owned prefixes and leaves other modes intact', () => {
    const resolved = resolveBindings(
      JSON.stringify({ 'main-select:<Space>xy': 'mainSelectFinish' }),
    );
    expect(guideEntries(resolved, 'main-select', tokens('<Space>'), 'en')).toContainEqual({
      key: 'x',
      label: 'Prefix <Space>x',
      isGroup: true,
    });
    expect(guideEntries(resolved, 'main-select', tokens('<Space>x'), 'zh-CN')).toEqual([
      { key: 'y', label: ACTION_LABELS.mainSelectFinish['zh-CN'], isGroup: false },
    ]);
    expect(isGuidePrefix(resolved, 'reader-select', tokens('<Space>'))).toBe(false);
    expect(guideEntries(resolved, 'reader-select', tokens('<Space>'), 'en')).toEqual([]);
    expect(guideEntries(resolved, 'main-normal', tokens('<Space>'), 'en')).not.toContainEqual({
      key: 'x',
      label: 'Prefix <Space>x',
      isGroup: true,
    });
  });

  it('drops unbound mode-local namespaces without borrowing another mode', () => {
    const resolved = resolveBindings('{"main-select:gg":null}');
    expect(isGuidePrefix(resolved, 'main-select', tokens('g'))).toBe(false);
    expect(guideEntries(resolved, 'main-select', tokens('g'), 'en')).toEqual([]);
    expect(guideEntries(resolved, 'main-normal', tokens('g'), 'en')).toContainEqual({
      key: 'g',
      label: ACTION_LABELS.mainNavFirst.en,
      isGroup: false,
    });
  });

  it('keeps ambiguous override timeout while presenting a namespace and its child actions', () => {
    const resolved = resolveBindings(JSON.stringify({ 'main-normal:<Space>f': 'switchTab' }));
    expect(guideEntries(resolved, 'main-normal', tokens('<Space>'), 'en')).toContainEqual({
      key: 'f',
      label: DEFAULT_PREFIX_BINDINGS['main-normal:<Space>f'].label.en,
      isGroup: true,
    });
    expect(guideEntries(resolved, 'main-normal', tokens('<Space>f'), 'en')).toContainEqual({
      key: 'f',
      label: ACTION_LABELS.findAllItems.en,
      isGroup: false,
    });

    const start = advanceInput(
      {
        mode: 'main-normal',
        keyBuffer: [],
        countBuffer: '',
        bindings: resolved,
        allowCountPrefix: true,
      },
      key('<Space>'),
    );
    const pending = advanceInput(
      { ...start.state, bindings: resolved, allowCountPrefix: true },
      key('f'),
    );
    expect(pending).toMatchObject({ kind: 'pending', timeoutMs: 800, timeoutAction: 'switchTab' });
    if (pending.kind !== 'pending') throw new Error('Expected ambiguous prefix');
    expect(resolveInputTimeout(pending)).toMatchObject({ kind: 'execute', action: 'switchTab' });
    expect(
      advanceInput({ ...pending.state, bindings: resolved, allowCountPrefix: true }, key('f')),
    ).toMatchObject({ kind: 'execute', action: 'findAllItems' });
  });

  it('updates the valid subtree for nested prefixes and resolves labels in Chinese', () => {
    expect(guideEntries(bindings, 'reader-normal', tokens('<Space>f'), 'zh-CN')).toEqual([
      {
        key: 'c',
        label: ACTION_LABELS.findCollectionItems['zh-CN'],
        isGroup: false,
      },
      {
        key: 'f',
        label: ACTION_LABELS.findAllItems['zh-CN'],
        isGroup: false,
      },
    ]);
  });

  it('uses resolved bindings as its only source for ordinary pending prefixes', () => {
    const custom = compileBindings({
      'main-normal:xx': 'switchTab',
      'main-normal:xy': 'findAllItems',
    });

    expect(isGuidePrefix(custom, 'main-normal', tokens('x'))).toBe(true);
    expect(guideEntries(custom, 'main-normal', tokens('x'), 'en')).toEqual([
      { key: 'x', label: ACTION_LABELS.switchTab.en, isGroup: false },
      { key: 'y', label: ACTION_LABELS.findAllItems.en, isGroup: false },
    ]);
    expect(guideEntries(custom, 'main-normal', tokens('g'), 'en')).toEqual([]);
  });

  it('treats exact named keys as distinct from printable prefixes', () => {
    const named = compileBindings({
      'main-normal:e': 'mainFocusTree',
      'main-normal:<Enter>': 'mainActivate',
      'main-normal:yy': 'mainYankCitekey',
      'main-normal:y': 'switchTab',
    });

    expect(isGuidePrefix(named, 'main-normal', tokens('e'))).toBe(false);
    expect(guideEntries(named, 'main-normal', tokens('e'), 'en')).toEqual([]);

    expect(isGuidePrefix(named, 'main-normal', tokens('y'))).toBe(true);
    expect(guideEntries(named, 'main-normal', tokens('y'), 'en')).toEqual([
      {
        key: 'y',
        label: ACTION_LABELS.mainYankCitekey.en,
        isGroup: false,
      },
    ]);
  });

  it('projects the explicit Tag action defaults without reviving retired picker aliases', () => {
    expect(DEFAULT_BINDINGS['reader-normal:<Space>ta']).toBe('addTag');
    expect(DEFAULT_BINDINGS['reader-normal:<Space>tr']).toBe('removeTag');
    expect(DEFAULT_BINDINGS['main-normal:<Space>ta']).toBe('addTag');
    expect(DEFAULT_BINDINGS['main-normal:<Space>tr']).toBe('removeTag');
    expect(DEFAULT_BINDINGS['main-normal:<Space>tf']).toBe('toggleTagFilter');
    expect(DEFAULT_BINDINGS['main-normal:<Space>tc']).toBe('clearTagFilters');
    expect('main-normal: fT' in DEFAULT_BINDINGS).toBe(false);
    expect(DEFAULT_PREFIX_BINDINGS['main-normal:<Space>t'].label.en).toBe('Tags');
    expect(DEFAULT_PREFIX_BINDINGS['main-normal:<Space>p'].label.en).toBe('Neo');
  });

  it('uses an explicit language first and otherwise follows the host locale', () => {
    expect(keyGuideLanguage('', 'zh-TW')).toBe('zh-CN');
    expect(keyGuideLanguage('en', 'zh-CN')).toBe('en');
    expect(keyGuideLanguage('en', 'en-US')).toBe('en');
  });

  it('formats both leader and direct-prefix breadcrumbs without changing persisted syntax', () => {
    expect(formatGuideKey(key('<Space>'))).toBe('SPC');
    expect(formatGuideKey(key('b'))).toBe('b');
    expect(formatGuideKey(key('B'))).toBe('B');
    expect(formatGuideKey(key('<C-d>'))).toBe('<C-d>');
    expect(formatGuideKey(key('<Enter>'))).toBe('<Enter>');
    expect(formatGuidePrefix(tokens('<Space>f'))).toBe('SPC › f');
    expect(formatGuidePrefix(tokens('tf'))).toBe('t › f');
  });
});
