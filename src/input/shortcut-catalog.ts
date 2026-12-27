import { t } from '../i18n';
import { ACTION_LABELS } from './action-labels';
import { ACTIONS_BY_CONTEXT, type ActionId } from '../core/actions';
import { defaultBindingsForLeader } from './bindings';
import {
  BINDING_CONTEXTS,
  type BindingContext,
  type BindingSnapshot,
  type KeyToken,
} from '../core/binding-types';
import { bindingSequenceTokens, isSingleKeyCharacter } from './key-sequence';

type ShortcutLanguage = 'en' | 'zh-CN';
export const ACTION_GROUPS = [
  'navigation',
  'reader',
  'annotations',
  'selection',
  'notes',
  'library',
  'interface',
  'plugins',
  'commands',
] as const;
export type ActionGroup = (typeof ACTION_GROUPS)[number];

const FIGURE_INTENTS = ['图表', '图片', '插图', 'figures', 'images', 'pictures', 'charts'];
const TABLE_INTENTS = ['图表', '表格', 'tables'];

/** Bilingual search terms, independent of display labels and effective bindings. */
const ACTION_SEARCH_ALIASES: Partial<Record<ActionId, readonly string[]>> = {
  openTutor: ['教程', '练习', '入门', 'Tutor', 'tutorial', 'practice'],
  'jump-trail.open': ['跳转历史', 'jump history', 'navigation history'],
  nextFigure: [
    ...FIGURE_INTENTS,
    '下一张图片',
    '下一幅图',
    'next figure',
    'next image',
    'next picture',
    'next chart',
  ],
  prevFigure: [
    ...FIGURE_INTENTS,
    '上一张图片',
    '上一幅图',
    'previous figure',
    'previous image',
    'previous picture',
    'previous chart',
  ],
  nextTable: [...TABLE_INTENTS, '下一张表格', 'next table'],
  prevTable: [...TABLE_INTENTS, '上一张表格', 'previous table'],
  focusReaderOutline: [
    '图表',
    '图表目录',
    '图表列表',
    '插图目录',
    '表格目录',
    'figure directory',
    'figure list',
    'chart directory',
    'list of figures',
    'table directory',
    'table list',
    'list of tables',
    'figures and tables',
  ],
};

export function searchAliasesForAction(action: ActionId): readonly string[] | undefined {
  return ACTION_SEARCH_ALIASES[action];
}

export function contextLabel(context: BindingContext, language: ShortcutLanguage): string {
  return t(`context.${context}`, language);
}

export function actionGroup(action: ActionId): ActionGroup {
  if (action === 'findNotes') return 'notes';
  if (action.startsWith('ui')) return 'interface';
  if (action.startsWith('plugins') || action === 'managePlugins') return 'plugins';
  if (/Annotation|^filter|^recolor/.test(action)) return 'annotations';
  if (/^extend|^highlight|Selection|Visual|^flashText|^addNote|^underline/.test(action))
    return 'selection';
  if (
    /Reader|Page|^zoom|^scroll|Heading|Figure|Table|Bookmark|^followLink|^copyTarget|MarksExplorer/.test(
      action,
    )
  )
    return 'reader';
  if (action === 'jump-trail.open' || /^navigate|Tab$|^switchTab/.test(action)) return 'navigation';
  if (/^main|^addTag|^removeTag|Collection|TagFilter|^find/.test(action)) return 'library';
  return 'commands';
}

export function groupLabel(group: ActionGroup, language: ShortcutLanguage): string {
  return t(`group.${group}`, language);
}

export function shortcutsForAction(
  bindings: BindingSnapshot,
  context: BindingContext,
  action: ActionId,
): readonly string[] {
  return indexShortcuts(bindings)[`${context}:${action}`] ?? [];
}

const shortcuts = new WeakMap<BindingSnapshot, Readonly<Record<string, readonly string[]>>>();

function indexShortcuts(bindings: BindingSnapshot): Readonly<Record<string, readonly string[]>> {
  const cached = shortcuts.get(bindings);
  if (cached) return cached;
  const index: Record<string, string[]> = {};
  for (const { mode, sequence, action } of bindings.entries) {
    const slot = `${mode}:${action}`;
    (index[slot] ?? (index[slot] = [])).push(sequence);
  }
  for (const keys of Object.values(index))
    Object.freeze(keys.sort((left, right) => left.localeCompare(right)));
  shortcuts.set(bindings, index);
  return index;
}

export interface ShortcutCatalogEntry {
  readonly context: BindingContext;
  readonly action: ActionId;
  readonly group: ActionGroup;
  readonly label: string;
  readonly searchAliases?: readonly string[];
  readonly keys: readonly string[];
  readonly defaultKeys: readonly string[];
  readonly source: 'default' | 'custom' | 'unbound';
}

