import { describe, expect, it, vi } from 'vitest';
import {
  appearanceCustomCss,
  appearancePreset,
  migrateAppearancePreferences,
} from '../../src/core/appearance-preferences';
import type { PreferenceStore } from '../../src/core/preference-store';
import {
  INTERACTION_COLOR_PRESET_PREFERENCE_KEY as PRESET,
  INTERACTION_CUSTOM_THEMES_PREFERENCE_KEY as CUSTOM,
  INTERACTION_THEME_CATALOG,
  InteractionAppearanceManager,
  interactionStatusColors,
  parseCustomInteractionThemes,
  resolveInteractionAppearance,
  resolveInteractionTheme,
  seedCustomInteractionTheme,
  serializeCustomInteractionThemes,
  type CustomInteractionTheme,
} from '../../src/main/interaction-appearance';
import {
  SettingsAppearance,
  type SettingsAppearanceState,
} from '../../src/main/settings-appearance';

class Preferences implements PreferenceStore {
  readonly data = new Map<string, boolean | number | string>();
  readonly observers = new Map<string, Set<() => void>>();
  readonly writes: Array<[string, boolean | number | string]> = [];
  failPreset = false;
  failCustom = false;
  constructor(initial: Record<string, boolean | number | string> = {}) {
    for (const [key, value] of Object.entries(initial)) this.data.set(key, value);
  }
  has(key: string): boolean {
    return this.data.has(key);
  }
  get(key: string, fallback: boolean): boolean;
  get(key: string, fallback: number): number;
  get(key: string, fallback: string): string;
  get(key: string, fallback: boolean | number | string): boolean | number | string {
    const value = this.data.get(key);
    return value !== undefined && typeof value === typeof fallback ? value : fallback;
  }
  getString(key: string): string | undefined {
    const value = this.data.get(key);
    return typeof value === 'string' ? value : undefined;
  }
  set(key: string, value: boolean | number | string): void {
    if (key === PRESET && this.failPreset) throw new Error('write failure');
    if (key === CUSTOM && this.failCustom) throw new Error('store write failure');
    this.writes.push([key, value]);
    this.data.set(key, value);
    for (const observer of this.observers.get(key) ?? []) observer();
  }
  clear(key: string): void {
    this.data.delete(key);
    for (const observer of this.observers.get(key) ?? []) observer();
  }
  observe(key: string, listener: () => void): () => void {
    const listeners = this.observers.get(key) ?? new Set();
    listeners.add(listener);
    this.observers.set(key, listeners);
    return () => {
      listeners.delete(listener);
    };
  }
  listenerCount(): number {
    return [...this.observers.values()].reduce((count, group) => count + group.size, 0);
  }
}

const custom: CustomInteractionTheme = {
  id: 'custom:study',
  name: 'Study',
  version: 2,
  light: {
    black: '#202020',
    red: '#AA0000',
    green: '#00FF00',
    yellow: '#FF0000',
    blue: '#0000AA',
    magenta: '#AA00AA',
    cyan: '#00AAAA',
    white: '#FAFAFA',
  },
  dark: {
    black: '#161616',
    red: '#FF2222',
    green: '#00FFFF',
    yellow: '#FF00FF',
    blue: '#2222FF',
    magenta: '#AA00AA',
    cyan: '#00AAAA',
    white: '#F0F0F0',
  },
};
const stored = serializeCustomInteractionThemes({ version: 2, themes: [custom] });
const WIDTH = 'appearance.interaction.markerWidth';
const STYLE = 'appearance.interaction.statusStyle';

function mount(
  initial: Record<string, boolean | number | string> = {},
  state: SettingsAppearanceState = { view: 'library', editingThemeId: null, paletteMode: 'light' },
  mode: 'light' | 'dark' = 'light',
  randomUUID: () => unknown = () => 'opaque-123',
) {
  const preferences = new Preferences(initial);
  const source = { theme: mode, observe: () => () => {} };
  const manager = new InteractionAppearanceManager(preferences, source);
  const window = {
    document: { defaultView: { crypto: { randomUUID } } },
  } as never;
  const changed = vi.fn();
  const open = () => new SettingsAppearance(window, preferences, manager, state, 'en', changed);
  const appearance = open();
  return { preferences, manager, appearance, state, changed, open };
}

function themes(preferences: Preferences): readonly CustomInteractionTheme[] {
  return parseCustomInteractionThemes(preferences.get(CUSTOM, '')).themes;
}

