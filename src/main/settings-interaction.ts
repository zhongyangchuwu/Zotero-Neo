import type { MainWindow } from '../core/contracts';
import {
  MAIN_STARTUP_FOCUS_PREFERENCE_KEY,
  PICKER_MOUSE_ENABLED_PREFERENCE_KEY,
  mainStartupFocus,
  pickerMouseEnabled,
} from '../core/preferences';
import type { PreferenceStore } from '../core/preference-store';
import { settingsText, type SettingsLanguage } from './settings-i18n';
import { setting, SettingsFormPage } from './settings-form';

/** Owns the Interaction preferences for one open Settings page. */
export class SettingsInteraction extends SettingsFormPage<PreferenceStore> {
  constructor(
    _window: MainWindow,
    preferences: PreferenceStore,
    language: SettingsLanguage,
    changed: () => void,
  ) {
    const zh = language === 'zh-CN';
    super(
      preferences,
      {
        title: settingsText(language, 'Interaction'),
        description: settingsText(language, 'Changes are saved immediately.'),
        groups: [
          {
            id: 'main-window',
            title: settingsText(language, 'Main window'),
            fields: [
              setting(
                MAIN_STARTUP_FOCUS_PREFERENCE_KEY,
                {
                  id: 'mainStartupFocus',
                  label: settingsText(language, 'Startup focus'),
                  description: settingsText(
                    language,
                    'Applies the next time Zotero starts in the library.',
                  ),
                  kind: 'choice',
                  options: [
                    { value: 'items', label: settingsText(language, 'Item list') },
                    { value: 'quickSearch', label: settingsText(language, 'Zotero Quick Search') },
                  ],
                },
                mainStartupFocus,
              ),
            ],
          },
          {
            id: 'picker',
            title: settingsText(language, 'Picker'),
            description: zh
              ? '适用于条目、分类、标签、标签页和笔记等选择器。'
              : 'Applies to pickers for items, collections, tags, tabs, and notes.',
            fields: [
              setting(
                PICKER_MOUSE_ENABLED_PREFERENCE_KEY,
                {
                  id: 'pickerMouseEnabled',
                  label: zh ? '使用鼠标选择和确认' : 'Select and confirm with the mouse',
                  description: zh
                    ? '点击选择一行，双击确认。'
                    : 'Click to select a row and double-click to confirm.',
                  kind: 'boolean',
                },
                pickerMouseEnabled,
              ),
            ],
          },
        ],
      },
      () => preferences,
      settingsText(language, 'Could not update Interaction settings.'),
      changed,
    );
  }
}
