import { CleanupScope } from '../core/cleanup';
import type { ObservablePreferenceReader } from '../core/preference-store';
import type { PreferenceReader } from '../core/preferences';
import type { ResolvedTheme } from '../ui/theme';

export const INTERACTION_COLOR_PRESET_PREFERENCE_KEY =
  'appearance.interaction.colorPreset' as const;
export const INTERACTION_MARKER_WEIGHT_PREFERENCE_KEY =
  'appearance.interaction.markerWeight' as const;
export const INTERACTION_MARKER_WIDTH_PREFERENCE_KEY =
  'appearance.interaction.markerWidth' as const;
export const INTERACTION_STATUS_STYLE_PREFERENCE_KEY =
  'appearance.interaction.statusStyle' as const;
export const INTERACTION_CUSTOM_THEMES_PREFERENCE_KEY =
  'appearance.interaction.customThemes' as const;

export const INTERACTION_MARKER_WIDTHS: readonly number[] = [1, 2, 3, 4];
export const INTERACTION_STATUS_STYLES = ['neutral', 'tinted'] as const;
export type InteractionStatusStyle = (typeof INTERACTION_STATUS_STYLES)[number];
export const INTERACTION_PALETTE_MODES = [
  'light',
  'dark',
] as const satisfies readonly ResolvedTheme[];

const DEFAULT_INTERACTION_STATUS_STYLE: InteractionStatusStyle = 'neutral';

export const INTERACTION_PALETTE_LABELS = {
  black: 'Black',
  red: 'Red',
  green: 'Green',
  yellow: 'Yellow',
  blue: 'Blue',
  magenta: 'Magenta',
  cyan: 'Cyan',
  white: 'White',
} as const;
type PaletteColor = keyof typeof INTERACTION_PALETTE_LABELS;
export type InteractionPalette8 = Readonly<Record<PaletteColor, string>>;
export const INTERACTION_PALETTE_COLORS = Object.keys(
  INTERACTION_PALETTE_LABELS,
) as readonly PaletteColor[];

/** Semantic roles always select the same slot in either palette mode. */
export const INTERACTION_SEMANTIC_SLOTS = {
  selection: 'yellow',
  visual: 'green',
  primary: 'blue',
  danger: 'red',
  info: 'cyan',
  secondary: 'magenta',
} as const satisfies Record<string, keyof InteractionPalette8>;

export interface CustomInteractionTheme {
  readonly id: string;
  readonly name: string;
  readonly version: 2;
  readonly light: InteractionPalette8;
  readonly dark: InteractionPalette8;
}

interface CustomInteractionThemeStore {
  readonly version: 2;
  readonly themes: readonly CustomInteractionTheme[];
}

export interface InteractionAppearanceThemeSource {
  readonly theme: ResolvedTheme;
  observe(listener: (theme: ResolvedTheme) => void): () => void;
}
interface InteractionAppearanceColors {
  readonly selectionMarker: string;
  readonly visualMarker: string;
  readonly neutralStatusBackground: string;
  readonly neutralStatusForeground: string;
  readonly neutralStatusBorder: string;
  readonly selectionTintBackground: string;
  readonly selectionTintForeground: string;
  readonly selectionTintBorder: string;
  readonly visualTintBackground: string;
  readonly visualTintForeground: string;
  readonly visualTintBorder: string;
  readonly shadow: string;
}

interface InteractionMarkerGeometry {
  readonly width: number;
  readonly selectionLeft: number;
  readonly visualLeft: number;
  readonly radius: number;
}

interface InteractionAppearance {
  readonly theme: ResolvedTheme;
  readonly colorPreset: string;
  readonly markerWeight: InteractionMarkerWeight;
  readonly statusStyle: InteractionStatusStyle;
  readonly colors: InteractionAppearanceColors;
  readonly marker: InteractionMarkerGeometry;
}

export type InteractionStatusKind = 'neutral' | 'selection' | 'visual';

export interface InteractionAppearanceSource {
  readonly appearance: InteractionAppearance;
  observe(listener: (appearance: InteractionAppearance) => void): () => void;
}

