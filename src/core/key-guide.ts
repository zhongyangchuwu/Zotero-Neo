export type KeyGuideLanguage = 'en' | 'zh-CN';

export function keyGuideLanguage(
  configured: '' | KeyGuideLanguage,
  hostLocale: string,
): KeyGuideLanguage {
  if (configured !== '') return configured;
  return /^zh/i.test(hostLocale) ? 'zh-CN' : 'en';
}

/** Presentation and timing settings; namespace labels live in the keymap. */
export const KEY_GUIDE_CONFIG = {
  defaultDelayMs: 200,
  maxDelayMs: 1_000,
  idleTimeoutMs: 5_000,
  defaultFontSizePx: 15,
  minFontSizePx: 12,
  maxFontSizePx: 24,
} as const;
