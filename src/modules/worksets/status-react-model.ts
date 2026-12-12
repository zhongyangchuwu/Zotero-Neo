import type { InteractionStatusColors } from '../../main/interaction-appearance';
import type { AppLanguage } from '../../i18n';

export type ItemSelectStatus =
  | { readonly kind: 'message'; readonly text: string }
  | { readonly kind: 'selection'; readonly total: number; readonly visible: number }
  | { readonly kind: 'visual'; readonly targetCount: number; readonly selectionCount: number };

export interface MainStatusReactModel {
  readonly language: AppLanguage;
  readonly status: ItemSelectStatus;
  readonly tinted: boolean;
  readonly colors: InteractionStatusColors;
}
