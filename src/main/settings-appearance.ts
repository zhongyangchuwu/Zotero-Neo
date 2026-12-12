import {
  APPEARANCE_CUSTOM_CSS_KEY,
  APPEARANCE_PRESET_KEY,
  appearanceCustomCss,
  appearancePreset,
  isAppearancePreset,
} from '../core/appearance-preferences';
import { CleanupScope } from '../core/cleanup';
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
  seedCustomInteractionTheme,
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
  view: AppearancePageModel['view'];
  editingThemeId: string | null;
  paletteMode: AppearancePaletteMode;
}

type PaletteText = NonNullable<AppearancePageModel['editor']>['hex'];
interface Editor {
  theme: CustomInteractionTheme;
  readonly isNew: boolean;
  // The theme holds admitted values. Keep only input text that may differ from them.
  name?: string;
  hex: { [Mode in AppearancePaletteMode]: Partial<PaletteText[Mode]> };
}

/** Appearance library and autosaving custom editor for one open Settings workspace. */
export class SettingsAppearance {
  readonly #window: MainWindow;
  readonly #preferences: PreferenceStore;
  readonly #appearance: InteractionAppearanceManager;
  readonly #state: SettingsAppearanceState;
  readonly #language: SettingsLanguage;
  readonly #changed: () => void;
  readonly #scope = new CleanupScope();
  #editor: Editor | null = null;
  #confirmedDelete: string | null = null;
  #status = '';
  #dispatching = false;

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
    try {
      this.#scope.add(appearance.observe(refresh));
      for (const key of [CUSTOM, PRESET, APPEARANCE_PRESET_KEY, APPEARANCE_CUSTOM_CSS_KEY])
        this.#scope.add(preferences.observe(key, refresh));
    } catch (error) {
      this.#scope.dispose();
      throw error;
    }
    const restored = state.view === 'editor' && this.#customTheme(state.editingThemeId);
    this.#showEditor(restored || null);
  }

  dispose(): void {
    if (this.#editor?.isNew) this.#showEditor(null);
    this.#scope.dispose();
  }

  model(): AppearancePageModel {
    const { theme, marker, statusStyle } = this.#appearance.appearance;
    const active = this.#appearance.savedTheme;
    return {
      language: this.#language,
      view: this.#editor ? 'editor' : 'library',
      markerWidth: marker.width,
      statusStyle,
      appearancePreset: appearancePreset(this.#preferences),
      appearanceCustomCss: appearanceCustomCss(this.#preferences),
      themes: [...INTERACTION_THEME_CATALOG, ...this.#appearance.customThemes].map((entry) => {
        const custom = 'version' in entry;
        return {
          id: entry.id,
          name: entry.name,
          flavor: custom ? this.#t('Custom') : entry.flavor,
          custom,
          selected: entry === active,
          palette: entry[theme],
        };
      }),
      confirmedDelete: this.#confirmedDelete,
      status: this.#status,
      editor: this.#editor && this.#editorModel(this.#editor),
    };
  }

  dispatch(command: AppearancePageCommand): void {
    if (this.#scope.disposed || this.#dispatching || !command || typeof command !== 'object')
      return;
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

  #customTheme(id: string | null): CustomInteractionTheme | undefined {
    return this.#appearance.customThemes.find((entry) => entry.id === id);
  }

  #showEditor(theme: CustomInteractionTheme | null, isNew = false): void {
    this.#editor = theme && { theme, isNew, hex: { light: {}, dark: {} } };
    this.#state.view = theme ? 'editor' : 'library';
    this.#state.editingThemeId = isNew ? null : (theme?.id ?? null);
    this.#status = '';
  }

  #refresh(): void {
    if (this.#scope.disposed || this.#dispatching) return;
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
    if (previous.name !== theme.name) delete editor.name;
    for (const mode of INTERACTION_PALETTE_MODES) {
      for (const key of INTERACTION_PALETTE_COLORS) {
        if (previous[mode][key] !== theme[mode][key]) delete editor.hex[mode][key];
      }
    }
    editor.theme = theme;
  }

  #canAdd(
    editor: Editor,
    nameValid = !!interactionThemeName((editor.name ?? editor.theme.name).trim()),
  ): boolean {
    return (
      nameValid &&
      INTERACTION_PALETTE_MODES.every((mode) =>
        INTERACTION_PALETTE_COLORS.every((key) => {
          const text = editor.hex[mode][key];
          return text === undefined || isInteractionHex(text);
        }),
      )
    );
  }

  #editorModel(editor: Editor): NonNullable<AppearancePageModel['editor']> {
    const mode = this.#state.paletteMode;
    const resolved = this.#appearance.preview(editor.theme, mode);
    const { neutralStatusBackground, neutralStatusForeground, neutralStatusBorder } =
      resolved.colors;
    const name = editor.name ?? editor.theme.name;
    const nameValid = !!interactionThemeName(name.trim());
    return {
      isNew: editor.isNew,
      name,
      nameValid,
      mode,
      colors: editor.theme[mode],
      hex: {
        light: { ...editor.theme.light, ...editor.hex.light },
        dark: { ...editor.theme.dark, ...editor.hex.dark },
      },
      canAdd: this.#canAdd(editor, nameValid),
      preview: {
        background: neutralStatusBackground,
        foreground: neutralStatusForeground,
        border: neutralStatusBorder,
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
        this.#create(this.#appearance.savedTheme);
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
        const name = interactionThemeName(command.value.trim());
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
        if (command.type === 'picker') delete editor.hex[mode][key];
        return;
      }
      case 'reset': {
        const next = seedCustomInteractionTheme(DEFAULT_INTERACTION_THEME, theme.id, theme.name);
        if (this.#save(editor, next)) editor.hex = { light: {}, dark: {} };
      }
    }
  }

  #write(key: string, value: string | number): boolean {
    try {
      this.#preferences.set(key, value);
    } catch {
      // The host can throw after publishing its write. Settle by reading what persisted.
    }
    return typeof value === 'number'
      ? this.#preferences.get(key, 0) === value
      : this.#preferences.get(key, value === '' ? '\0' : '') === value;
  }

  #set(
    key: string,
    value: string | number,
    failure: SettingsMessage = 'Could not update appearance.',
    activate?: string,
  ): boolean {
    const preferences = this.#preferences;
    let saved: boolean;
    if (activate === undefined) {
      saved = this.#write(key, value);
    } else {
      const raw = preferences.get(CUSTOM, '');
      const hadCatalog = raw !== '' || preferences.get(CUSTOM, '\0') === '';
      const selected = interactionThemePreference(preferences);
      saved =
        this.#write(CUSTOM, value) &&
        !this.#scope.disposed &&
        interactionThemePreference(preferences) === selected &&
        this.#write(PRESET, activate) &&
        preferences.get(CUSTOM, '') === value;
      // Roll back only our unadopted catalog; native notifications can reenter either write.
      if (
        !saved &&
        preferences.get(CUSTOM, '') === value &&
        interactionThemePreference(preferences) !== activate
      ) {
        try {
          if (hadCatalog) preferences.set(CUSTOM, raw);
          else preferences.clear(CUSTOM);
        } catch {}
      }
    }
    if (key !== APPEARANCE_PRESET_KEY && key !== APPEARANCE_CUSTOM_CSS_KEY)
      this.#appearance.refresh();
    if (this.#scope.disposed) return false;
    this.#status = saved ? '' : this.#t(failure);
    return saved;
  }

  #saveCatalog(
    themes: readonly CustomInteractionTheme[],
    failure: SettingsMessage,
    activate?: string,
  ): boolean {
    // These entries come from the decoded catalog or validated editor fields.
    return this.#set(CUSTOM, JSON.stringify({ version: 2, themes }), failure, activate);
  }

  #create(source: Pick<CustomInteractionTheme, 'light' | 'dark'>): void {
    const id = generateCustomInteractionThemeId(
      this.#appearance.customThemes.map((theme) => theme.id),
      () => {
        const uuid: unknown = this.#window.document.defaultView?.crypto?.randomUUID();
        return typeof uuid === 'string' && uuid ? `custom:${uuid}` : '';
      },
    );
    if (this.#scope.disposed) return;
    this.#state.paletteMode = this.#appearance.appearance.theme;
    this.#showEditor(seedCustomInteractionTheme(source, id, this.#t('New theme')), true);
  }

  #add(theme: CustomInteractionTheme): void {
    const themes = this.#appearance.customThemes;
    const failure = 'Could not add theme. Your edits are still here.';
    if (themes.some(({ id }) => id === theme.id)) {
      this.#status = this.#t(failure);
      return;
    }
    if (this.#saveCatalog([...themes, theme], failure, theme.id)) this.#showEditor(null);
  }

  #delete(id: string): void {
    if (this.#confirmedDelete !== id) {
      this.#confirmedDelete = id;
      return;
    }
    this.#confirmedDelete = null;
    const active = interactionThemePreference(this.#preferences) === id;
    this.#saveCatalog(
      this.#appearance.customThemes.filter((theme) => theme.id !== id),
      'Could not delete theme.',
      active ? DEFAULT_INTERACTION_THEME.id : undefined,
    );
  }

  #save(editor: Editor, theme: CustomInteractionTheme): boolean {
    if (!editor.isNew) {
      const updated = this.#appearance.customThemes.map((entry) =>
        entry.id === theme.id ? theme : entry,
      );
      if (!this.#saveCatalog(updated, 'Could not save change. Previous theme is still active.'))
        return false;
    }
    editor.theme = theme;
    this.#status = editor.isNew ? '' : this.#t('Saved');
    return true;
  }
}
