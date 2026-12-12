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

type InteractionColorPreset = 'zotero' | 'catppuccin' | 'tokyo-night' | 'gruvbox';
type InteractionMarkerWeight = 'compact' | 'balanced' | 'strong';
export const INTERACTION_MARKER_WIDTHS: readonly number[] = [1, 2, 3, 4];
export const INTERACTION_STATUS_STYLES = ['neutral', 'tinted'] as const;
export type InteractionStatusStyle = (typeof INTERACTION_STATUS_STYLES)[number];
export const INTERACTION_PALETTE_MODES = [
  'light',
  'dark',
] as const satisfies readonly ResolvedTheme[];

const DEFAULT_INTERACTION_MARKER_WEIGHT: InteractionMarkerWeight = 'balanced';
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
type BuiltInTheme = Omit<CustomInteractionTheme, 'id' | 'version'> & {
  readonly id: InteractionColorPreset;
  readonly flavor: string;
};

export const DEFAULT_INTERACTION_THEME = {
  id: 'zotero',
  name: 'Zotero',
  flavor: 'Snow / Dark',
  light: {
    black: '#3B4252',
    red: '#B42318',
    green: '#287A43',
    yellow: '#9A6700',
    blue: '#2563EB',
    magenta: '#7C3AED',
    cyan: '#0E7490',
    white: '#ECEFF4',
  },
  dark: {
    black: '#2E3440',
    red: '#FF7B72',
    green: '#56D364',
    yellow: '#E3B341',
    blue: '#58A6FF',
    magenta: '#BC8CFF',
    cyan: '#39C5CF',
    white: '#D8DEE9',
  },
} as const satisfies BuiltInTheme;
export const DEFAULT_INTERACTION_COLOR_PRESET: InteractionColorPreset =
  DEFAULT_INTERACTION_THEME.id;

/** The built-in library and the palette resolver use the same catalog. */
export const INTERACTION_THEME_CATALOG: readonly BuiltInTheme[] = [
  DEFAULT_INTERACTION_THEME,
  {
    id: 'catppuccin',
    name: 'Catppuccin',
    flavor: 'Latte / Mocha',
    light: {
      black: '#4C4F69',
      red: '#D20F39',
      green: '#40A02B',
      yellow: '#DF8E1D',
      blue: '#1E66F5',
      magenta: '#EA76CB',
      cyan: '#179299',
      white: '#EFF1F5',
    },
    dark: {
      black: '#1E1E2E',
      red: '#F38BA8',
      green: '#A6E3A1',
      yellow: '#F9E2AF',
      blue: '#89B4FA',
      magenta: '#F5C2E7',
      cyan: '#94E2D5',
      white: '#CDD6F4',
    },
  },
  {
    id: 'tokyo-night',
    name: 'Tokyo Night',
    flavor: 'Day / Night',
    light: {
      black: '#3760BF',
      red: '#F52A65',
      green: '#587539',
      yellow: '#8C6C3E',
      blue: '#2E7DE9',
      magenta: '#9854F1',
      cyan: '#007197',
      white: '#E1E2E7',
    },
    dark: {
      black: '#1A1B26',
      red: '#F7768E',
      green: '#9ECE6A',
      yellow: '#E0AF68',
      blue: '#7AA2F7',
      magenta: '#BB9AF7',
      cyan: '#7DCFFF',
      white: '#C0CAF5',
    },
  },
  {
    id: 'gruvbox',
    name: 'Gruvbox',
    flavor: 'Light / Dark',
    light: {
      black: '#3C3836',
      red: '#9D0006',
      green: '#79740E',
      yellow: '#B57614',
      blue: '#076678',
      magenta: '#8F3F71',
      cyan: '#427B58',
      white: '#FBF1C7',
    },
    dark: {
      black: '#282828',
      red: '#FB4934',
      green: '#B8BB26',
      yellow: '#FABD2F',
      blue: '#83A598',
      magenta: '#D3869B',
      cyan: '#8EC07C',
      white: '#EBDBB2',
    },
  },
];

