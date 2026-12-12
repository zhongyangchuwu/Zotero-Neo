import type { PreferenceStore } from '../core/preference-store';
import {
  HIGHLIGHT_COLORS,
  SCROLL_MODES,
  READER_DEFAULT_HIGHLIGHT_COLOR_PREFERENCE_KEY,
  READER_MARKS_PERSIST_PREFERENCE_KEY,
  READER_SCROLL_MODE_PREFERENCE_KEY,
  READER_SCROLL_NUMBER_SPECS,
  READER_SCROLL_STOP_ON_RELEASE_PREFERENCE_KEY,
  READER_VISUAL_MODE_ENABLED_PREFERENCE_KEY,
  normalizeReaderScrollNumber,
  readerDefaultHighlightColor,
  readerMarksPersist,
  readerVisualEnabled,
  readerScrollConfig,
  type PreferencePresenceReader,
  type ReaderScrollConfig,
  type ReaderScrollNumberSetting,
  type ScrollMode,
} from '../core/preferences';
import { settingsText, type SettingsLanguage, type SettingsMessage } from './settings-i18n';
import { setting, SettingsFormPage } from './settings-form';

const SCROLL_NUMBERS = [
  ['scrollStep', 'step', 'Scroll step (px)'],
  ['followSpeed', 'follow', 'Scroll speed (px/s)'],
  ['initialSpeed', 'trapezoid', 'Initial speed (px/s)'],
  ['maxSpeed', 'trapezoid', 'Max speed (px/s)'],
  ['acceleration', 'trapezoid', 'Acceleration (px/s²)'],
  ['deceleration', 'trapezoid', 'Deceleration (px/s²)'],
] as const satisfies readonly (readonly [ReaderScrollNumberSetting, ScrollMode, SettingsMessage])[];
const MODE_LABELS = { step: 'Step', follow: 'Constant', trapezoid: 'Accelerating' } as const;
const COLOR_LABELS = {
  yellow: 'Yellow',
  red: 'Red',
  green: 'Green',
  blue: 'Blue',
  purple: 'Purple',
} as const;

/** Owns Reader preferences for one open Settings page. */
export class SettingsReader extends SettingsFormPage<ReaderScrollConfig> {
  constructor(
    preferences: PreferenceStore & PreferencePresenceReader,
    language: SettingsLanguage,
    changed: () => void,
  ) {
    const s = (message: SettingsMessage) => settingsText(language, message);
    const zh = language === 'zh-CN';
    super(
      preferences,
      {
        title: s('Reader'),
        description: zh
          ? '阅读器设置会在修改时保存。'
          : 'Reader preferences are saved as you change them.',
        reader: { on: s('On'), off: s('Off') },
        groups: [
          {
            id: 'input',
            title: s('Reader input'),
            fields: [
              setting(
                READER_VISUAL_MODE_ENABLED_PREFERENCE_KEY,
                {
                  kind: 'boolean',
                  id: 'visual',
                  label: s('Text Select mode'),
                  description: zh
                    ? '按 v 或用鼠标选中文字后，可用 Neo 的选区快捷键。'
                    : 'Press v or select text with the mouse to use Neo’s selection shortcuts.',
                },
                () => readerVisualEnabled(preferences),
              ),
            ],
          },
          {
            id: 'scrolling',
            title: s('Scrolling'),
            description: zh
              ? '选择 j、k、zh 和 zl 在阅读器中的滚动方式。'
              : 'Choose how j, k, zh, and zl scroll in the reader.',
            fields: [
              setting(
                READER_SCROLL_MODE_PREFERENCE_KEY,
                {
                  kind: 'choice',
                  id: 'mode',
                  label: s('Scrolling mode'),
                  options: SCROLL_MODES.map((value) => ({ value, label: s(MODE_LABELS[value]) })),
                },
                (scroll: ReaderScrollConfig) => scroll.mode,
              ),
              ...SCROLL_NUMBERS.map(([id, mode, label]) => {
                const { key, minimum, maximum, step } = READER_SCROLL_NUMBER_SPECS[id];
                return setting(
                  key,
                  { kind: 'number', id, label: s(label), minimum, maximum, step },
                  (scroll: ReaderScrollConfig) => scroll[id],
                  {
                    visible: (scroll) => scroll.mode === mode,
                    normalize: (value) => normalizeReaderScrollNumber(id, value),
                  },
                );
              }),
              setting(
                READER_SCROLL_STOP_ON_RELEASE_PREFERENCE_KEY,
                {
                  kind: 'boolean',
                  id: 'stop',
                  label: zh ? '松开按键时立即停止' : 'Stop as soon as the key is released',
                  description: zh
                    ? '关闭后，加速滚动会在松开按键后减速。'
                    : 'Otherwise, accelerating scrolling slows down after release.',
                },
                (scroll: ReaderScrollConfig) => scroll.stopOnRelease,
                { visible: (scroll) => scroll.mode === 'trapezoid' },
              ),
            ],
          },
          {
            id: 'marks',
            title: s('Marks'),
            fields: [
              setting(
                READER_MARKS_PERSIST_PREFERENCE_KEY,
                {
                  kind: 'boolean',
                  id: 'marks',
                  label: zh ? '保存位置标记' : 'Save marks',
                  description: zh
                    ? '重启 Zotero 后仍可跳回保存的位置。'
                    : 'Return to marked positions after restarting Zotero.',
                },
                () => readerMarksPersist(preferences),
              ),
            ],
          },
          {
            id: 'annotations',
            title: s('Annotations'),
            description: zh
              ? '为选中文字添加下划线或创建笔记时，未指定颜色则使用此颜色。'
              : 'Used when underlining selected text or adding a note without choosing a color.',
            fields: [
              setting(
                READER_DEFAULT_HIGHLIGHT_COLOR_PREFERENCE_KEY,
                {
                  kind: 'choice',
                  id: 'color',
                  label: s('Default color'),
                  options: HIGHLIGHT_COLORS.map((value) => ({
                    value,
                    label: s(COLOR_LABELS[value]),
                  })),
                },
                () => readerDefaultHighlightColor(preferences),
              ),
            ],
          },
        ],
      },
      () => readerScrollConfig(preferences),
      s('Could not update Reader settings.'),
      changed,
    );
  }
}