export interface InteractionStatusColors {
  readonly background: string;
  readonly foreground: string;
  readonly border: string;
  readonly selectionPrefix: string;
  readonly visualPrefix: string;
  readonly shadow: string;
}
type BuiltInTheme = Omit<CustomInteractionTheme, 'version'> & {
  readonly flavor: string;
};

function makeBuiltInTheme<Id extends string>(
  id: Id,
  name: string,
  flavor: string,
  colors: Readonly<Record<PaletteColor, readonly [light: string, dark: string]>>,
): BuiltInTheme & { readonly id: Id } {
  const light = {} as Record<PaletteColor, string>;
  const dark = {} as Record<PaletteColor, string>;
  for (const slot of INTERACTION_PALETTE_COLORS) [light[slot], dark[slot]] = colors[slot];
  return { id, name, flavor, light, dark };
}

export const DEFAULT_INTERACTION_THEME = makeBuiltInTheme('zotero', 'Zotero', 'Snow / Dark', {
  black: ['#3B4252', '#2E3440'],
  red: ['#B42318', '#FF7B72'],
  green: ['#287A43', '#56D364'],
  yellow: ['#9A6700', '#E3B341'],
  blue: ['#2563EB', '#58A6FF'],
  magenta: ['#7C3AED', '#BC8CFF'],
  cyan: ['#0E7490', '#39C5CF'],
  white: ['#ECEFF4', '#D8DEE9'],
});
export const DEFAULT_INTERACTION_COLOR_PRESET = DEFAULT_INTERACTION_THEME.id;

export const INTERACTION_THEME_CATALOG = [
  DEFAULT_INTERACTION_THEME,
  makeBuiltInTheme('catppuccin', 'Catppuccin', 'Latte / Mocha', {
    black: ['#4C4F69', '#1E1E2E'],
    red: ['#D20F39', '#F38BA8'],
    green: ['#40A02B', '#A6E3A1'],
    yellow: ['#DF8E1D', '#F9E2AF'],
    blue: ['#1E66F5', '#89B4FA'],
    magenta: ['#EA76CB', '#F5C2E7'],
    cyan: ['#179299', '#94E2D5'],
    white: ['#EFF1F5', '#CDD6F4'],
  }),
  makeBuiltInTheme('tokyo-night', 'Tokyo Night', 'Day / Night', {
    black: ['#3760BF', '#1A1B26'],
    red: ['#F52A65', '#F7768E'],
    green: ['#587539', '#9ECE6A'],
    yellow: ['#8C6C3E', '#E0AF68'],
    blue: ['#2E7DE9', '#7AA2F7'],
    magenta: ['#9854F1', '#BB9AF7'],
    cyan: ['#007197', '#7DCFFF'],
    white: ['#E1E2E7', '#C0CAF5'],
  }),
  makeBuiltInTheme('gruvbox', 'Gruvbox', 'Light / Dark', {
    black: ['#3C3836', '#282828'],
    red: ['#9D0006', '#FB4934'],
    green: ['#79740E', '#B8BB26'],
    yellow: ['#B57614', '#FABD2F'],
    blue: ['#076678', '#83A598'],
    magenta: ['#8F3F71', '#D3869B'],
    cyan: ['#427B58', '#8EC07C'],
    white: ['#FBF1C7', '#EBDBB2'],
  }),
] as const;
type CatalogTheme = (typeof INTERACTION_THEME_CATALOG)[number];

const LEGACY_PRESETS: Readonly<Record<string, CatalogTheme['id']>> = {
  'primer-neutral': DEFAULT_INTERACTION_COLOR_PRESET,
  'soft-academic': DEFAULT_INTERACTION_COLOR_PRESET,
  'yazi-like': 'catppuccin',
};
const EMPTY_CUSTOM_THEMES: CustomInteractionThemeStore = { version: 2, themes: [] };
const HEX_COLOR = /^#[0-9A-Fa-f]{6}$/;
const THEME_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
export const INTERACTION_THEME_NAME_LIMIT = 100;

export function isInteractionHex(value: unknown): value is string {
  return typeof value === 'string' && HEX_COLOR.test(value);
}