describe('Picker appearance preference migration', () => {
  it('copies the legacy preset and CSS once, without changing the color mode', () => {
    const css = '.neo-picker { color: red; }\n.neo-settings { color: blue; }\n';
    const preferences = new Preferences({
      'appearance.theme': 'dark',
      'picker.theme': 'terminal',
      'picker.customCss': css,
    });
    migrateAppearancePreferences(preferences);
    migrateAppearancePreferences(preferences);
    expect(preferences.writes).toEqual([
      ['appearance.preset', 'terminal'],
      ['appearance.customCss', css],
    ]);
    expect(preferences.get('appearance.theme', '')).toBe('dark');
    expect(appearancePreset(preferences)).toBe('terminal');
    expect(appearanceCustomCss(preferences)).toBe(css);
    expect(preferences.has('picker.theme')).toBe(false);
    expect(preferences.has('picker.customCss')).toBe(false);

    preferences.clear('appearance.preset');
    preferences.clear('appearance.customCss');
    migrateAppearancePreferences(preferences);
    expect(appearancePreset(preferences)).toBe('classic');
    expect(appearanceCustomCss(preferences)).toBe('');
    expect(preferences.writes).toHaveLength(2);
  });

  it('keeps an explicit global preset and even explicitly empty CSS', () => {
    const preferences = new Preferences({
      'appearance.preset': 'classic',
      'appearance.customCss': '',
      'picker.theme': 'modern',
      'picker.customCss': '.neo-picker { color: red; }',
    });
    migrateAppearancePreferences(preferences);
    expect(preferences.writes).toEqual([]);
    expect([...preferences.data]).toEqual([
      ['appearance.preset', 'classic'],
      ['appearance.customCss', ''],
    ]);
  });

  it('retires malformed legacy values without persisting them', () => {
    const preferences = new Preferences({ 'picker.theme': 'light', 'picker.customCss': true });
    migrateAppearancePreferences(preferences);
    expect(preferences.data.size).toBe(0);
    expect(appearancePreset(preferences)).toBe('classic');
    expect(appearanceCustomCss(preferences)).toBe('');
  });

  it('keeps the source value if its replacement could not be written', () => {
    const preferences = new Preferences({ 'picker.theme': 'modern' });
    vi.spyOn(preferences, 'set').mockImplementationOnce(() => {
      throw new Error('write failure');
    });
    expect(() => migrateAppearancePreferences(preferences)).toThrow('write failure');
    expect(preferences.get('picker.theme', '')).toBe('modern');
    migrateAppearancePreferences(preferences);
    expect(preferences.has('picker.theme')).toBe(false);
    expect(appearancePreset(preferences)).toBe('modern');
  });
});