const LEGACY_PRESETS: Readonly<Record<string, InteractionColorPreset>> = {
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
  return typeof value === 'number' && INTERACTION_MARKER_WIDTHS.includes(value);
}

export function isInteractionStatusStyle(value: unknown): value is InteractionStatusStyle {
  return INTERACTION_STATUS_STYLES.some((style) => style === value);
}

function builtInTheme(id: unknown): BuiltInTheme | undefined {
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
): BuiltInTheme | CustomInteractionTheme {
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
): InteractionAppearanceColors {
  const background = theme === 'light' ? palette.white : palette.black;
  const foreground = theme === 'light' ? palette.black : palette.white;
  const selectionColor = palette[INTERACTION_SEMANTIC_SLOTS.selection];
  const visualColor = palette[INTERACTION_SEMANTIC_SLOTS.visual];
  const selectionTintBackground = blend(selectionColor, background, 0.16);
  const visualTintBackground = blend(visualColor, background, 0.16);
  return {
    selectionMarker: selectionColor,
    visualMarker: visualColor,
    neutralStatusBackground: background,
    neutralStatusForeground: foreground,
    neutralStatusBorder: blend(foreground, background, 0.22),
    selectionTintBackground,
    selectionTintForeground: readableForeground(selectionTintBackground, foreground, background),
    selectionTintBorder: blend(selectionColor, background, 0.55),
    visualTintBackground,
    visualTintForeground: readableForeground(visualTintBackground, foreground, background),
    visualTintBorder: blend(visualColor, background, 0.55),
    shadow: theme === 'light' ? 'rgba(31,35,40,0.12)' : 'rgba(0,0,0,0.35)',
  };
}

export function interactionThemePreference(preferences: PreferenceReader): string {
  return preferences.get(INTERACTION_COLOR_PRESET_PREFERENCE_KEY, DEFAULT_INTERACTION_COLOR_PRESET);
}
function interactionMarkerWeightFromPreferences(
  preferences: PreferenceReader,
): InteractionMarkerWeight {
  const value = preferences.get(
    INTERACTION_MARKER_WEIGHT_PREFERENCE_KEY,
    DEFAULT_INTERACTION_MARKER_WEIGHT,
  );
  return value === 'compact' || value === 'strong' ? value : 'balanced';
}
const LEGACY_MARKER_WIDTH = { compact: 2, balanced: 3, strong: 4 };

function explicitMarkerWidth(preferences: PreferenceReader): number | undefined {
  const width = preferences.get(INTERACTION_MARKER_WIDTH_PREFERENCE_KEY, 0);
  if (isInteractionMarkerWidth(width)) return width;
}

/** Uses an explicit integer preference when valid, otherwise the legacy weight mapping. */
export function interactionMarkerWidthFromPreferences(preferences: PreferenceReader): number {
  return (
    explicitMarkerWidth(preferences) ??
    LEGACY_MARKER_WIDTH[interactionMarkerWeightFromPreferences(preferences)]
  );
}

function interactionStatusStyleFromPreferences(
  preferences: PreferenceReader,
): InteractionStatusStyle {
  const value = preferences.get(
    INTERACTION_STATUS_STYLE_PREFERENCE_KEY,
    DEFAULT_INTERACTION_STATUS_STYLE,
  );
  return isInteractionStatusStyle(value) ? value : DEFAULT_INTERACTION_STATUS_STYLE;
}

export function resolveInteractionAppearance(
  preferences: PreferenceReader,
  theme: ResolvedTheme,
  draft: CustomInteractionTheme | null = null,
): InteractionAppearance {
  return resolveAppearance(preferences, theme, draft ? decodeTheme(draft) : undefined);
}

