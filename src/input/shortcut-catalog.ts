import { t } from '../i18n';
import { ACTION_LABELS } from './action-labels';
import type { ActionId } from '../core/actions';
import { actionsForBindingMode } from './binding-capabilities';
import { DEFAULT_BINDING_SNAPSHOT } from './bindings';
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
  if (/^navigate|Tab$|^switchTab/.test(action)) return 'navigation';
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
  const keys: string[] = [];
  for (const entry of bindings.entries) {
    if (entry.mode === context && entry.action === action) keys.push(entry.sequence);
  }
  return keys.sort((left, right) => left.localeCompare(right));
}

function indexShortcuts(bindings: BindingSnapshot): Readonly<Record<string, readonly string[]>> {
  const index: Record<string, string[]> = {};
  for (const { mode, sequence, action } of bindings.entries) {
    const slot = `${mode}:${action}`;
    (index[slot] ?? (index[slot] = [])).push(sequence);
  }
  for (const keys of Object.values(index)) keys.sort((left, right) => left.localeCompare(right));
  return index;
}

const DEFAULT_SHORTCUTS = indexShortcuts(DEFAULT_BINDING_SNAPSHOT);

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
  const effective =
    bindings === DEFAULT_BINDING_SNAPSHOT ? DEFAULT_SHORTCUTS : indexShortcuts(bindings);
  return BINDING_CONTEXTS.flatMap((context) =>
    actionsForBindingMode(context).map((action) => {
      const slot = `${context}:${action}`;
      const keys = effective[slot] ?? [];
      const defaultKeys = DEFAULT_SHORTCUTS[slot] ?? [];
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

const NATIVE_KEYS: Partial<Record<BindingContext, readonly string[]>> = {
  'reader-outline': [
    '<Down>',
    '<Up>',
    '<Left>',
    '<Right>',
    '<Tab>',
    '<S-Tab>',
    '<Enter>',
    '<Return>',
  ],
  'reader-marks': ['<Down>', '<Up>', '<Left>', '<Right>', '<Tab>', '<S-Tab>'],
  'reader-annotations': ['<Down>', '<Up>', '<Left>', '<Right>', '<Tab>', '<S-Tab>'],
  'reader-thumbnails': ['<Down>', '<Up>', '<Left>', '<Right>', '<Tab>', '<S-Tab>'],
  'picker-input': [
    '<Tab>',
    '<S-Tab>',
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
  ],
  'picker-list': ['<Tab>', '<S-Tab>'],
  'plugins-input': [
    '<Tab>',
    '<S-Tab>',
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
  ],
  'plugins-list': ['<Tab>', '<S-Tab>'],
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
    if (owner === 'picker-input' || owner === 'plugins-input') {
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
const NATIVE_NAVIGATION_TOKENS = new Set([
  'tab',
  'backspace',
  'delete',
  'arrowup',
  'arrowdown',
  'arrowleft',
  'arrowright',
  'home',
  'end',
  'enter',
  'return',
]);

export function nativeTokenReservation(
  context: BindingContext,
  token: KeyToken,
): 'exclusive' | null {
  const nativeTokens = NATIVE_TOKENS[context];
  if (!nativeTokens) return null;
  if (nativeTokens.has(token)) return 'exclusive';

  const terminal = token.slice(token.lastIndexOf('+') + 1);
  if (nativeTokens.has(terminal) && NATIVE_NAVIGATION_TOKENS.has(terminal)) return 'exclusive';
  if (context === 'picker-input' || context === 'plugins-input') {
    if (
      isSingleKeyCharacter(token) ||
      (token.startsWith('shift+') && isSingleKeyCharacter(terminal)) ||
      /^ctrl\+(?:alt\+)?(?:shift\+)?[acvxyz]$/i.test(token)
    )
      return 'exclusive';
  }
  return null;
}