export function interactionThemeName(value: unknown): string | undefined {
  if (typeof value !== 'string' || /[\x00-\x1f\x7f]/.test(value)) return;
  const name = value.trim();
  if (name && name.length <= INTERACTION_THEME_NAME_LIMIT) return name;
}

export function isInteractionMarkerWidth(value: unknown): value is number {
  return INTERACTION_MARKER_WIDTHS.some((width) => width === value);
}

export function isInteractionStatusStyle(value: unknown): value is InteractionStatusStyle {
  return INTERACTION_STATUS_STYLES.some((style) => style === value);
}

function builtInTheme(id: unknown): CatalogTheme | undefined {
  if (typeof id !== 'string') return;
  const canonical = Object.hasOwn(LEGACY_PRESETS, id) ? LEGACY_PRESETS[id] : id;
  return INTERACTION_THEME_CATALOG.find((theme) => theme.id === canonical);
}

function isCustomThemeId(id: unknown): id is string {
  return typeof id === 'string' && THEME_ID.test(id) && !builtInTheme(id);
}

export function resolveInteractionTheme(
  id: string,
  customThemes: () => readonly CustomInteractionTheme[],
): CatalogTheme | CustomInteractionTheme {
  return (
    builtInTheme(id) ?? customThemes().find((theme) => theme.id === id) ?? DEFAULT_INTERACTION_THEME
  );
}

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function readPalette<K extends string>(
  value: unknown,
  keys: readonly K[],
): Record<K, string> | null {
  const fields = record(value);
  if (!fields) return null;
  const colors = {} as Record<K, string>;
  for (const key of keys) {
    const color = fields[key];
    if (!isInteractionHex(color)) return null;
    colors[key] = color.toUpperCase();
  }
  return colors;
}

const LEGACY_COLORS = [
  'selection',
  'visual',
  'statusBackground',
  'statusForeground',
  'statusBorder',
] as const;

function legacyPalette(value: unknown, mode: ResolvedTheme): InteractionPalette8 | null {
  const colors = readPalette(value, LEGACY_COLORS);
  if (!colors) return null;
  return {
    ...DEFAULT_INTERACTION_THEME[mode],
    [INTERACTION_SEMANTIC_SLOTS.selection]: colors.selection,
    [INTERACTION_SEMANTIC_SLOTS.visual]: colors.visual,
    black: mode === 'light' ? colors.statusForeground : colors.statusBackground,
    white: mode === 'light' ? colors.statusBackground : colors.statusForeground,
  };
}

function decodeTheme(value: unknown, version: 1 | 2 = 2): CustomInteractionTheme | null {
  const fields = record(value);
  if (!fields || fields.version !== version || !isCustomThemeId(fields.id)) return null;
  const name = interactionThemeName(fields.name);
  if (!name) return null;
  // A v1 record still needs valid former geometry, style and border before conversion.
  if (
    version === 1 &&
    (!isInteractionMarkerWidth(fields.markerWidth) || !isInteractionStatusStyle(fields.statusStyle))
  )
    return null;
  const convert = (mode: ResolvedTheme) =>
    version === 1
      ? legacyPalette(fields[mode], mode)
      : readPalette(fields[mode], INTERACTION_PALETTE_COLORS);
  const light = convert('light');
  const dark = convert('dark');
  return light && dark ? { id: fields.id, name, version: 2, light, dark } : null;
}

/** Parses untrusted preference data; invalid entries are skipped, keeping the first valid ID. */
export function parseCustomInteractionThemes(raw: unknown): CustomInteractionThemeStore {
  let input = raw;
  if (typeof input === 'string') {
    try {
      input = JSON.parse(input);
    } catch {
      return EMPTY_CUSTOM_THEMES;
    }
  }
  return decodeStore(input, false);
}

