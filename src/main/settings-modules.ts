import type { MainWindow } from '../core/contracts';
import type { PreferenceStore } from '../core/preference-store';
import type { BuiltinModuleRuntime } from '../core/module-runtime';
import {
  modulePreferenceKey,
  type BuiltinModuleId,
  type OptionalModuleId,
} from '../core/module-catalog';
import { OPTIONAL_MODULES } from '../modules';
import { setting, settingsAction, SettingsFormPage } from './settings-form';
import { settingsText, type SettingsLanguage } from './settings-i18n';

const MODULE_DESCRIPTIONS: Record<OptionalModuleId, { en: string; 'zh-CN': string }> = {
  'reader-hints': {
    en: 'Use keyboard hints to open links and copy content in the reader.',
    'zh-CN': '在阅读器中使用键盘提示打开链接和复制内容。',
  },
  extensions: {
    en: 'Manage Zotero plugins from Neo.',
    'zh-CN': '在 Neo 中管理 Zotero 插件。',
  },
};

type ModuleStates = readonly {
  readonly id: BuiltinModuleId;
  readonly requested: boolean;
  readonly pendingRestart: boolean;
  readonly status: string;
}[];

/** Saves feature requests immediately while retaining startup-applied state. */
export class SettingsModules extends SettingsFormPage<ModuleStates> {
  constructor(
    window: MainWindow,
    preferences: PreferenceStore,
    modules: BuiltinModuleRuntime,
    language: SettingsLanguage,
    changed: () => void,
  ) {
    const zh = language === 'zh-CN';
    super(
      preferences,
      {
        title: settingsText(language, 'Optional enhancements'),
        notice: (states) =>
          states.some(({ pendingRestart }) => pendingRestart)
            ? settingsText(language, 'Restart Zotero to apply these changes')
            : undefined,
        groups: [
          {
            id: 'module-actions',
            title: zh ? '启用与停用' : 'Turn features on or off',
            fields: [
              settingsAction(
                {
                  kind: 'action',
                  id: 'modules.restore',
                  label: zh ? '恢复功能默认值' : 'Restore feature defaults',
                  description: zh
                    ? '只重置本页的功能开关，立即保存。'
                    : 'Resets only the feature switches on this page and saves immediately.',
                },
                () => {
                  let failed = false;
                  for (const { id } of OPTIONAL_MODULES) {
                    try {
                      preferences.clear(modulePreferenceKey(id));
                    } catch {
                      failed = true;
                    }
                  }
                  if (failed)
                    return settingsText(
                      language,
                      'Could not restore module requests. Some requests may already be restored.',
                    );
                },
              ),
            ],
          },
          ...OPTIONAL_MODULES.map(({ id, names }) => {
            const name = names[language];
            const state = (states: ModuleStates) => states.find((entry) => entry.id === id);
            return {
              id: `module.${id}`,
              title: name,
              description: MODULE_DESCRIPTIONS[id][language],
              fields: [
                setting(
                  modulePreferenceKey(id),
                  {
                    kind: 'boolean',
                    id: `modules.request.${id}`,
                    label: zh ? `启用${name}` : `Enable ${name}`,
                  },
                  (states: ModuleStates) => state(states)?.requested ?? modules.requested()[id],
                  {
                    note: (states) =>
                      state(states)?.status === 'failed'
                        ? settingsText(language, 'This feature could not start in this window.')
                        : undefined,
                  },
                ),
              ],
            };
          }),
        ],
      },
      () => modules.inspect(window),
      settingsText(language, 'Could not save this setting. Values will be read back.'),
      changed,
      (listener) => modules.subscribe(listener),
    );
  }
}
