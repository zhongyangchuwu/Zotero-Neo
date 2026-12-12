import {
  APPEARANCE_CUSTOM_CSS_KEY,
  APPEARANCE_PRESET_KEY,
  appearanceCustomCss,
  appearancePreset,
  isAppearancePreset,
} from '../core/appearance-preferences';
import type { MainWindow } from '../core/contracts';
import type { PreferenceStore } from '../core/preference-store';
import {
  DEFAULT_INTERACTION_THEME,
  INTERACTION_COLOR_PRESET_PREFERENCE_KEY as PRESET,
  INTERACTION_CUSTOM_THEMES_PREFERENCE_KEY as CUSTOM,
  INTERACTION_MARKER_WIDTH_PREFERENCE_KEY as WIDTH,
  INTERACTION_STATUS_STYLE_PREFERENCE_KEY as STYLE,
  INTERACTION_PALETTE_COLORS,
  INTERACTION_PALETTE_MODES,
  INTERACTION_THEME_CATALOG,
  INTERACTION_THEME_NAME_LIMIT,
  generateCustomInteractionThemeId,
  interactionStatusColors,
  interactionThemeName,
  interactionThemePreference,
  isInteractionHex,
  isInteractionMarkerWidth,
  isInteractionStatusStyle,
  parseCustomInteractionThemes,
  resolveInteractionAppearance,
  resolveInteractionTheme,
  seedCustomInteractionTheme,
  serializeCustomInteractionThemes,
  type CustomInteractionTheme,
  type InteractionAppearanceManager,
} from './interaction-appearance';
import { settingsText, type SettingsLanguage, type SettingsMessage } from './settings-i18n';
import type {
  AppearancePageCommand,
  AppearancePageModel,
  AppearancePaletteMode,
} from './settings-appearance-model';

/** Main-session navigation state; never persisted as a preference. */
export interface SettingsAppearanceState {
  view: 'library' | 'editor';
  editingThemeId: string | null;
  paletteMode: AppearancePaletteMode;
}

type PaletteText = NonNullable<AppearancePageModel['editor']>['hex'];
interface Editor {
  theme: CustomInteractionTheme;
  readonly isNew: boolean;
  name: string;
  hex: PaletteText;
}

function paletteText(palettes: Pick<CustomInteractionTheme, 'light' | 'dark'>): PaletteText {
  return { light: { ...palettes.light }, dark: { ...palettes.dark } };
}

/** Appearance library and autosaving custom editor for one open Settings workspace. */
export class SettingsAppearance {
  readonly #window: MainWindow;
  readonly #preferences: PreferenceStore;
  readonly #appearance: InteractionAppearanceManager;
  readonly #state: SettingsAppearanceState;
  readonly #language: SettingsLanguage;
  readonly #changed: () => void;
  readonly #cleanups: Array<() => void>;
  #catalog = { raw: '', themes: [] as readonly CustomInteractionTheme[] };
  #editor: Editor | null = null;
  #confirmedDelete: string | null = null;
  #status = '';
  #dispatching = false;
  #disposed = false;