function decodeStore(input: unknown, strict: boolean): CustomInteractionThemeStore {
  const store = record(input);
  const version = store?.version;
  if (!store || (version !== 2 && (strict || version !== 1)) || !Array.isArray(store.themes)) {
    if (strict) throw new Error('Invalid theme store');
    return EMPTY_CUSTOM_THEMES;
  }
  const themes: CustomInteractionTheme[] = [];
  const seen = new Set<string>();
  for (const entry of store.themes) {
    const theme = decodeTheme(entry, version);
    if (!theme || seen.has(theme.id)) {
      if (strict) throw new Error('Invalid custom theme');
      continue;
    }
    themes.push(theme);
    seen.add(theme.id);
  }
  return { version: 2, themes };
}

export function serializeCustomInteractionThemes(store: CustomInteractionThemeStore): string {
  return JSON.stringify(decodeStore(store, true));
}

/** Copies all eight colors in both modes, never appearance settings. */
export function seedCustomInteractionTheme(
  source: Pick<CustomInteractionTheme, 'light' | 'dark'>,
  id: string,
  name: string,
): CustomInteractionTheme {
  return { id, name, version: 2, light: { ...source.light }, dark: { ...source.dark } };
}

/** Tries an opaque candidate, then uses a deterministic unused valid ID. */
export function generateCustomInteractionThemeId(
  existing: readonly string[],
  generate: () => string,
): string {
  const taken = new Set(existing);
  let candidate: unknown;
  try {
    candidate = generate();
  } catch {}
  if (isCustomThemeId(candidate) && !taken.has(candidate)) return candidate;
  for (let index = 1; ; index++) {
    const fallback = `custom:theme-${index}`;
    if (!taken.has(fallback)) return fallback;
  }
}

function markerGeometry(width: number): InteractionMarkerGeometry {
  const selectionLeft = Math.floor((4 - width) / 2);
  const visualLeft = 12 + Math.ceil((4 - width) / 2);
  return { width, selectionLeft, visualLeft, radius: Math.ceil(width / 2) };
}

function blend(foreground: string, background: string, strength: number): string {
  let result = '#';
  for (let offset = 1; offset < 6; offset += 2) {
    const mixed = Math.round(
      Number.parseInt(foreground.slice(offset, offset + 2), 16) * strength +
        Number.parseInt(background.slice(offset, offset + 2), 16) * (1 - strength),
    );
    result += mixed.toString(16).padStart(2, '0').toUpperCase();
  }
  return result;
}