/** Includes owner-supported actions without bindings; incompatible bindings are validated separately. */
export function shortcutCatalog(
  bindings: BindingSnapshot,
  language: ShortcutLanguage,
): readonly ShortcutCatalogEntry[] {
  const effective = indexShortcuts(bindings);
  const defaults = indexShortcuts(defaultBindingsForLeader(bindings.leader));
  return BINDING_CONTEXTS.flatMap((context) =>
    ACTIONS_BY_CONTEXT[context].map((action) => {
      const slot = `${context}:${action}`;
      const keys = effective[slot] ?? [];
      const defaultKeys = defaults[slot] ?? [];
      return {
        context,
        action,
        group: actionGroup(action),
        label: ACTION_LABELS[action][language],
        searchAliases: searchAliasesForAction(action),
        keys,
        defaultKeys,
        source: !keys.length
          ? ('unbound' as const)
          : keys.length === defaultKeys.length &&
              keys.every((key, index) => key === defaultKeys[index])
            ? ('default' as const)
            : ('custom' as const),
      };
    }),
  );
}

export interface NativeShortcutEntry {
  readonly context: BindingContext;
  readonly key: string;
  readonly label: string;
  readonly reservation: 'exclusive';
}

const TAB_KEYS = ['<Tab>', '<S-Tab>'];
const SIDEBAR_KEYS = ['<Down>', '<Up>', '<Left>', '<Right>', ...TAB_KEYS];
const EDITING_KEYS = [
  ...TAB_KEYS,
  '<BS>',
  '<Del>',
  '<Left>',
  '<Right>',
  '<Home>',
  '<End>',
  '<C-a>',
  '<C-c>',
  '<C-v>',
  '<C-x>',
  '<C-z>',
  '<C-y>',
  '<C-Insert>',
  '<S-Insert>',
];
const TEXT_INPUT_SHORTCUTS = {
  'picker-input': EDITING_KEYS,
  'plugins-input': EDITING_KEYS,
};
const NATIVE_KEYS: Partial<Record<BindingContext, readonly string[]>> = {
  'reader-outline': [...SIDEBAR_KEYS, '<Enter>', '<Return>'],
  'reader-marks': SIDEBAR_KEYS,
  'reader-annotations': SIDEBAR_KEYS,
  'reader-thumbnails': SIDEBAR_KEYS,
  'picker-list': TAB_KEYS,
  'plugins-list': TAB_KEYS,
  ...TEXT_INPUT_SHORTCUTS,
};

/** Native records are disclosures, not editable BindingMap defaults. */
export function nativeShortcutCatalog(language: ShortcutLanguage): readonly NativeShortcutEntry[] {
  return BINDING_CONTEXTS.flatMap((owner) => {
    const entries: NativeShortcutEntry[] = (NATIVE_KEYS[owner] ?? []).map((key) => ({
      context: owner,
      key,
      label: t(
        owner === 'reader-outline' && (key === '<Enter>' || key === '<Return>')
          ? 'native.outlineActivate'
          : 'native.navigationEditing',
        language,
      ),
      reservation: 'exclusive',
    }));
    if (Object.hasOwn(TEXT_INPUT_SHORTCUTS, owner)) {
      entries.push({
        context: owner,
        key: 'Text / IME',
        label: t('native.textInput', language),
        reservation: 'exclusive',
      });
    }
    return entries;
  });
}

const NATIVE_TOKENS: Partial<Record<BindingContext, ReadonlySet<string>>> = Object.fromEntries(
  Object.entries(NATIVE_KEYS).map(([context, keys]) => [
    context,
    new Set(
      keys.map((key) => {
        const tokens = bindingSequenceTokens(key);
        if (tokens?.length !== 1) throw new Error(`Invalid native key for ${context}: ${key}`);
        return tokens[0];
      }),
    ),
  ]),
);

export function nativeTokenReservation(
  context: BindingContext,
  token: KeyToken,
): 'exclusive' | null {
  const nativeTokens = NATIVE_TOKENS[context];
  if (!nativeTokens) return null;
  if (nativeTokens.has(token)) return 'exclusive';

  const terminal = token.slice(token.lastIndexOf('+') + 1);
  // Bare native navigation keys also own their modified variants. Explicit editing
  // chords above (e.g. Control+Insert) do not reserve their unmodified key.
  if (nativeTokens.has(terminal)) return 'exclusive';
  if (Object.hasOwn(TEXT_INPUT_SHORTCUTS, context)) {
    if (
      isSingleKeyCharacter(token) ||
      (token.startsWith('shift+') && isSingleKeyCharacter(terminal)) ||
      /^ctrl\+(?:alt\+)?(?:shift\+)?[acvxyz]$/i.test(token)
    )
      return 'exclusive';
  }
  return null;
}
