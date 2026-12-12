import type { MainWindow } from '../core/contracts';
import type { PreferenceStore } from '../core/preference-store';
import {
  LANGUAGE_PREFERENCE_KEY,
  TAG_SEPARATOR_PREFERENCE_KEY,
  configuredNeoLanguage,
  tagSeparatorFromPreferences,
} from '../core/preferences';
import { settingsText, type SettingsLanguage } from './settings-i18n';
import { setting, SettingsFormPage } from './settings-form';

/** Final low-frequency settings that do not belong to a surface-specific page. */
export class SettingsAdvanced extends SettingsFormPage<PreferenceStore> {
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
        title: settingsText(language, 'Advanced'),
        groups: [
          {
            id: 'language',
            title: zh ? '界面语言' : 'Interface language',
            description: zh
              ? '更改 Neo 设置、前缀指南、命令面板和快捷键中的命令名称。选择“跟随 Zotero”使用 Zotero 的语言。'
              : 'Changes Neo Settings and command labels in the Prefix Guide, Command Palette, and Keybindings. Follow Zotero uses Zotero’s language.',
            fields: [
              setting(
                LANGUAGE_PREFERENCE_KEY,
                {
                  id: 'language',
                  label: settingsText(language, 'Language'),
                  description: zh ? '更改立即生效。' : 'Changes take effect immediately.',
                  kind: 'choice',
                  options: [
                    { value: '', label: settingsText(language, 'Follow Zotero') },
                    { value: 'en', label: settingsText(language, 'English') },
                    { value: 'zh-CN', label: settingsText(language, '中文') },
                  ],
                },
                configuredNeoLanguage,
                { observe: false }, // The workspace owns language changes for all pages.
              ),
            ],
          },
          {
            id: 'tag-namespaces',
            title: zh ? '标签层级' : 'Tag hierarchy',
            description: zh
              ? '在标签选择器中按分隔符显示标签层级，不会修改 Zotero 中保存的标签。'
              : 'Show tags as a hierarchy in tag pickers without changing the tags saved in Zotero.',
            fields: [
              setting(
                TAG_SEPARATOR_PREFERENCE_KEY,
                {
                  id: 'tagSeparator',
                  label: zh ? '层级分隔符' : 'Hierarchy separator',
                  description: zh
                    ? '默认为 /。留空可按完整标签名称匹配。修改后生效。'
                    : 'The default is /. Leave empty to match full tag names without a hierarchy. Applies when changed.',
                  kind: 'text',
                },
                tagSeparatorFromPreferences,
              ),
            ],
          },
        ],
      },
      () => preferences,
      settingsText(language, 'Could not update Advanced settings.'),
      changed,
    );
  }
}
