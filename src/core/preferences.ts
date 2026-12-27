import { KEY_GUIDE_CONFIG, keyGuideLanguage, type KeyGuideLanguage } from './key-guide';

export const PREFERENCE_PREFIX = 'extensions.zotero-neo' as const;
export const BINDING_SCHEMA_VERSION = 23;
export const BINDING_VERSION_KEY = 'bindings.schemaVersion';
export const BINDINGS_PREFERENCE_KEY = 'bindings' as const;
export const LEADER_PREFERENCE_KEY = 'bindings.leader' as const;
export const COMMAND_BINDINGS_PREFERENCE_KEY = 'commands.bindings' as const;
export const DEFAULT_LEADER = '<Space>' as const;
export const LANGUAGE_PREFERENCE_KEY = 'language' as const;
export const TAG_SEPARATOR_PREFERENCE_KEY = 'tags.separator' as const;
export const DEFAULT_TAG_SEPARATOR = '/' as const;

export const NEO_LANGUAGES = ['', 'en', 'zh-CN'] as const;
export type NeoLanguagePreference = (typeof NEO_LANGUAGES)[number];

export function configuredNeoLanguage(preferences: PreferenceReader): NeoLanguagePreference {
  const value = preferences.get(LANGUAGE_PREFERENCE_KEY, '');
  return NEO_LANGUAGES.find((language) => language === value) ?? '';
}

export function neoCommandLanguage(
  preferences: PreferenceReader,
  hostLocale: string,
): KeyGuideLanguage {
  return keyGuideLanguage(configuredNeoLanguage(preferences), hostLocale);
}

export function tagSeparatorFromPreferences(preferences: PreferenceReader): string {
  return preferences.get(TAG_SEPARATOR_PREFERENCE_KEY, DEFAULT_TAG_SEPARATOR);
}

export const PICKER_MOUSE_ENABLED_PREFERENCE_KEY = 'picker.mouse.enabled' as const;

export function pickerMouseEnabled(preferences: PreferenceReader): boolean {
  return preferences.get(PICKER_MOUSE_ENABLED_PREFERENCE_KEY, true);
}

export const MAIN_STARTUP_FOCUS_PREFERENCE_KEY = 'main.startupFocus' as const;
export const MAIN_STARTUP_FOCUS_VALUES = ['items', 'quickSearch'] as const;
export type MainStartupFocus = (typeof MAIN_STARTUP_FOCUS_VALUES)[number];

export function isMainStartupFocus(value: unknown): value is MainStartupFocus {
  return MAIN_STARTUP_FOCUS_VALUES.some((target) => target === value);
}

export function mainStartupFocus(preferences: PreferenceReader): MainStartupFocus {
  const value = preferences.get(MAIN_STARTUP_FOCUS_PREFERENCE_KEY, 'items');
  return isMainStartupFocus(value) ? value : 'items';
}

export const SCROLL_MODES = ['step', 'follow', 'trapezoid'] as const;
export const HIGHLIGHT_COLORS = ['yellow', 'red', 'green', 'blue', 'purple'] as const;
export type ScrollMode = (typeof SCROLL_MODES)[number];
export type HighlightColorName = (typeof HIGHLIGHT_COLORS)[number];

export const READER_VISUAL_MODE_ENABLED_PREFERENCE_KEY = 'mode.visual.enabled' as const;
export const READER_MARKS_PERSIST_PREFERENCE_KEY = 'marks.persist' as const;
export const READER_DEFAULT_HIGHLIGHT_COLOR_PREFERENCE_KEY = 'defaultHighlightColor' as const;
export const READER_SCROLL_MODE_PREFERENCE_KEY = 'scroll.mode' as const;
export const READER_SCROLL_STOP_ON_RELEASE_PREFERENCE_KEY = 'smoothScroll.stopOnRelease' as const;

const LEGACY_SMOOTH_SCROLL_PREFERENCE_KEY = 'smoothScroll' as const;

