import type { PreferenceStore } from '../core/preference-store';
import {
  READER_DEFAULT_HIGHLIGHT_COLOR_PREFERENCE_KEY,
  READER_MARKS_PERSIST_PREFERENCE_KEY,
  READER_SCROLL_MODE_PREFERENCE_KEY,
  READER_SCROLL_NUMBER_SPECS,
  READER_SCROLL_STOP_ON_RELEASE_PREFERENCE_KEY,
  READER_VISUAL_MODE_ENABLED_PREFERENCE_KEY,
  normalizeReaderScrollNumber,
  readerDefaultHighlightColor,
  readerMarksPersist,
  readerModeEnabled,
  readerScrollConfig,
  type PreferencePresenceReader,
} from '../core/preferences';
import { settingsText, type SettingsLanguage } from './settings-i18n';
import type { ReaderPageCommand, ReaderPageModel } from './settings-reader-model';

/** Owns Reader preferences for one open Settings page. */
export class SettingsReader {
  readonly #preferences: PreferenceStore & PreferencePresenceReader;
  readonly #language: SettingsLanguage;
  readonly #changed: () => void;
  readonly #cleanups: Array<() => void> = [];
  #disposed = false;
  #status = '';

  constructor(
    preferences: PreferenceStore & PreferencePresenceReader,
    language: SettingsLanguage,
    changed: () => void,
  ) {
    this.#preferences = preferences;
    this.#language = language;
    this.#changed = changed;
    const keys = [
      READER_VISUAL_MODE_ENABLED_PREFERENCE_KEY,
      READER_MARKS_PERSIST_PREFERENCE_KEY,
      READER_DEFAULT_HIGHLIGHT_COLOR_PREFERENCE_KEY,
      READER_SCROLL_MODE_PREFERENCE_KEY,
      READER_SCROLL_STOP_ON_RELEASE_PREFERENCE_KEY,
      ...Object.values(READER_SCROLL_NUMBER_SPECS).map((spec) => spec.key),
    ];
    for (const key of keys) {
      this.#cleanups.push(
        preferences.observe(key, () => {
          if (this.#disposed) return;
          this.#status = '';
          this.#changed();
        }),
      );
    }
  }

  model(): ReaderPageModel {
    const s = (message: Parameters<typeof settingsText>[1]): string =>
      settingsText(this.#language, message);
    return {
      labels: {
        title: s('Reader'),
        description:
          this.#language === 'zh-CN'
            ? '阅读器设置会在修改时保存。'
            : 'Reader preferences are saved as you change them.',
        input: s('Reader input'),
        visual: s('Text Select mode'),
        visualHint:
          this.#language === 'zh-CN'
            ? '按 v 或用鼠标选中文字后，可用 Neo 的选区快捷键。'
            : 'Press v or select text with the mouse to use Neo’s selection shortcuts.',
        scrolling: s('Scrolling'),
        scrollingHint:
          this.#language === 'zh-CN'
            ? '选择 j、k、zh 和 zl 在阅读器中的滚动方式。'
            : 'Choose how j, k, zh, and zl scroll in the reader.',
        mode: s('Scrolling mode'),
        modes: { step: s('Step'), follow: s('Constant'), trapezoid: s('Accelerating') },
        numbers: {
          scrollStep: s('Scroll step (px)'),
          followSpeed: s('Scroll speed (px/s)'),
          initialSpeed: s('Initial speed (px/s)'),
          maxSpeed: s('Max speed (px/s)'),
          acceleration: s('Acceleration (px/s²)'),
          deceleration: s('Deceleration (px/s²)'),
        },
        stop:
          this.#language === 'zh-CN' ? '松开按键时立即停止' : 'Stop as soon as the key is released',
        stopHint:
          this.#language === 'zh-CN'
            ? '关闭后，加速滚动会在松开按键后减速。'
            : 'Otherwise, accelerating scrolling slows down after release.',
        marks: s('Marks'),
        persist: this.#language === 'zh-CN' ? '保存位置标记' : 'Save marks',
        persistHint:
          this.#language === 'zh-CN'
            ? '重启 Zotero 后仍可跳回保存的位置。'
            : 'Return to marked positions after restarting Zotero.',
        annotations: s('Annotations'),
        annotationsHint:
          this.#language === 'zh-CN'
            ? '为选中文字添加下划线或创建笔记时，未指定颜色则使用此颜色。'
            : 'Used when underlining selected text or adding a note without choosing a color.',
        color: s('Default color'),
        colors: {
          yellow: s('Yellow'),
          red: s('Red'),
          green: s('Green'),
          blue: s('Blue'),
          purple: s('Purple'),
        },
        on: s('On'),
        off: s('Off'),
      },
      visual: readerModeEnabled(this.#preferences, 'visual'),
      marks: readerMarksPersist(this.#preferences),
      color: readerDefaultHighlightColor(this.#preferences),
      scroll: readerScrollConfig(this.#preferences),
      status: this.#status,
    };
  }

  dispatch(command: ReaderPageCommand): void {
    if (this.#disposed || !command || typeof command !== 'object') return;
    let key: string;
    let value: string | number | boolean;
    switch (command.type) {
      case 'visual':
      case 'marks':
      case 'stop':
        if (typeof command.value !== 'boolean') return;
        key = {
          visual: READER_VISUAL_MODE_ENABLED_PREFERENCE_KEY,
          marks: READER_MARKS_PERSIST_PREFERENCE_KEY,
          stop: READER_SCROLL_STOP_ON_RELEASE_PREFERENCE_KEY,
        }[command.type];
        value = command.value;
        break;
      case 'mode':
        if (!['step', 'follow', 'trapezoid'].includes(command.value)) return;
        key = READER_SCROLL_MODE_PREFERENCE_KEY;
        value = command.value;
        break;
      case 'color':
        if (!['yellow', 'red', 'green', 'blue', 'purple'].includes(command.value)) return;
        key = READER_DEFAULT_HIGHLIGHT_COLOR_PREFERENCE_KEY;
        value = command.value;
        break;
      case 'number':
        if (
          !Object.hasOwn(READER_SCROLL_NUMBER_SPECS, command.setting) ||
          typeof command.value !== 'string'
        )
          return;
        key = READER_SCROLL_NUMBER_SPECS[command.setting].key;
        value = normalizeReaderScrollNumber(command.setting, Number.parseInt(command.value, 10));
        break;
      default:
        return;
    }
    try {
      this.#preferences.set(key, value);
      this.#status = '';
    } catch {
      this.#status = settingsText(this.#language, 'Could not update Reader settings.');
    }
    this.#changed();
  }

  dispose(): void {
    if (this.#disposed) return;
    this.#disposed = true;
    for (const cleanup of this.#cleanups.splice(0)) cleanup();
  }
}
