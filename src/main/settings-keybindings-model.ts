import type { BindingEditTarget } from '../input/binding-editor';
import type { BindingContext, KeyToken } from '../core/binding-types';
import type { ActionId } from '../core/actions';
import type {
  ActionGroup,
  NativeShortcutEntry,
  ShortcutCatalogEntry,
} from '../input/shortcut-catalog';

// The modal reads these during native capture, before React handles recorder keydown.
export const SETTINGS_RECORD_NEXT = 'data-neo-ui-record-next';
export const SETTINGS_RECORDER_SCOPE = 'recorder';

export interface KeybindingsPageModel {
  readonly labels: Readonly<Record<string, string>>;
  readonly contexts: readonly { value: BindingContext; label: string }[];
  readonly groups: readonly { value: ActionGroup; label: string }[];
  readonly catalog: readonly ShortcutCatalogEntry[];
  readonly native: readonly NativeShortcutEntry[];
  readonly unavailable: readonly (BindingEditTarget & { readonly previous: string })[];
  readonly edit:
    | (BindingEditTarget & {
        readonly tokens: readonly KeyToken[];
        readonly error: string;
        readonly warning: string;
        readonly exact: ActionId | undefined;
        readonly canSave: boolean;
      })
    | null;
  readonly notice: {
    readonly context: BindingContext;
    readonly action: ActionId;
    readonly text: string;
  } | null;
  readonly leader: {
    readonly value: string;
    readonly error: string;
  };
  readonly guide: {
    readonly enabled: boolean;
    readonly delayMs: number;
    readonly fontSizePx: number;
    readonly error: string;
  };
}

export type KeybindingsPageCommand =
  | ({ readonly type: 'record' } & BindingEditTarget)
  | { readonly type: 'record-key'; readonly token: KeyToken }
  | { readonly type: 'pop-key' | 'clear-keys' | 'cancel-edit' }
  | { readonly type: 'save-edit'; readonly overwrite?: ActionId }
  | {
      readonly type: 'unbind' | 'reset-action';
      readonly context: BindingContext;
      readonly action: ActionId;
    }
  | ({ readonly type: 'delete-row'; readonly previous: string } & BindingEditTarget)
  | { readonly type: 'leader'; readonly value: string }
  | { readonly type: 'guide-enabled'; readonly value: boolean }
  | {
      readonly type: 'guide-number';
      readonly setting: 'delayMs' | 'fontSizePx';
      readonly value: number;
    };