describe('Settings Appearance consumer contracts', () => {
  it('autosaves global appearance and reflects external changes in the open settings model', () => {
    const test = mount({ 'appearance.theme': 'dark' });
    const css = '.neo-settings { --neo-radius: 1px; }\n.neo-picker { --neo-accent: blue; }\n';
    test.appearance.dispatch({ type: 'appearance-preset', value: 'light' });
    test.appearance.dispatch({ type: 'appearance-preset', value: 'terminal' });
    test.appearance.dispatch({ type: 'appearance-custom-css', value: css });
    expect(test.preferences.writes).toEqual([
      ['appearance.preset', 'terminal'],
      ['appearance.customCss', css],
    ]);
    expect(test.preferences.get('appearance.theme', '')).toBe('dark');
    expect(test.appearance.model()).toMatchObject({
      appearancePreset: 'terminal',
      appearanceCustomCss: css,
    });
    test.appearance.dispatch({ type: 'appearance-custom-css', value: '' });
    expect(test.preferences.writes.at(-1)).toEqual(['appearance.customCss', '']);
    test.changed.mockClear();
    test.preferences.set('appearance.preset', 'modern');
    test.preferences.set('appearance.customCss', css);
    expect(test.changed).toHaveBeenCalled();
    expect(test.appearance.model()).toMatchObject({
      appearancePreset: 'modern',
      appearanceCustomCss: css,
    });
    test.appearance.dispose();
    test.manager.dispose();
  });

  it('exposes built-in and custom themes with the active theme and current-mode palette', () => {
    const test = mount({ [CUSTOM]: stored, [PRESET]: custom.id }, undefined, 'dark');
    const model = test.appearance.model();
    expect(model.themes.map((theme) => theme.id)).toEqual(
      expect.arrayContaining(['zotero', 'catppuccin', 'tokyo-night', 'gruvbox', custom.id]),
    );
    expect(model.themes.filter((theme) => theme.selected).map((theme) => theme.id)).toEqual([
      custom.id,
    ]);
    expect(model.themes.find((theme) => theme.id === custom.id)).toMatchObject({
      custom: true,
      palette: custom.dark,
    });
    const prototypeId = { ...custom, id: 'toString' };
    test.preferences.set(
      CUSTOM,
      serializeCustomInteractionThemes({ version: 2, themes: [prototypeId] }),
    );
    test.appearance.dispatch({ type: 'select', id: prototypeId.id });
    expect(test.appearance.model().themes.find(({ id }) => id === prototypeId.id)).toMatchObject({
      flavor: 'Custom',
      selected: true,
    });
    test.appearance.dispose();
    test.manager.dispose();
  });

  it('persists selection, marker width and status style independently', () => {
    const test = mount({ [CUSTOM]: stored, [PRESET]: custom.id, [WIDTH]: 1, [STYLE]: 'tinted' });
    test.appearance.dispatch({ type: 'select', id: 'gruvbox' });
    expect(test.preferences.writes).toEqual([[PRESET, 'gruvbox']]);
    expect(test.manager.appearance).toMatchObject({
      colorPreset: 'gruvbox',
      marker: { width: 1 },
      statusStyle: 'tinted',
    });
    test.appearance.dispatch({ type: 'marker-width', value: 4 });
    test.appearance.dispatch({ type: 'status-style', value: 'neutral' });
    test.appearance.dispatch({ type: 'select', id: 'catppuccin' });
    expect(test.appearance.model()).toMatchObject({ markerWidth: 4, statusStyle: 'neutral' });
    expect(test.manager.appearance).toMatchObject({
      colorPreset: 'catppuccin',
      marker: { width: 4 },
      statusStyle: 'neutral',
    });
    expect(test.preferences.get(WIDTH, 0)).toBe(4);
    expect(test.preferences.get(STYLE, '')).toBe('neutral');
    test.appearance.dispose();
    test.manager.dispose();
  });

  it('previews a local draft without changing active appearance and discards it on Back', () => {
    const test = mount({ [PRESET]: 'catppuccin', [WIDTH]: 1, [STYLE]: 'tinted' });
    const initialAppearance = test.manager.appearance;
    test.appearance.dispatch({ type: 'create' });
    expect(test.state).toMatchObject({ view: 'editor', editingThemeId: null });
    test.appearance.dispatch({ type: 'hex', key: 'yellow', value: '#112233' });
    const seeded = seedCustomInteractionTheme(
      resolveInteractionTheme('catppuccin', () => []),
      'custom:preview',
      'New theme',
    );
    const expected = resolveInteractionAppearance(test.preferences, 'light', {
      ...seeded,
      light: { ...seeded.light, yellow: '#112233' },
    });
    expect(test.appearance.model().editor).toMatchObject({
      isNew: true,
      colors: { yellow: '#112233' },
      preview: {
        markerWidth: 1,
        selection: interactionStatusColors(expected, 'selection'),
        visual: interactionStatusColors(expected, 'visual'),
      },
    });
    expect(test.manager.appearance).toEqual(initialAppearance);
    expect(test.preferences.writes).toEqual([]);
    test.appearance.dispatch({ type: 'back' });
    expect(test.appearance.model()).toMatchObject({ view: 'library', editor: null });
    expect(test.preferences.get(CUSTOM, '')).toBe('');
    test.appearance.dispose();
    test.manager.dispose();
  });

  it('validates both palettes and name before adding a v2 theme and activating it', () => {
    const test = mount({ [PRESET]: 'catppuccin' });
    test.appearance.dispatch({ type: 'create' });
    const original = test.appearance.model().editor!.colors.yellow;
    test.appearance.dispatch({ type: 'hex', key: 'yellow', value: '#123' });
    expect(test.appearance.model().editor).toMatchObject({
      canAdd: false,
      colors: { yellow: original },
      hex: { light: { yellow: '#123' } },
    });
    test.appearance.dispatch({ type: 'name', value: '   ' });
    test.appearance.dispatch({ type: 'hex', key: 'yellow', value: '#123456' });
    expect(test.appearance.model().editor).toMatchObject({ nameValid: false, canAdd: false });
    test.appearance.dispatch({ type: 'name', value: '  Personal  ' });
    test.appearance.dispatch({ type: 'picker', key: 'blue', value: '#456789' });
    test.appearance.dispatch({ type: 'mode', value: 'dark' });
    test.appearance.dispatch({ type: 'hex', key: 'green', value: 'bad' });
    expect(test.appearance.model().editor?.canAdd).toBe(false);
    test.appearance.dispatch({ type: 'hex', key: 'green', value: '#a6e3a1' });
    expect(test.appearance.model().editor?.canAdd).toBe(true);
    expect(test.preferences.writes).toEqual([]);
    test.appearance.dispatch({ type: 'add' });
    const id = test.preferences.get(PRESET, '');
    expect(themes(test.preferences)).toEqual([
      {
        id,
        name: 'Personal',
        version: 2,
        light: expect.objectContaining({ yellow: '#123456', blue: '#456789' }),
        dark: expect.objectContaining({ green: '#A6E3A1' }),
      },
    ]);
    expect(test.preferences.writes.map(([key]) => key)).toEqual([CUSTOM, PRESET]);
    expect(test.manager.appearance.colors.selectionMarker).toBe('#123456');
    expect(test.appearance.model().themes.find((theme) => theme.id === id)?.selected).toBe(true);
    test.appearance.dispose();
    test.manager.dispose();
  });

  it('seeds a new or copied theme from its source, including both palettes', () => {
    const test = mount({ [CUSTOM]: stored, [PRESET]: custom.id, [WIDTH]: 2, [STYLE]: 'tinted' });
    test.appearance.dispatch({ type: 'create' });
    expect(test.appearance.model().editor?.colors).toEqual(custom.light);
    test.appearance.dispatch({ type: 'name', value: 'Study' });
    test.appearance.dispatch({ type: 'add' });
    const copy = themes(test.preferences)[1]!;
    expect(copy).toMatchObject({ name: 'Study', light: custom.light, dark: custom.dark });
    expect(test.preferences.get(PRESET, '')).toBe(copy.id);
    expect(test.manager.appearance).toMatchObject({ marker: { width: 2 }, statusStyle: 'tinted' });
    test.appearance.dispatch({ type: 'copy', id: 'catppuccin' });
    const seeded = seedCustomInteractionTheme(
      resolveInteractionTheme('catppuccin', () => []),
      'custom:other',
      'New theme',
    );
    expect(test.appearance.model().editor?.colors).toEqual(seeded.light);
    test.appearance.dispatch({ type: 'back' });
    test.appearance.dispose();
    test.manager.dispose();
  });

  it('keeps invalid editor text without writes and autosaves valid edits to the active custom theme', () => {
    const test = mount({ [CUSTOM]: stored, [PRESET]: 'zotero' });
    test.appearance.dispatch({ type: 'edit', id: custom.id });
    expect(test.preferences.get(PRESET, '')).toBe(custom.id);
    test.appearance.dispatch({ type: 'hex', key: 'yellow', value: '#ff' });
    test.appearance.dispatch({ type: 'name', value: '   ' });
    expect(test.appearance.model().editor).toMatchObject({
      nameValid: false,
      hex: { light: { yellow: '#ff' } },
    });
    expect(test.preferences.writes).toEqual([[PRESET, custom.id]]);
    test.appearance.dispatch({ type: 'hex', key: 'yellow', value: '#abcdef' });
    expect(test.appearance.model().editor?.hex.light.yellow).toBe('#abcdef');
    expect(test.manager.appearance.colors.selectionMarker).toBe('#ABCDEF');
    test.appearance.dispatch({ type: 'name', value: '  Study 2  ' });
    expect(themes(test.preferences)[0]).toMatchObject({
      name: 'Study 2',
      light: { yellow: '#ABCDEF' },
    });
    expect(test.preferences.writes.map(([key]) => key)).toEqual([PRESET, CUSTOM, CUSTOM]);
    test.appearance.dispose();
    test.manager.dispose();
  });

  it('persists picker edits, restores editor state on reopen, and falls back if the theme is removed', () => {
    const test = mount({ [CUSTOM]: stored, [PRESET]: custom.id });
    test.appearance.dispatch({ type: 'edit', id: custom.id });
    test.appearance.dispatch({ type: 'mode', value: 'dark' });
    test.appearance.dispatch({ type: 'picker', key: 'green', value: '#123456' });
    expect(themes(test.preferences)[0]?.dark.green).toBe('#123456');
    expect(test.appearance.model().editor?.hex.dark.green).toBe('#123456');
    test.appearance.dispose();
    const reopened = test.open();
    expect(test.state).toMatchObject({
      view: 'editor',
      editingThemeId: custom.id,
      paletteMode: 'dark',
    });
    expect(reopened.model().editor).toMatchObject({ mode: 'dark', colors: { green: '#123456' } });
    reopened.dispose();
    test.preferences.set(CUSTOM, serializeCustomInteractionThemes({ version: 2, themes: [] }));
    const fallback = test.open();
    expect(fallback.model()).toMatchObject({ view: 'library', editor: null });
    fallback.dispose();
    test.manager.dispose();
    expect(test.preferences.listenerCount()).toBe(0);
  });

  it('requires confirmation to delete and falls back when deleting the active theme', () => {
    const test = mount({ [CUSTOM]: stored, [PRESET]: custom.id });
    test.appearance.dispatch({ type: 'delete', id: custom.id });
    expect(test.appearance.model().confirmedDelete).toBe(custom.id);
    expect(test.preferences.writes).toEqual([]);
    test.appearance.dispatch({ type: 'delete', id: custom.id });
    expect(themes(test.preferences)).toEqual([]);
    expect(test.preferences.get(PRESET, '')).toBe('zotero');
    expect(test.manager.appearance.colorPreset).toBe('zotero');
    test.appearance.dispose();
    test.manager.dispose();
  });

  it('rolls back deletion if switching away from the active theme fails', () => {
    const test = mount({ [CUSTOM]: stored, [PRESET]: custom.id });
    test.preferences.failPreset = true;
    test.appearance.dispatch({ type: 'delete', id: custom.id });
    test.appearance.dispatch({ type: 'delete', id: custom.id });
    expect(test.appearance.model().status).not.toBe('');
    expect(themes(test.preferences)).toEqual([custom]);
    expect(test.preferences.get(PRESET, '')).toBe(custom.id);
    expect(test.manager.appearance.colors.selectionMarker).toBe(custom.light.yellow);
    test.appearance.dispose();
    test.manager.dispose();
  });

  it('retains the draft and rolls back failed Add writes, then permits retry', () => {
    const test = mount({ [PRESET]: 'zotero' });
    test.appearance.dispatch({ type: 'create' });
    test.appearance.dispatch({ type: 'hex', key: 'yellow', value: '#123456' });
    test.preferences.failCustom = true;
    test.appearance.dispatch({ type: 'add' });
    expect(test.preferences.get(CUSTOM, '')).toBe('');
    expect(test.appearance.model().status).not.toBe('');
    test.preferences.failCustom = false;
    test.preferences.failPreset = true;
    test.appearance.dispatch({ type: 'add' });
    expect(test.preferences.get(CUSTOM, '')).toBe('');
    expect(test.preferences.get(PRESET, '')).toBe('zotero');
    expect(test.appearance.model()).toMatchObject({
      view: 'editor',
      editor: { hex: { light: { yellow: '#123456' } } },
    });
    expect(test.appearance.model().status).not.toBe('');
    test.preferences.failPreset = false;
    test.appearance.dispatch({ type: 'add' });
    expect(themes(test.preferences)[0]?.light.yellow).toBe('#123456');
    test.appearance.dispose();
    test.manager.dispose();
  });

  it('completes Add when the host writes without notifying and then throws', () => {
    const test = mount({ [PRESET]: 'zotero' });
    test.appearance.dispatch({ type: 'create' });
    test.appearance.dispatch({ type: 'hex', key: 'yellow', value: '#123456' });
    vi.spyOn(test.preferences, 'set').mockImplementation((key, value) => {
      test.preferences.data.set(key, value);
      throw new Error('Post-write notification failed');
    });
    test.appearance.dispatch({ type: 'add' });
    const [added] = themes(test.preferences);
    expect(added?.light.yellow).toBe('#123456');
    expect(test.preferences.get(PRESET, '')).toBe(added?.id);
    expect(test.manager.appearance.colors.selectionMarker).toBe('#123456');
    expect(test.appearance.model()).toMatchObject({ view: 'library', editor: null, status: '' });
    test.appearance.dispose();
    test.manager.dispose();
  });

  it('keeps the draft and restores an absent catalog if the selection write silently fails', () => {
    const test = mount({ [PRESET]: 'zotero' });
    test.appearance.dispatch({ type: 'create' });
    test.appearance.dispatch({ type: 'name', value: 'My draft' });
    const write = test.preferences.set.bind(test.preferences);
    vi.spyOn(test.preferences, 'set').mockImplementation((key, value) => {
      if (key !== PRESET) write(key, value);
    });
    test.appearance.dispatch({ type: 'add' });
    expect(test.preferences.has(CUSTOM)).toBe(false);
    expect(test.manager.appearance.colorPreset).toBe('zotero');
    expect(test.appearance.model()).toMatchObject({
      view: 'editor',
      editor: { name: 'My draft', canAdd: true },
      status: 'Could not add theme. Your edits are still here.',
    });
    test.appearance.dispose();
    test.manager.dispose();
  });

  it('does not replace a competing preset selected during the catalog write', () => {
    const test = mount({ [CUSTOM]: stored, [PRESET]: custom.id });
    test.appearance.dispatch({ type: 'create' });
    test.appearance.dispatch({ type: 'name', value: 'Draft' });
    const stop = test.preferences.observe(CUSTOM, () => {
      stop();
      test.preferences.set(PRESET, 'gruvbox');
    });
    test.appearance.dispatch({ type: 'add' });
    expect(test.preferences.get(PRESET, '')).toBe('gruvbox');
    expect(test.preferences.get(CUSTOM, '')).toBe(stored);
    expect(test.manager.appearance.colorPreset).toBe('gruvbox');
    expect(test.appearance.model().editor).toMatchObject({ name: 'Draft', canAdd: true });
    test.appearance.dispose();
    test.manager.dispose();
  });

  it('does not enter an editor if a reentrant selection supersedes its activation', () => {
    const test = mount({ [CUSTOM]: stored, [PRESET]: 'zotero' });
    const stop = test.preferences.observe(PRESET, () => {
      if (test.preferences.get(PRESET, '') === custom.id) test.preferences.set(PRESET, 'gruvbox');
    });
    test.appearance.dispatch({ type: 'edit', id: custom.id });
    expect(test.manager.appearance.colorPreset).toBe('gruvbox');
    expect(test.appearance.model()).toMatchObject({
      view: 'library',
      editor: null,
      status: 'Could not activate theme for editing.',
    });
    stop();
    test.appearance.dispose();
    test.manager.dispose();
  });

  it('does not leave a half-mounted appearance page subscribed after registration fails', () => {
    const test = mount();
    test.appearance.dispose();
    const previousListeners = test.preferences.listenerCount();
    const observe = test.preferences.observe.bind(test.preferences);
    vi.spyOn(test.preferences, 'observe').mockImplementation((key, listener) => {
      if (key === PRESET) throw new Error('Preference observer unavailable');
      return observe(key, listener);
    });
    expect(test.open).toThrow('Preference observer unavailable');
    expect(test.preferences.listenerCount()).toBe(previousListeners);
    test.preferences.set(PRESET, 'gruvbox');
    expect(test.manager.appearance.colorPreset).toBe('gruvbox');
    expect(test.changed).not.toHaveBeenCalled();
    test.manager.dispose();
  });

  it('keeps persisted appearance authoritative when autosave fails', () => {
    const test = mount({ [CUSTOM]: stored, [PRESET]: custom.id });
    test.appearance.dispatch({ type: 'edit', id: custom.id });
    test.preferences.failCustom = true;
    test.appearance.dispatch({ type: 'hex', key: 'yellow', value: '#123456' });
    expect(test.appearance.model().editor?.hex.light.yellow).toBe('#123456');
    expect(test.appearance.model().status).not.toBe('');
    expect(test.manager.appearance.colors.selectionMarker).toBe(custom.light.yellow);
    expect(themes(test.preferences)).toEqual([custom]);
    test.appearance.dispose();
    test.manager.dispose();
  });

  it('reflects external selection and custom-theme updates while preserving later edits', () => {
    const test = mount({ [CUSTOM]: stored, [PRESET]: 'zotero' });
    test.preferences.set(PRESET, custom.id);
    expect(test.appearance.model().themes.find((theme) => theme.id === custom.id)?.selected).toBe(
      true,
    );
    test.appearance.dispatch({ type: 'edit', id: custom.id });
    test.appearance.dispatch({ type: 'hex', key: 'red', value: '#A' });
    test.appearance.dispatch({ type: 'hex', key: 'yellow', value: '#E' });
    test.appearance.dispatch({ type: 'name', value: '' });
    const updated = { ...custom, name: 'External', light: { ...custom.light, yellow: '#123456' } };
    test.preferences.set(
      CUSTOM,
      serializeCustomInteractionThemes({ version: 2, themes: [updated] }),
    );
    expect(test.appearance.model().editor).toMatchObject({
      name: 'External',
      colors: { yellow: '#123456' },
      hex: { light: { yellow: '#123456', red: '#A' } },
    });
    test.appearance.dispatch({ type: 'picker', key: 'blue', value: '#654321' });
    expect(themes(test.preferences)[0]).toMatchObject({
      name: 'External',
      light: { yellow: '#123456', blue: '#654321' },
    });
    test.preferences.set(CUSTOM, serializeCustomInteractionThemes({ version: 2, themes: [] }));
    expect(test.appearance.model()).toMatchObject({ view: 'library', editor: null });
    test.appearance.dispose();
    test.manager.dispose();
  });

  it('keeps the open editor preview on its own palette after another window switches themes', () => {
    const test = mount({ [CUSTOM]: stored, [PRESET]: custom.id, [STYLE]: 'tinted' });
    test.appearance.dispatch({ type: 'edit', id: custom.id });
    const preview = test.appearance.model().editor!.preview;
    test.preferences.set(PRESET, 'catppuccin');
    expect(test.manager.appearance.colorPreset).toBe('catppuccin');
    expect(test.appearance.model().editor).toMatchObject({ colors: custom.light, preview });
    test.appearance.dispatch({ type: 'hex', key: 'yellow', value: '#445566' });
    const expected = resolveInteractionAppearance(test.preferences, 'light', {
      ...custom,
      light: { ...custom.light, yellow: '#445566' },
    });
    expect(test.appearance.model().editor?.preview.selection).toEqual(
      interactionStatusColors(expected, 'selection'),
    );
    expect(test.manager.appearance.colorPreset).toBe('catppuccin');
    test.appearance.dispose();
    test.manager.dispose();
  });

  it('disposes subscriptions, abandons new drafts and ignores subsequent commands', () => {
    const test = mount({ [PRESET]: 'zotero' });
    test.appearance.dispatch({ type: 'create' });
    test.appearance.dispatch({ type: 'hex', key: 'yellow', value: '#123456' });
    test.appearance.dispose();
    test.appearance.dispose();
    expect(test.state).toMatchObject({ view: 'library', editingThemeId: null });
    test.changed.mockClear();
    test.preferences.set(PRESET, 'gruvbox');
    test.appearance.dispatch({ type: 'select', id: 'catppuccin' });
    expect(test.preferences.get(PRESET, '')).toBe('gruvbox');
    expect(test.preferences.get(CUSTOM, '')).toBe('');
    expect(test.changed).not.toHaveBeenCalled();
    test.manager.dispose();
    expect(test.preferences.listenerCount()).toBe(0);
  });

  it('rejects invalid commands and leaves the last accepted appearance after rejected writes', () => {
    const test = mount({ [CUSTOM]: stored, [PRESET]: custom.id, [WIDTH]: 2, [STYLE]: 'tinted' });
    for (const command of [
      { type: 'marker-width', value: '4' },
      { type: 'marker-width', value: 2.5 },
      { type: 'status-style', value: 'constructor' },
      { type: 'appearance-custom-css', value: true },
      { type: 'select', id: 'toString' },
      { type: 'copy', id: 'yazi-like' },
      { type: 'edit', id: 'zotero' },
      { type: 'delete', id: 'zotero' },
      { type: 'name', value: 'Old editor' },
    ]) {
      test.appearance.dispatch(command as never);
    }
    expect(test.preferences.writes).toEqual([]);
    expect(test.appearance.model()).toMatchObject({ view: 'library', confirmedDelete: null });

    const set = vi.spyOn(test.preferences, 'set');
    for (const command of [
      { type: 'marker-width', value: 4 },
      { type: 'status-style', value: 'neutral' },
      { type: 'appearance-preset', value: 'terminal' },
      { type: 'appearance-custom-css', value: '.neo-settings {}' },
      { type: 'select', id: 'gruvbox' },
    ] as const) {
      set.mockImplementationOnce(() => {
        throw new Error('Pref rejected');
      });
      test.appearance.dispatch(command);
      expect(test.appearance.model().status).toMatch(/^Could not/);
    }
    expect(test.preferences.writes).toEqual([]);
    expect(test.appearance.model()).toMatchObject({
      markerWidth: 2,
      statusStyle: 'tinted',
      appearancePreset: 'classic',
      appearanceCustomCss: '',
    });
    expect(test.manager.appearance.colorPreset).toBe(custom.id);
    test.appearance.dispose();
    test.manager.dispose();
  });

  it('uses a valid unused fallback ID when the native UUID result is not a string', () => {
    const stringify = vi.fn(() => 'host-object');
    const existing = { ...custom, id: 'custom:theme-1' };
    const test = mount(
      { [CUSTOM]: serializeCustomInteractionThemes({ version: 2, themes: [existing] }) },
      undefined,
      'light',
      () => ({ toString: stringify }),
    );
    test.appearance.dispatch({ type: 'create' });
    const initial = test.appearance.model().editor;
    for (const command of [
      { type: 'mode', value: 'constructor' },
      { type: 'picker', key: 'yellow', value: 'rgb(0,0,0)' },
      { type: 'hex', key: '__proto__', value: '#123456' },
      { type: 'name', value: 'x'.repeat(101) },
    ]) {
      test.appearance.dispatch(command as never);
    }
    expect(test.appearance.model().editor).toEqual(initial);
    test.appearance.dispatch({ type: 'add' });
    expect(test.preferences.get(PRESET, '')).toBe('custom:theme-2');
    expect(themes(test.preferences).map(({ id }) => id)).toEqual([
      'custom:theme-1',
      'custom:theme-2',
    ]);
    expect(stringify).not.toHaveBeenCalled();
    test.appearance.dispose();
    test.manager.dispose();
  });

  it('cannot let a disposed Add overwrite its replacement’s selection or editor', () => {
    const test = mount({ [CUSTOM]: stored, [PRESET]: custom.id });
    test.appearance.dispatch({ type: 'create' });
    const replacements: SettingsAppearance[] = [];
    const stop = test.preferences.observe(CUSTOM, () => {
      stop();
      test.appearance.dispose();
      const replacement = test.open();
      replacements.push(replacement);
      replacement.dispatch({ type: 'select', id: 'gruvbox' });
      replacement.dispatch({ type: 'create' });
      replacement.dispatch({ type: 'mode', value: 'dark' });
      replacement.dispatch({ type: 'name', value: 'Replacement' });
    });
    test.appearance.dispatch({ type: 'add' });
    test.appearance.dispatch({ type: 'back' });
    test.appearance.dispatch({ type: 'select', id: 'catppuccin' });
    expect(test.preferences.get(PRESET, '')).toBe('gruvbox');
    expect(test.preferences.get(CUSTOM, '')).toBe(stored);
    const replacement = replacements[0]!;
    expect(replacement.model().editor).toMatchObject({ mode: 'dark', name: 'Replacement' });
    expect(test.state).toMatchObject({ view: 'editor', paletteMode: 'dark' });
    replacement.dispose();
    test.manager.dispose();
  });

  it('keeps newer catalog writes when a reentrant host rejects activation', () => {
    const external = {
      ...custom,
      name: 'External update',
      light: { ...custom.light, red: '#123456' },
    };
    const test = mount({ [CUSTOM]: stored, [PRESET]: custom.id });
    test.appearance.dispatch({ type: 'create' });
    test.appearance.dispatch({ type: 'name', value: 'Draft' });
    const write = test.preferences.set.bind(test.preferences);
    vi.spyOn(test.preferences, 'set').mockImplementation((key, value) => {
      if (key === PRESET) {
        write(CUSTOM, serializeCustomInteractionThemes({ version: 2, themes: [external] }));
        throw new Error('Selection rejected');
      }
      write(key, value);
    });
    test.appearance.dispatch({ type: 'add' });
    expect(themes(test.preferences)).toEqual([external]);
    expect(test.preferences.get(PRESET, '')).toBe(custom.id);
    expect(test.appearance.model()).toMatchObject({
      editor: { name: 'Draft', canAdd: true },
      status: 'Could not add theme. Your edits are still here.',
    });
    test.appearance.dispose();
    test.manager.dispose();
  });

  it('resets both palettes without resetting the editor’s name or other preferences', () => {
    const test = mount({ [CUSTOM]: stored, [PRESET]: custom.id, [WIDTH]: 1, [STYLE]: 'tinted' });
    test.appearance.dispatch({ type: 'edit', id: custom.id });
    test.appearance.dispatch({ type: 'mode', value: 'dark' });
    test.appearance.dispatch({ type: 'hex', key: 'red', value: '#bad' });
    test.appearance.dispatch({ type: 'reset' });
    const { light, dark } = INTERACTION_THEME_CATALOG[0]!;
    expect(themes(test.preferences)).toEqual([{ ...custom, light, dark }]);
    expect(test.appearance.model()).toMatchObject({
      markerWidth: 1,
      statusStyle: 'tinted',
      editor: { name: custom.name, mode: 'dark', colors: dark, hex: { light, dark } },
    });
    expect(test.preferences.get(PRESET, '')).toBe(custom.id);
    test.appearance.dispose();
    test.manager.dispose();
  });
});
