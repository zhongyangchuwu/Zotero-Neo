import { ACTION_IDS, type ActionId } from '../core/actions';
import { actionText } from '../i18n';

type ActionLabel = { readonly en: string; readonly 'zh-CN': string };

export const ACTION_LABELS: Readonly<Record<ActionId, ActionLabel>> = Object.freeze(
  Object.fromEntries(
    ACTION_IDS.map((action) => [
      action,
      { en: actionText(action, 'en'), 'zh-CN': actionText(action, 'zh-CN') },
    ]),
  ) as Record<ActionId, ActionLabel>,
);
