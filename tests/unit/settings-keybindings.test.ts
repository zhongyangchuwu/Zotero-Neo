import { describe, expect, it } from 'vitest';
import type { PreferenceStore } from '../../src/core/preference-store';
import {
  BINDINGS_PREFERENCE_KEY,
  BINDING_SCHEMA_VERSION,
  KEY_GUIDE_DELAY_PREFERENCE_KEY,
  LANGUAGE_PREFERENCE_KEY,
} from '../../src/core/preferences';
import {
  bindingsFromPreferences,
  migrateBindingPreferences,
} from '../../src/input/binding-preferences';
import {
  DEFAULT_BINDINGS,
  compileBindings,
  encodeBindingOverrides,
} from '../../src/input/bindings';
import type { BindingMap } from '../../src/core/binding-types';
import { recordableKey, type KeyEventLike } from '../../src/input/keys';
import { shortcutsForAction } from '../../src/input/shortcut-catalog';
import { SettingsKeybindings } from '../../src/main/settings-keybindings';

class MemoryPreferences implements PreferenceStore {
  readonly values = new Map<string, boolean | number | string>();
  readonly listeners = new Map<string, Set<() => void>>();
  fail = false;
  get(key: string, fallback: boolean): boolean;
  get(key: string, fallback: number): number;
  get(key: string, fallback: string): string;
  get(key: string, fallback: boolean | number | string): boolean | number | string {
    return this.values.get(key) ?? fallback;
  }
  has(key: string): boolean {
    return this.values.has(key);
  }
  set(key: string, value: boolean | number | string): void {
    if (this.fail) throw new Error('preference write failed');
    this.values.set(key, value);
    for (const listener of this.listeners.get(key) ?? []) listener();
  }
  clear(key: string): void {
    this.values.delete(key);
    for (const listener of this.listeners.get(key) ?? []) listener();
  }
  observe(key: string, listener: () => void): () => void {
    const listeners = this.listeners.get(key) ?? new Set<() => void>();
    listeners.add(listener);
    this.listeners.set(key, listeners);
    return () => {
      listeners.delete(listener);
    };
  }
}

function setup(bindings: BindingMap = DEFAULT_BINDINGS) {
  const preferences = new MemoryPreferences();
  preferences.set(LANGUAGE_PREFERENCE_KEY, 'en');
  preferences.set(BINDINGS_PREFERENCE_KEY, encodeBindingOverrides(compileBindings(bindings)));
  const page = new SettingsKeybindings(preferences, 'en', () => {});
  return { page, preferences };
}

const SCROLL = { context: 'reader-normal', action: 'scrollDown' } as const;

function keyEvent(key: string, modifiers?: Partial<Omit<KeyEventLike, 'key'>>): KeyEventLike {
  return { key, ctrlKey: false, metaKey: false, altKey: false, shiftKey: false, ...modifiers };
}

function recordKey(
  page: SettingsKeybindings,
  key: string,
  modifiers?: Partial<Omit<KeyEventLike, 'key'>>,
) {
  const token = recordableKey(keyEvent(key, modifiers));
  if (!token) throw new Error(`Test key cannot be recorded: ${key}`);
  page.dispatch({ type: 'record-key', token });
}

describe('recording key admission', () => {
  it.each([
    '',
    'Control',
    'Shift',
    'Alt',
    'Meta',
    'CapsLock',
    'AltGraph',
    'Dead',
    'Unidentified',
    'Process',
    'AudioVolumeUp',
    'F25',
    '\u001f',
    'shift+a',
  ])('ignores %j instead of adding it to a draft', (key) => {
    expect(recordableKey(keyEvent(key))).toBe('');
  });

  it.each([
    ['Enter', 'enter'],
    ['Return', 'return'],
    ['Escape', 'escape'],
    ['Backspace', 'backspace'],
    ['Tab', 'tab'],
    ['ArrowDown', 'arrowdown'],
    ['F8', 'f8'],
    ['<', '<'],
  ])('admits %s as one matching runtime token', (key, token) => {
    expect(recordableKey(keyEvent(key))).toBe(token);
  });
});