export const READER_SCROLL_NUMBER_SPECS = {
  scrollStep: { key: 'scrollStep', defaultValue: 60, minimum: 10, maximum: 500, step: 10 },
  followSpeed: {
    key: 'smoothScroll.followSpeed',
    defaultValue: 2_000,
    minimum: 100,
    maximum: 6_000,
    step: 50,
  },
  initialSpeed: {
    key: 'smoothScroll.initialSpeed',
    defaultValue: 2_000,
    minimum: 50,
    maximum: 2_000,
    step: 10,
  },
  maxSpeed: {
    key: 'smoothScroll.maxSpeed',
    defaultValue: 2_000,
    minimum: 100,
    maximum: 6_000,
    step: 50,
  },
  acceleration: {
    key: 'smoothScroll.acceleration',
    defaultValue: 2_600,
    minimum: 100,
    maximum: 10_000,
    step: 100,
  },
  deceleration: {
    key: 'smoothScroll.deceleration',
    defaultValue: 4_200,
    minimum: 100,
    maximum: 12_000,
    step: 100,
  },
} as const;

export type ReaderScrollNumberSetting = keyof typeof READER_SCROLL_NUMBER_SPECS;

export type ReaderScrollConfig = Readonly<Record<ReaderScrollNumberSetting, number>> & {
  readonly mode: ScrollMode;
  readonly stopOnRelease: boolean;
};

export function readerVisualEnabled(preferences: PreferenceReader): boolean {
  return preferences.get(READER_VISUAL_MODE_ENABLED_PREFERENCE_KEY, true);
}

export function readerMarksPersist(preferences: PreferenceReader): boolean {
  return preferences.get(READER_MARKS_PERSIST_PREFERENCE_KEY, false);
}

export function readerDefaultHighlightColor(preferences: PreferenceReader): HighlightColorName {
  const configured = preferences.get(READER_DEFAULT_HIGHLIGHT_COLOR_PREFERENCE_KEY, 'yellow');
  return HIGHLIGHT_COLORS.find((name) => name === configured) ?? 'yellow';
}

export function normalizeNumberPreference(
  spec: { readonly defaultValue: number; readonly minimum: number; readonly maximum: number },
  value: number,
): number {
  const finite = Number.isFinite(value) ? value : spec.defaultValue;
  return Math.max(spec.minimum, Math.min(spec.maximum, finite));
}

export function readerScrollNumber(
  preferences: PreferenceReader,
  setting: ReaderScrollNumberSetting,
): number {
  const spec = READER_SCROLL_NUMBER_SPECS[setting];
  return normalizeNumberPreference(spec, preferences.get(spec.key, spec.defaultValue));
}

export const KEY_GUIDE_ENABLED_PREFERENCE_KEY = 'keyGuide.enabled' as const;
export const KEY_GUIDE_DELAY_PREFERENCE_KEY = 'keyGuide.delayMs' as const;
export const KEY_GUIDE_FONT_SIZE_PREFERENCE_KEY = 'keyGuide.fontSizePx' as const;

export const KEY_GUIDE_NUMBER_SPECS = {
  delayMs: {
    key: KEY_GUIDE_DELAY_PREFERENCE_KEY,
    defaultValue: KEY_GUIDE_CONFIG.defaultDelayMs,
    minimum: 0,
    maximum: KEY_GUIDE_CONFIG.maxDelayMs,
  },
  fontSizePx: {
    key: KEY_GUIDE_FONT_SIZE_PREFERENCE_KEY,
    defaultValue: KEY_GUIDE_CONFIG.defaultFontSizePx,
    minimum: KEY_GUIDE_CONFIG.minFontSizePx,
    maximum: KEY_GUIDE_CONFIG.maxFontSizePx,
  },
} as const;

type KeyGuideNumberSetting = keyof typeof KEY_GUIDE_NUMBER_SPECS;

interface KeyGuideConfig {
  readonly enabled: boolean;
  readonly delayMs: number;
  readonly fontSizePx: number;
}

export function normalizeKeyGuideNumber(setting: KeyGuideNumberSetting, value: number): number {
  return normalizeNumberPreference(
    KEY_GUIDE_NUMBER_SPECS[setting],
    typeof value === 'number' ? Math.trunc(value) : value,
  );
}