function resolveAppearance(
  preferences: PreferenceReader,
  theme: ResolvedTheme,
  draft?: CustomInteractionTheme | null,
): InteractionAppearance {
  const palette =
    draft ??
    resolveInteractionTheme(interactionThemePreference(preferences), () =>
      // An invalid supplied draft falls back to a built-in, not a stored custom theme.
      draft === null
        ? EMPTY_CUSTOM_THEMES.themes
        : parseCustomInteractionThemes(
            preferences.get(INTERACTION_CUSTOM_THEMES_PREFERENCE_KEY, ''),
          ).themes,
    );
  const markerWeight = interactionMarkerWeightFromPreferences(preferences);
  return {
    theme,
    colorPreset: palette.id,
    markerWeight,
    statusStyle: interactionStatusStyleFromPreferences(preferences),
    colors: paletteColors(palette[theme], theme),
    marker: markerGeometry(explicitMarkerWidth(preferences) ?? LEGACY_MARKER_WIDTH[markerWeight]),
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
function sameAppearance(left: InteractionAppearance, right: InteractionAppearance): boolean {
  const a = left.colors;
  const b = right.colors;
  return (
    left.theme === right.theme &&
    left.colorPreset === right.colorPreset &&
    left.markerWeight === right.markerWeight &&
    left.statusStyle === right.statusStyle &&
    a.selectionMarker === b.selectionMarker &&
    a.visualMarker === b.visualMarker &&
    a.neutralStatusBackground === b.neutralStatusBackground &&
    a.neutralStatusForeground === b.neutralStatusForeground &&
    left.marker.width === right.marker.width
  );
}

/** Resolves and observes Main-only interaction appearance for one Zotero window. */
export class InteractionAppearanceManager {
  readonly #preferences: ObservablePreferenceReader;
  readonly #theme: InteractionAppearanceThemeSource;
  readonly #listeners = new Set<(appearance: InteractionAppearance) => void>();
  readonly #cleanups: Array<() => void> = [];
  #appearance: InteractionAppearance;
  #disposed = false;
  #draft: CustomInteractionTheme | null = null;

  constructor(preferences: ObservablePreferenceReader, theme: InteractionAppearanceThemeSource) {
    this.#preferences = preferences;
    this.#theme = theme;
    this.#appearance = resolveInteractionAppearance(preferences, theme.theme);
    for (const key of [
      INTERACTION_COLOR_PRESET_PREFERENCE_KEY,
      INTERACTION_MARKER_WEIGHT_PREFERENCE_KEY,
      INTERACTION_MARKER_WIDTH_PREFERENCE_KEY,
      INTERACTION_STATUS_STYLE_PREFERENCE_KEY,
      INTERACTION_CUSTOM_THEMES_PREFERENCE_KEY,
    ]) {
      try {
        this.#cleanups.push(preferences.observe(key, () => this.refresh()));
      } catch {}
    }
    this.#cleanups.push(theme.observe(() => this.refresh()));
  }
  get appearance(): InteractionAppearance {
    return this.#appearance;
  }

  observe(listener: (appearance: InteractionAppearance) => void): () => void {
    if (this.#disposed) return () => undefined;
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  /** Previews one validated theme in this Main session without writing preferences. */
  setDraft(draft: CustomInteractionTheme | null): void {
    if (this.#disposed) return;
    if (draft === null && !this.#draft) return;
    const validated = draft && decodeTheme(draft);
    if (draft && !validated) throw new Error('Invalid interaction appearance draft');
    this.#draft = validated;
    this.refresh();
  }

  clearDraft(): void {
    this.setDraft(null);
  }

  refresh(): void {
    if (this.#disposed) return;
    const next = resolveAppearance(this.#preferences, this.#theme.theme, this.#draft ?? undefined);
    if (sameAppearance(next, this.#appearance)) return;
    this.#appearance = next;
    for (const listener of this.#listeners) {
      if (this.#appearance !== next || this.#disposed) break;
      try {
        listener(next);
      } catch {}
    }
  }

  dispose(): void {
    if (this.#disposed) return;
    this.#disposed = true;
    this.#draft = null;
    for (const cleanup of this.#cleanups.splice(0)) {
      try {
        cleanup();
      } catch {}
    }
    this.#listeners.clear();
  }
}