  constructor(
    window: MainWindow,
    preferences: PreferenceStore,
    appearance: InteractionAppearanceManager,
    state: SettingsAppearanceState,
    language: SettingsLanguage,
    changed: () => void,
  ) {
    this.#window = window;
    this.#preferences = preferences;
    this.#appearance = appearance;
    this.#state = state;
    this.#language = language;
    this.#changed = changed;
    const refresh = () => this.#refresh();
    this.#cleanups = [
      appearance.observe(refresh),
      ...[CUSTOM, PRESET, APPEARANCE_PRESET_KEY, APPEARANCE_CUSTOM_CSS_KEY].map((key) =>
        preferences.observe(key, refresh),
      ),
    ];
    const restored = state.view === 'editor' && this.#customTheme(state.editingThemeId);
    this.#showEditor(restored || null);
  }

  dispose(): void {
    if (this.#disposed) return;
    this.#disposed = true;
    if (this.#editor?.isNew) this.#showEditor(null);
    for (const cleanup of this.#cleanups.splice(0)) cleanup();
  }

  model(): AppearancePageModel {
    const { theme, marker, statusStyle } = this.#appearance.appearance;
    const { themes } = this.#readCatalog();
    const active = resolveInteractionTheme(
      interactionThemePreference(this.#preferences),
      () => themes,
    );
    return {
      language: this.#language,
      view: this.#editor ? 'editor' : 'library',
      markerWidth: marker.width,
      statusStyle,
      appearancePreset: appearancePreset(this.#preferences),
      appearanceCustomCss: appearanceCustomCss(this.#preferences),
      themes: [...INTERACTION_THEME_CATALOG, ...themes].map((entry) => ({
        id: entry.id,
        name: entry.name,
        flavor: 'flavor' in entry ? entry.flavor : this.#t('Custom'),
        custom: 'version' in entry,
        selected: entry === active,
        palette: { ...entry[theme] },
      })),
      confirmedDelete: this.#confirmedDelete,
      status: this.#status,
      editor: this.#editor && this.#editorModel(this.#editor),
    };
  }

  dispatch(command: AppearancePageCommand): void {
    if (this.#disposed || this.#dispatching || !command || typeof command !== 'object') return;
    this.#dispatching = true;
    try {
      const editor = this.#editor;
      if (editor) {
        this.#syncEditor(editor);
        if (this.#editor === editor) this.#edit(editor, command);
      } else this.#libraryCommand(command);
    } finally {
      this.#dispatching = false;
      this.#refresh();
    }
  }

  #t(message: SettingsMessage): string {
    return settingsText(this.#language, message);
  }

  #readCatalog() {
    const raw = this.#preferences.get(CUSTOM, '');
    if (raw !== this.#catalog.raw)
      this.#catalog = { raw, themes: parseCustomInteractionThemes(raw).themes };
    return this.#catalog;
  }

  #customTheme(id: string | null): CustomInteractionTheme | undefined {
    return this.#readCatalog().themes.find((entry) => entry.id === id);
  }

  #showEditor(theme: CustomInteractionTheme | null, isNew = false): void {
    this.#editor = theme && { theme, isNew, name: theme.name, hex: paletteText(theme) };
    this.#state.view = theme ? 'editor' : 'library';
    this.#state.editingThemeId = isNew ? null : (theme?.id ?? null);
    this.#status = '';
  }

  #refresh(): void {
    if (this.#disposed || this.#dispatching) return;
    if (this.#editor) this.#syncEditor(this.#editor);
    if (this.#confirmedDelete && !this.#customTheme(this.#confirmedDelete))
      this.#confirmedDelete = null;
    this.#changed();
  }

  #syncEditor(editor: Editor): void {
    if (editor.isNew) return;
    const previous = editor.theme;
    const theme = this.#customTheme(previous.id);
    if (!theme) return this.#showEditor(null);
    if (previous === theme) return;
    // Only replace text for fields changed externally; unfinished/uncommitted text stays local.
    if (previous.name !== theme.name) editor.name = theme.name;
    for (const mode of INTERACTION_PALETTE_MODES) {
      for (const key of INTERACTION_PALETTE_COLORS) {
        if (previous[mode][key] !== theme[mode][key]) editor.hex[mode][key] = theme[mode][key];
      }
    }
    editor.theme = theme;
  }

  #canAdd(editor: Editor, name = interactionThemeName(editor.name.trim())): boolean {
    return (
      !!name &&
      INTERACTION_PALETTE_MODES.every((mode) =>
        INTERACTION_PALETTE_COLORS.every((key) => isInteractionHex(editor.hex[mode][key])),
      )
    );
  }

  #editorModel(editor: Editor): NonNullable<AppearancePageModel['editor']> {
    const mode = this.#state.paletteMode;
    const resolved = resolveInteractionAppearance(
      this.#preferences,
      mode,
      editor.isNew ? editor.theme : null,
    );
    const { background, foreground, border } = interactionStatusColors(resolved, 'neutral');
    const name = interactionThemeName(editor.name.trim());
    return {
      isNew: editor.isNew,
      name: editor.name,
      nameValid: !!name,
      mode,
      colors: { ...editor.theme[mode] },
      hex: paletteText(editor.hex),
      canAdd: this.#canAdd(editor, name),
      preview: {
        background,
        foreground,
        border,
        markerWidth: resolved.marker.width,
        selection: interactionStatusColors(resolved, 'selection'),
        visual: interactionStatusColors(resolved, 'visual'),
      },
    };
  }

  #libraryCommand(command: AppearancePageCommand): void {
    switch (command.type) {
      case 'marker-width':
        if (isInteractionMarkerWidth(command.value)) this.#set(WIDTH, command.value);
        return;
      case 'status-style':
        if (isInteractionStatusStyle(command.value)) this.#set(STYLE, command.value);
        return;
      case 'appearance-preset':
        if (isAppearancePreset(command.value)) this.#set(APPEARANCE_PRESET_KEY, command.value);
        return;
      case 'appearance-custom-css':
        if (typeof command.value === 'string') this.#set(APPEARANCE_CUSTOM_CSS_KEY, command.value);
        return;
      case 'create':
        this.#create(
          resolveInteractionTheme(
            interactionThemePreference(this.#preferences),
            () => this.#readCatalog().themes,
          ),
        );
        return;
      case 'select':
      case 'copy':
      case 'edit':
      case 'delete': {
        const custom = this.#customTheme(command.id);
        const theme = custom ?? INTERACTION_THEME_CATALOG.find(({ id }) => id === command.id);
        if (!theme) return;
        if (command.type === 'select') this.#set(PRESET, theme.id, 'Could not select theme.');
        else if (command.type === 'copy') this.#create(theme);
        else if (custom && command.type === 'delete') this.#delete(custom.id);
        else if (
          custom &&
          (interactionThemePreference(this.#preferences) === custom.id ||
            this.#set(PRESET, custom.id, 'Could not activate theme for editing.'))
        ) {
          const current = this.#customTheme(custom.id);
          if (current) this.#showEditor(current);
        }
      }
    }
  }

  #edit(editor: Editor, command: AppearancePageCommand): void {
    const { theme } = editor;
    const mode = this.#state.paletteMode;
    switch (command.type) {
      case 'back':
        return this.#showEditor(null);
      case 'add':
        if (editor.isNew && this.#canAdd(editor)) this.#add(theme);
        return;
      case 'mode':
        if (INTERACTION_PALETTE_MODES.includes(command.value))
          this.#state.paletteMode = command.value;
        return;
      case 'name': {
        if (
          typeof command.value !== 'string' ||
          command.value.length > INTERACTION_THEME_NAME_LIMIT
        )
          return;
        editor.name = command.value;
        const name = interactionThemeName(editor.name.trim());
        if (!name) this.#status = this.#t('Enter a name (1–100 characters).');
        else if (name !== theme.name) this.#save(editor, { ...theme, name });
        else this.#status = '';
        return;
      }
      case 'hex':
      case 'picker': {
        const { key, value } = command;
        if (
          !INTERACTION_PALETTE_COLORS.includes(key) ||
          typeof value !== 'string' ||
          value.length > 64
        )
          return;
        if (command.type === 'hex') editor.hex[mode][key] = value;
        if (!isInteractionHex(value)) return;
        const color = value.toUpperCase();
        if (color === theme[mode][key]) this.#status = '';
        else if (!this.#save(editor, { ...theme, [mode]: { ...theme[mode], [key]: color } }))
          return;
        if (command.type === 'picker') editor.hex[mode][key] = color;
        return;
      }
      case 'reset': {
        const next = seedCustomInteractionTheme(DEFAULT_INTERACTION_THEME, theme.id, theme.name);
        if (this.#save(editor, next)) editor.hex = paletteText(next);
      }
    }
  }

  #set(
    key: string,
    value: string | number,
    failure: SettingsMessage = 'Could not update appearance.',
    activation?: { raw: string; id: string },
  ): boolean {
    const preferences = this.#preferences;
    const selected = activation && interactionThemePreference(preferences);
    try {
      preferences.set(key, value);
      if (activation) {
        // Each native write can synchronously notify observers, including a replacement page.
        if (
          this.#disposed ||
          preferences.get(CUSTOM, '') !== value ||
          interactionThemePreference(preferences) !== selected
        )
          throw new Error('Theme selection changed during save');
        preferences.set(PRESET, activation.id);
        activation = undefined;
      }
      if (!this.#disposed && key !== APPEARANCE_PRESET_KEY && key !== APPEARANCE_CUSTOM_CSS_KEY)
        this.#appearance.refresh();
      if (this.#disposed) return false;
      this.#status = '';
      return true;
    } catch {
      // Undo only our own unadopted state; never restore a snapshot over a newer write.
      if (
        activation &&
        preferences.get(CUSTOM, '') === value &&
        interactionThemePreference(preferences) !== activation.id
      ) {
        try {
          preferences.set(CUSTOM, activation.raw);
        } catch {}
      }
      if (!this.#disposed) this.#status = this.#t(failure);
      return false;
    }
  }

  #saveCatalog(
    themes: readonly CustomInteractionTheme[],
    failure: SettingsMessage,
    activation?: { raw: string; id: string },
  ): boolean {
    return this.#set(
      CUSTOM,
      serializeCustomInteractionThemes({ version: 2, themes }),
      failure,
      activation,
    );
  }

  #create(source: Pick<CustomInteractionTheme, 'light' | 'dark'>): void {
    const id = generateCustomInteractionThemeId(
      this.#readCatalog().themes.map((theme) => theme.id),
      () => {
        const uuid: unknown = this.#window.document.defaultView?.crypto?.randomUUID();
        return typeof uuid === 'string' && uuid ? `custom:${uuid}` : '';
      },
    );
    if (this.#disposed) return;
    this.#state.paletteMode = this.#appearance.appearance.theme;
    this.#showEditor(seedCustomInteractionTheme(source, id, this.#t('New theme')), true);
  }

  #add(theme: CustomInteractionTheme): void {
    const { raw, themes } = this.#readCatalog();
    const failure = 'Could not add theme. Your edits are still here.';
    if (themes.some(({ id }) => id === theme.id)) {
      this.#status = this.#t(failure);
      return;
    }
    if (this.#saveCatalog([...themes, theme], failure, { raw, id: theme.id }))
      this.#showEditor(null);
  }

  #delete(id: string): void {
    if (this.#confirmedDelete !== id) {
      this.#confirmedDelete = id;
      return;
    }
    this.#confirmedDelete = null;
    const { raw, themes } = this.#readCatalog();
    const active = interactionThemePreference(this.#preferences) === id;
    this.#saveCatalog(
      themes.filter((theme) => theme.id !== id),
      'Could not delete theme.',
      active ? { raw, id: DEFAULT_INTERACTION_THEME.id } : undefined,
    );
  }

  #save(editor: Editor, theme: CustomInteractionTheme): boolean {
    if (!editor.isNew) {
      const { themes } = this.#readCatalog();
      const updated = themes.map((entry) => (entry.id === theme.id ? theme : entry));
      if (!this.#saveCatalog(updated, 'Could not save change. Previous theme is still active.'))
        return false;
    }
    editor.theme = theme;
    this.#status = editor.isNew ? '' : this.#t('Saved');
    return true;
  }
}