describe('Settings keybindings controller', () => {
  it('can inspect and remove an explicit Visual Trash key without inheriting or unbinding Normal Trash', () => {
    const target = { context: 'main-select', action: 'mainTrashItems' } as const;
    const { page, preferences } = setup({ ...DEFAULT_BINDINGS, 'main-select:x': target.action });
    expect(page.model().unavailable).toEqual([]);
    expect(page.model().catalog).toContainEqual(
      expect.objectContaining({ ...target, keys: ['x'], defaultKeys: [] }),
    );
    page.dispatch({ type: 'unbind', ...target });
    const after = bindingsFromPreferences(preferences).bindings;
    expect(after['main-select:x']).toBeUndefined();
    expect(after['main-normal:x']).toBe(target.action);
    page.dispose();
  });

  it.each(['record', 'unbind'])(
    'preserves a new %s after resetting both preferences and restarting',
    (action) => {
      const { page, preferences } = setup();
      preferences.clear('bindings');
      preferences.clear('bindings.schemaVersion');
      if (action === 'record') {
        page.dispatch({ type: 'record', ...SCROLL, previous: 'j' });
        recordKey(page, 'F10', { ctrlKey: true });
        page.dispatch({ type: 'save-edit' });
      } else page.dispatch({ type: 'unbind', ...SCROLL });
      page.dispose();
      migrateBindingPreferences(preferences);
      const bindings = bindingsFromPreferences(preferences).bindings;
      expect(bindings['reader-normal:j']).toBeUndefined();
      if (action === 'record') expect(bindings['reader-normal:<C-F10>']).toBe('scrollDown');
    },
  );

  it('refuses to reinterpret a newer profile in the current shortcut editor', () => {
    const { page, preferences } = setup();
    preferences.set('bindings.schemaVersion', BINDING_SCHEMA_VERSION + 1);
    const original = new Map(preferences.values);
    page.dispatch({ type: 'unbind', ...SCROLL });
    expect(page.model().notice?.text).toBe('Could not save bindings.');
    expect(preferences.values).toEqual(original);
    page.dispose();
  });

  it('replaces one shortcut on confirmation without touching the same key in another context', () => {
    const { page, preferences } = setup({
      ...DEFAULT_BINDINGS,
      'main-normal:<S-Space>ff': 'mainNavDown',
    });
    page.dispatch({ type: 'record', ...SCROLL, previous: 'j' });
    recordKey(page, ' ', { shiftKey: true });
    recordKey(page, 'F8', { ctrlKey: true });
    page.dispatch({ type: 'pop-key' });
    recordKey(page, 'f');
    recordKey(page, 'f');
    expect(page.model().edit?.tokens).toEqual(['shift+ ', 'f', 'f']);
    expect(bindingsFromPreferences(preferences).bindings['reader-normal:j']).toBe('scrollDown');
    page.dispatch({ type: 'save-edit' });
    expect(bindingsFromPreferences(preferences).bindings).toMatchObject({
      'reader-normal:<S-Space>ff': 'scrollDown',
      'main-normal:<S-Space>ff': 'mainNavDown',
    });
    expect(bindingsFromPreferences(preferences).bindings['reader-normal:j']).toBeUndefined();
    expect(page.model().edit).toBeNull();
    page.dispose();
  });

  it('names an exact conflict immediately and does not block unrelated changes', () => {
    const { page, preferences } = setup();
    page.dispatch({ type: 'record', ...SCROLL, previous: 'j' });
    recordKey(page, 'k');
    expect(page.model().edit?.error).toContain('Scroll up');
    page.dispatch({ type: 'save-edit' });
    expect(bindingsFromPreferences(preferences).bindings).toMatchObject({
      'reader-normal:j': 'scrollDown',
      'reader-normal:k': 'scrollUp',
    });
    page.dispatch({
      type: 'delete-row',
      context: 'reader-normal',
      action: 'lastPage',
      previous: 'G',
    });
    expect(bindingsFromPreferences(preferences).bindings['reader-normal:G']).toBeUndefined();
    page.dispatch({ type: 'save-edit', overwrite: 'scrollUp' });
    const { bindings: saved } = bindingsFromPreferences(preferences);
    expect(saved['reader-normal:k']).toBe('scrollDown');
    expect(saved['reader-normal:j']).toBeUndefined();
    expect(saved['reader-normal:G']).toBeUndefined();
    page.dispose();
  });

  it('rechecks current conflict ownership before allowing overwrite', () => {
    const { page, preferences } = setup();
    page.dispatch({ type: 'record', ...SCROLL, previous: 'j' });
    recordKey(page, 'k');
    preferences.set(
      BINDINGS_PREFERENCE_KEY,
      encodeBindingOverrides(
        compileBindings({ ...DEFAULT_BINDINGS, 'reader-normal:k': 'firstPage' }),
      ),
    );
    page.dispatch({ type: 'save-edit', overwrite: 'scrollUp' });
    expect(bindingsFromPreferences(preferences).bindings['reader-normal:k']).toBe('firstPage');
    expect(page.model().edit?.exact).toBe('firstPage');
    page.dispose();
  });

  it('saves literal control keys and rejects a native continuation', () => {
    const { page, preferences } = setup();
    page.dispatch({ type: 'record', ...SCROLL, previous: 'j' });
    for (const key of ['F8', 'Enter', 'Escape', 'Backspace']) recordKey(page, key);
    page.dispatch({ type: 'save-edit' });
    expect(
      bindingsFromPreferences(preferences).bindings['reader-normal:<F8><Enter><Esc><BS>'],
    ).toBe('scrollDown');
    page.dispatch({
      type: 'record',
      context: 'reader-outline',
      action: 'uiConfirm',
      previous: null,
    });
    recordKey(page, 'F8');
    recordKey(page, 'Enter');
    expect(page.model().edit?.error).toContain('reserved');
    page.dispatch({ type: 'save-edit' });
    expect(
      bindingsFromPreferences(preferences).bindings['reader-outline:<F8><Enter>'],
    ).toBeUndefined();
    page.dispose();
  });

  it('clears only the draft and refuses to save it until a new key is recorded', () => {
    const { page, preferences } = setup();
    page.dispatch({ type: 'record', ...SCROLL, previous: 'j' });
    recordKey(page, 'F8');
    page.dispatch({ type: 'clear-keys' });
    expect(page.model().edit).toMatchObject({ previous: 'j', tokens: [], canSave: false });
    page.dispatch({ type: 'save-edit' });
    expect(page.model().edit?.error).toBe('Enter a key sequence.');
    expect(bindingsFromPreferences(preferences).bindings).toEqual(DEFAULT_BINDINGS);
    recordKey(page, 'F9');
    expect(page.model().edit).toMatchObject({ error: '', canSave: true });
    page.dispatch({ type: 'save-edit' });
    expect(bindingsFromPreferences(preferences).bindings['reader-normal:<F9>']).toBe('scrollDown');
    expect(bindingsFromPreferences(preferences).bindings['reader-normal:<F8>']).toBeUndefined();
    page.dispose();
  });

  it('leaves the old binding on cancel and reports write failures in the editing row', () => {
    const { page, preferences } = setup();
    page.dispatch({ type: 'record', ...SCROLL, previous: 'j' });
    recordKey(page, 'F8', { altKey: true });
    preferences.fail = true;
    page.dispatch({ type: 'save-edit' });
    expect(page.model().edit).toMatchObject({
      tokens: ['alt+f8'],
      error: 'Could not save bindings.',
    });
    page.dispatch({ type: 'cancel-edit' });
    expect(bindingsFromPreferences(preferences).bindings).toEqual(DEFAULT_BINDINGS);
    page.dispose();
  });

  it('retires the edited row when a preference observer replaces it during save', () => {
    const { page, preferences } = setup();
    preferences.set('bindings.schemaVersion', BINDING_SCHEMA_VERSION);
    page.dispatch({ type: 'record', ...SCROLL, previous: 'j' });
    recordKey(page, 'F8');
    const replacement = encodeBindingOverrides(
      compileBindings({ ...DEFAULT_BINDINGS, 'reader-normal:j': 'firstPage' }),
    );
    const stop = preferences.observe(BINDINGS_PREFERENCE_KEY, () => {
      stop();
      preferences.set(BINDINGS_PREFERENCE_KEY, replacement);
    });

    page.dispatch({ type: 'save-edit' });
    expect(page.model().edit).toBeNull();
    expect(preferences.get(BINDINGS_PREFERENCE_KEY, '')).toBe(replacement);

    preferences.clear(BINDINGS_PREFERENCE_KEY);
    page.dispatch({ type: 'save-edit' });
    expect(bindingsFromPreferences(preferences).bindings).toEqual(DEFAULT_BINDINGS);
    page.dispose();
  });

  it('resets and unbinds immediately without taking defaults owned by another action', () => {
    const { page, preferences } = setup({ ...DEFAULT_BINDINGS, 'reader-normal:j': 'scrollUp' });
    page.dispatch({ type: 'reset-action', ...SCROLL });
    expect(page.model().notice?.text).toContain('Scroll up');
    expect(bindingsFromPreferences(preferences).bindings['reader-normal:j']).toBe('scrollUp');
    page.dispatch({ type: 'unbind', context: 'reader-normal', action: 'scrollUp' });
    expect(
      shortcutsForAction(bindingsFromPreferences(preferences), 'reader-normal', 'scrollUp'),
    ).toEqual([]);
    page.dispatch({ type: 'reset-action', ...SCROLL });
    expect(bindingsFromPreferences(preferences).bindings['reader-normal:j']).toBe('scrollDown');
    page.dispose();
  });

  it.each(['main-normal', 'reader-normal'] as const)(
    'rebinds and unbinds the Bases launcher in %s through Settings',
    (context) => {
      const { page, preferences } = setup();
      const launch = { context, action: 'openZoteroBases' } as const;
      page.dispatch({ type: 'record', ...launch, previous: '<Space>ob' });
      recordKey(page, 'F8');
      page.dispatch({ type: 'save-edit' });
      expect(
        shortcutsForAction(bindingsFromPreferences(preferences), context, launch.action),
      ).toEqual(['<F8>']);
      page.dispatch({ type: 'unbind', ...launch });
      expect(
        shortcutsForAction(bindingsFromPreferences(preferences), context, launch.action),
      ).toEqual([]);
      const other = context === 'main-normal' ? 'reader-normal' : 'main-normal';
      expect(bindingsFromPreferences(preferences).bindings[`${other}:<Space>ob`]).toBe(
        'openZoteroBases',
      );
      page.dispose();
    },
  );

  it('reports failed Prefix Guide writes and clamps numeric values', () => {
    const { page, preferences } = setup();
    page.dispatch({ type: 'guide-number', setting: 'delayMs', value: -50 });
    expect(preferences.get(KEY_GUIDE_DELAY_PREFERENCE_KEY, 1)).toBe(0);
    preferences.fail = true;
    page.dispatch({ type: 'guide-enabled', value: false });
    expect(page.model().guide.error).not.toBe('');
    page.dispose();
  });
});