function relativeLuminance(hex: string): number {
  const channel = (offset: number): number => {
    const srgb = Number.parseInt(hex.slice(offset, offset + 2), 16) / 255;
    return srgb <= 0.04045 ? srgb / 12.92 : ((srgb + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(1) + 0.7152 * channel(3) + 0.0722 * channel(5);
}

function readableForeground(background: string, foreground: string, other: string): string {
  const backgroundLuminance = relativeLuminance(background);
  for (const candidate of [foreground, other, '#000000']) {
    const luminance = relativeLuminance(candidate);
    const ratio =
      (Math.max(backgroundLuminance, luminance) + 0.05) /
      (Math.min(backgroundLuminance, luminance) + 0.05);
    if (ratio >= 4.5) return candidate;
  }
  // For every luminance, either black or white meets 4.5:1.
  return '#FFFFFF';
}

function paletteColors(
  palette: InteractionPalette8,
  theme: ResolvedTheme,
  previous?: InteractionAppearanceColors,
): InteractionAppearanceColors {
  const background = theme === 'light' ? palette.white : palette.black;
  const foreground = theme === 'light' ? palette.black : palette.white;
  const selectionColor = palette[INTERACTION_SEMANTIC_SLOTS.selection];
  const visualColor = palette[INTERACTION_SEMANTIC_SLOTS.visual];
  if (
    previous?.selectionMarker === selectionColor &&
    previous.visualMarker === visualColor &&
    previous.neutralStatusBackground === background &&
    previous.neutralStatusForeground === foreground
  )
    return previous;
  const tint = (marker: string) => {
    const backgroundTint = blend(marker, background, 0.16);
    return {
      background: backgroundTint,
      foreground: readableForeground(backgroundTint, foreground, background),
      border: blend(marker, background, 0.55),
    };
  };
  const selection = tint(selectionColor);
  const visual = tint(visualColor);
  return {
    selectionMarker: selectionColor,
    visualMarker: visualColor,
    neutralStatusBackground: background,
    neutralStatusForeground: foreground,
    neutralStatusBorder: blend(foreground, background, 0.22),
    selectionTintBackground: selection.background,
    selectionTintForeground: selection.foreground,
    selectionTintBorder: selection.border,
    visualTintBackground: visual.background,
    visualTintForeground: visual.foreground,
    visualTintBorder: visual.border,
    shadow: theme === 'light' ? 'rgba(31,35,40,0.12)' : 'rgba(0,0,0,0.35)',
  };
}

export function interactionThemePreference(preferences: PreferenceReader): string {
  return preferences.get(INTERACTION_COLOR_PRESET_PREFERENCE_KEY, DEFAULT_INTERACTION_COLOR_PRESET);
}
const LEGACY_MARKER_WIDTH = { compact: 2, balanced: 3, strong: 4 };
type InteractionMarkerWeight = keyof typeof LEGACY_MARKER_WIDTH;

function markerWeight(preferences: PreferenceReader): InteractionMarkerWeight {
  const value = preferences.get(INTERACTION_MARKER_WEIGHT_PREFERENCE_KEY, 'balanced');
  return value === 'compact' || value === 'strong' ? value : 'balanced';
}

function markerWidth(preferences: PreferenceReader, weight?: InteractionMarkerWeight): number {
  const width = preferences.get(INTERACTION_MARKER_WIDTH_PREFERENCE_KEY, 0);
  return isInteractionMarkerWidth(width)
    ? width
    : LEGACY_MARKER_WIDTH[weight ?? markerWeight(preferences)];
}

/** Uses an explicit integer preference when valid, otherwise the legacy weight mapping. */
export function interactionMarkerWidthFromPreferences(preferences: PreferenceReader): number {
  return markerWidth(preferences);
}

export function resolveInteractionAppearance(
  preferences: PreferenceReader,
  theme: ResolvedTheme,
  draft: CustomInteractionTheme | null = null,
): InteractionAppearance {
  const selected = draft ? decodeTheme(draft) : null;
  return resolveAppearance(
    preferences,
    theme,
    selected ??
      resolveInteractionTheme(interactionThemePreference(preferences), () =>
        // An invalid supplied draft falls back to a built-in, not a stored custom theme.
        draft
          ? EMPTY_CUSTOM_THEMES.themes
          : parseCustomInteractionThemes(
              preferences.get(INTERACTION_CUSTOM_THEMES_PREFERENCE_KEY, ''),
            ).themes,
      ),
  );
}

function resolveAppearance(
  preferences: PreferenceReader,
  theme: ResolvedTheme,
  selected: BuiltInTheme | CustomInteractionTheme,
  previous?: InteractionAppearance,
): InteractionAppearance {
  const weight = markerWeight(preferences);
  const width = markerWidth(preferences, weight);
  const style = preferences.get(
    INTERACTION_STATUS_STYLE_PREFERENCE_KEY,
    DEFAULT_INTERACTION_STATUS_STYLE,
  );
  const statusStyle = isInteractionStatusStyle(style) ? style : DEFAULT_INTERACTION_STATUS_STYLE;
  const colors = paletteColors(
    selected[theme],
    theme,
    previous?.theme === theme ? previous.colors : undefined,
  );
  if (
    previous?.colors === colors &&
    previous.colorPreset === selected.id &&
    previous.markerWeight === weight &&
    previous.statusStyle === statusStyle &&
    previous.marker.width === width
  )
    return previous;
  return {
    theme,
    colorPreset: selected.id,
    markerWeight: weight,
    statusStyle,
    colors,
    marker: previous?.marker.width === width ? previous.marker : markerGeometry(width),
  };
}

const STATUS_FIELDS = {
  neutral: ['neutralStatusBackground', 'neutralStatusForeground', 'neutralStatusBorder'],
  selection: ['selectionTintBackground', 'selectionTintForeground', 'selectionTintBorder'],
  visual: ['visualTintBackground', 'visualTintForeground', 'visualTintBorder'],
} as const;

export function interactionStatusColors(
  appearance: InteractionAppearance,
  kind: InteractionStatusKind,
): InteractionStatusColors {
  const { colors } = appearance;
  const tint = appearance.statusStyle === 'tinted' && (kind === 'selection' || kind === 'visual');
  const fields = STATUS_FIELDS[tint ? kind : 'neutral'];
  return {
    background: colors[fields[0]],
    foreground: colors[fields[1]],
    border: colors[fields[2]],
    selectionPrefix: tint ? colors.selectionTintForeground : colors.selectionMarker,
    visualPrefix: tint ? colors.visualTintForeground : colors.visualMarker,
    shadow: colors.shadow,
  };
}

/** Resolves and observes Main-only interaction appearance for one Zotero window. */
export class InteractionAppearanceManager {
  readonly #preferences: ObservablePreferenceReader;
  readonly #theme: InteractionAppearanceThemeSource;
  readonly #listeners = new Set<(appearance: InteractionAppearance) => void>();
  readonly #scope = new CleanupScope();
  #catalog = { raw: '', themes: EMPTY_CUSTOM_THEMES.themes };
  #appearance: InteractionAppearance;
  #draft: CustomInteractionTheme | null = null;

  constructor(preferences: ObservablePreferenceReader, theme: InteractionAppearanceThemeSource) {
    this.#preferences = preferences;
    this.#theme = theme;
    this.#appearance = resolveAppearance(preferences, theme.theme, this.savedTheme);
    const refresh = () => this.refresh();
    for (const key of [
      INTERACTION_COLOR_PRESET_PREFERENCE_KEY,
      INTERACTION_MARKER_WEIGHT_PREFERENCE_KEY,
      INTERACTION_MARKER_WIDTH_PREFERENCE_KEY,
      INTERACTION_STATUS_STYLE_PREFERENCE_KEY,
      INTERACTION_CUSTOM_THEMES_PREFERENCE_KEY,
    ]) {
      try {
        this.#scope.add(preferences.observe(key, refresh));
      } catch {}
    }
    try {
      this.#scope.add(theme.observe(refresh));
    } catch (error) {
      this.dispose();
      throw error;
    }
  }
  get appearance(): InteractionAppearance {
    return this.#appearance;
  }

  get customThemes(): readonly CustomInteractionTheme[] {
    const raw = this.#preferences.get(INTERACTION_CUSTOM_THEMES_PREFERENCE_KEY, '');
    if (raw !== this.#catalog.raw)
      this.#catalog = { raw, themes: parseCustomInteractionThemes(raw).themes };
    return this.#catalog.themes;
  }

  get savedTheme(): CatalogTheme | CustomInteractionTheme {
    return resolveInteractionTheme(
      interactionThemePreference(this.#preferences),
      () => this.customThemes,
    );
  }

  /** Render an admitted editor palette without changing the Main window's active theme. */
  preview(theme: CustomInteractionTheme, mode: ResolvedTheme): InteractionAppearance {
    return resolveAppearance(this.#preferences, mode, theme, this.#appearance);
  }

  observe(listener: (appearance: InteractionAppearance) => void): () => void {
    if (this.#scope.disposed) return () => undefined;
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  /** Previews one validated theme in this Main session without writing preferences. */
  setDraft(draft: CustomInteractionTheme | null): void {
    if (this.#scope.disposed || (draft === null && this.#draft === null)) return;
    const validated = draft && decodeTheme(draft);
    if (draft && !validated) throw new Error('Invalid interaction appearance draft');
    this.#draft = validated;
    this.refresh();
  }

  clearDraft(): void {
    this.setDraft(null);
  }

  refresh(): void {
    if (this.#scope.disposed) return;
    const next = resolveAppearance(
      this.#preferences,
      this.#theme.theme,
      this.#draft ?? this.savedTheme,
      this.#appearance,
    );
    if (next === this.#appearance) return;
    this.#appearance = next;
    for (const listener of this.#listeners) {
      if (this.#appearance !== next || this.#scope.disposed) break;
      try {
        listener(next);
      } catch {}
    }
  }

  dispose(): void {
    this.#listeners.clear();
    this.#draft = null;
    this.#scope.dispose();
  }
}
