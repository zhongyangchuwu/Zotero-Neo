import type { AppearancePageCommand, AppearancePageModel } from './settings-appearance-model';
import type { KeybindingsPageCommand, KeybindingsPageModel } from './settings-keybindings-model';
import type { SettingsLanguage } from './settings-i18n';
import type { SettingsFormCommand, SettingsFormModel } from './settings-form-model';

export type SettingsSection =
  | 'Appearance'
  | 'Interaction'
  | 'Reader'
  | 'Keybindings'
  | 'Modules'
  | 'Advanced';
interface SettingsPages {
  appearance: { model: AppearancePageModel; command: AppearancePageCommand };
  keybindings: { model: KeybindingsPageModel; command: KeybindingsPageCommand };
  form: { model: SettingsFormModel; command: SettingsFormCommand };
}
export type SettingsPageKind = keyof SettingsPages;
export type SettingsPagePresentation<K extends SettingsPageKind = SettingsPageKind> = {
  [P in K]: { readonly kind: P; readonly model: SettingsPages[P]['model'] };
}[K];
export type SettingsPageCommand<K extends SettingsPageKind = SettingsPageKind> = {
  [P in K]: { readonly type: P; readonly command: SettingsPages[P]['command'] };
}[K];
export interface SettingsReactModel {
  readonly generation: number;
  readonly language: SettingsLanguage;
  readonly title: string;
  readonly closeLabel: string;
  readonly navigationLabel: string;
  readonly helpLabel: string;
  readonly transfer: {
    readonly exportLabel: string;
    readonly importLabel: string;
    readonly busy: boolean;
    readonly status: string;
  };
  readonly section: SettingsSection;
  readonly sections: readonly { readonly id: SettingsSection; readonly label: string }[];
  readonly page: SettingsPagePresentation;
}
export type SettingsReactCommand = { readonly generation: number } & (
  | { readonly type: 'close' }
  | { readonly type: 'help' }
  | { readonly type: 'export-json' | 'import-json' }
  | { readonly type: 'section'; readonly section: SettingsSection }
  | SettingsPageCommand
);
