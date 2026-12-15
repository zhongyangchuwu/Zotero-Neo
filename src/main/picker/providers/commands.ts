import type { CommandPaletteContext } from '../../../core/contracts';
import { ACTION_LABELS } from '../../../input/action-labels';
import { isActionId, isContextAction } from '../../../core/actions';
import { listActionsTagsActions } from '../../../platform/actions-tags';
import { formatGuidePrefix } from '../../../input/key-guide';
import { parseBindingSequence } from '../../../input/key-sequence';
import { t } from '../../../i18n';
import {
  actionGroup,
  contextLabel,
  groupLabel,
  searchAliasesForAction,
  shortcutsForAction,
} from '../../../input/shortcut-catalog';
import type { PickerItem } from '../model';
import type { PickerPreview, PickerProvider } from '../types';

function commandItems(context: CommandPaletteContext): PickerItem[] {
  const { language, bindingMode } = context;
  const owner = contextLabel(bindingMode, language);
  const actions = [];
  for (const action of new Set(context.actions)) {
    if (!isContextAction(context.bindingMode, action) || action === 'openCommandPalette') continue;
    actions.push({
      action,
      title: ACTION_LABELS[action][language],
      group: groupLabel(actionGroup(action), language),
    });
  }
  return actions
    .sort(
      (left, right) =>
        left.group.localeCompare(right.group) ||
        left.title.localeCompare(right.title) ||
        left.action.localeCompare(right.action),
    )
    .map(({ action, title, group }) => {
      const keys = shortcutsForAction(context.bindings, context.bindingMode, action);
      const keyHint = keys.length ? keys.join(', ') : t('common.unbound', context.language);
      const displayKeys = keys
        .map((key) => {
          const parsed = parseBindingSequence(key);
          return parsed ? formatGuidePrefix(parsed.tokens) : key;
        })
        .join(' / ');
      return {
        id: action,
        title,
        search:
          `${action} ${title} ${keyHint} ${displayKeys} ${owner} ${context.bindingMode} ${group}`.toLowerCase(),
        searchAliases: searchAliasesForAction(action),
        kind: 'command',
        meta: keyHint,
        columns: [
          { text: title, role: 'primary' },
          { text: group, role: 'muted' },
          { text: displayKeys || keyHint, role: displayKeys ? 'mono' : 'muted', align: 'end' },
        ],
      };
    });
}

export function createCommandsProvider(context: CommandPaletteContext): PickerProvider {
  const unbound = t('common.unbound', context.language);
  return {
    title: `${t('palette.title', context.language)} · ${contextLabel(context.bindingMode, context.language)}`,
    placeholder: t(
      context.mode === 'normal' ? 'palette.readerPrompt' : 'palette.mainPrompt',
      context.language,
    ),
    load: async () => {
      const commands = commandItems(context);
      if (!context.actionsTagsTarget) return commands;
      return commands.concat(
        listActionsTagsActions().map((action) => ({
          id: `actions-tags:${action.id}`,
          title: action.label,
          search: `${action.label} ${action.id} Actions & Tags`.toLowerCase(),
          kind: 'actions-tags',
          meta: 'Actions & Tags',
          columns: [
            { text: action.label, role: 'primary' },
            { text: 'Actions & Tags', role: 'muted' },
            { text: '' },
          ],
        })),
      );
    },
    rowText: (item) => {
      if (item.kind === 'actions-tags') return `${item.title} · Actions & Tags`;
      const group = isActionId(item.id) ? groupLabel(actionGroup(item.id), context.language) : '';
      return `${item.title} · ${group} · ${item.meta ?? unbound}`;
    },
    preview: (item): PickerPreview => ({
      title: item.title,
      body:
        item.columns
          ?.slice(1)
          .map(({ text }) => text)
          .filter(Boolean)
          .join(' · ') ?? '',
    }),
  };
}