function keyGuideNumber(preferences: PreferenceReader, setting: KeyGuideNumberSetting): number {
  const spec = KEY_GUIDE_NUMBER_SPECS[setting];
  return normalizeKeyGuideNumber(setting, preferences.get(spec.key, spec.defaultValue));
}

export function keyGuideConfig(preferences: PreferenceReader): KeyGuideConfig {
  return {
    enabled: preferences.get(KEY_GUIDE_ENABLED_PREFERENCE_KEY, true),
    delayMs: keyGuideNumber(preferences, 'delayMs'),
    fontSizePx: keyGuideNumber(preferences, 'fontSizePx'),
  };
}

export interface PreferenceReader {
  get(key: string, fallback: boolean): boolean;
  get(key: string, fallback: number): number;
  get(key: string, fallback: string): string;
}

export interface PreferencePresenceReader extends PreferenceReader {
  has(key: string): boolean;
}

export interface PreferenceWriter extends PreferenceReader {
  set(key: string, value: boolean | number | string): void;
  clear(key: string): void;
}

/** Before binding migration: preserve legacy defaults and identify the first start of a new profile. */
export function migrateInteractionPreferences(
  preferences: PreferenceWriter & PreferencePresenceReader,
): boolean {
  if (preferences.get('interaction.defaultsVersion', 0) >= 1) return false;
  const existingInstall =
    preferences.has(BINDING_VERSION_KEY) || preferences.has(BINDINGS_PREFERENCE_KEY);
  if (!preferences.has(PICKER_MOUSE_ENABLED_PREFERENCE_KEY)) {
    preferences.set(PICKER_MOUSE_ENABLED_PREFERENCE_KEY, !existingInstall);
  }
  preferences.set('interaction.defaultsVersion', 1);
  return !existingInstall;
}

function legacyScrollMode(preferences: PreferencePresenceReader): ScrollMode | undefined {
  if (!preferences.has(LEGACY_SMOOTH_SCROLL_PREFERENCE_KEY)) return;
  return preferences.get(LEGACY_SMOOTH_SCROLL_PREFERENCE_KEY, true) ? 'trapezoid' : 'step';
}

function configuredScrollMode(preferences: PreferenceReader): ScrollMode | undefined {
  const value = preferences.get(READER_SCROLL_MODE_PREFERENCE_KEY, '');
  for (const mode of SCROLL_MODES) if (mode === value) return mode;
}

export function scrollModeFromPreferences(preferences: PreferencePresenceReader): ScrollMode {
  return configuredScrollMode(preferences) ?? legacyScrollMode(preferences) ?? 'follow';
}

/** Migrates retired Reader preferences before runtime consumers read canonical values. */
export function migrateReaderPreferences(
  preferences: PreferenceWriter & PreferencePresenceReader,
): void {
  if (configuredScrollMode(preferences)) return;
  const mode = legacyScrollMode(preferences);
  if (mode) preferences.set(READER_SCROLL_MODE_PREFERENCE_KEY, mode);
}

export function readerScrollConfig(preferences: PreferencePresenceReader): ReaderScrollConfig {
  const initialSpeed = readerScrollNumber(preferences, 'initialSpeed');
  return {
    mode: scrollModeFromPreferences(preferences),
    followSpeed: readerScrollNumber(preferences, 'followSpeed'),
    initialSpeed,
    maxSpeed: Math.max(initialSpeed, readerScrollNumber(preferences, 'maxSpeed')),
    acceleration: readerScrollNumber(preferences, 'acceleration'),
    deceleration: readerScrollNumber(preferences, 'deceleration'),
    stopOnRelease: preferences.get(READER_SCROLL_STOP_ON_RELEASE_PREFERENCE_KEY, false),
    scrollStep: readerScrollNumber(preferences, 'scrollStep'),
  };
}

export function readerScrollStep(preferences: PreferenceReader): number {
  return readerScrollNumber(preferences, 'scrollStep');
}
