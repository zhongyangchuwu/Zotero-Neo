import { isActionId, type ActionId } from '../core/actions';
import {
  BINDING_CONTEXTS,
  BindingSnapshot,
  type BindingContext,
  type BindingEntry,
  type BindingKey,
  type BindingMap,
  type BindingSequence,
} from '../core/binding-types';
import { BINDING_SCHEMA_VERSION } from '../core/preferences';
import { parseBindingSequence, parseLegacyBindingSequence, tokenPrefix } from './key-sequence';

const LEGACY_MODE_ALIASES: Readonly<Record<string, BindingContext>> = {
  normal: 'reader-normal',
  visual: 'reader-select',
  main: 'main-normal',
};

function canonicalMode(value: string): BindingContext | null {
  if ((BINDING_CONTEXTS as readonly string[]).includes(value)) return value as BindingContext;
  return Object.hasOwn(LEGACY_MODE_ALIASES, value) ? (LEGACY_MODE_ALIASES[value] ?? null) : null;
}

function bindingKey(mode: BindingContext, sequence: string): BindingKey {
  return `${mode}:${sequence}`;
}

function sequenceInMode(
  mode: BindingContext,
  parsed: Pick<BindingSequence, 'sequence' | 'tokens'>,
): BindingSequence {
  return { ...parsed, mode, key: bindingKey(mode, parsed.sequence) };
}

export function parseBindingKey(value: string): BindingSequence | null {
  const separator = value.indexOf(':');
  if (separator < 1) return null;
  const mode = canonicalMode(value.slice(0, separator));
  if (!mode) return null;
  const parsed = parseBindingSequence(value.slice(separator + 1));
  return parsed ? sequenceInMode(mode, parsed) : null;
}

export function bindingEntry(sequence: BindingSequence, action: ActionId): BindingEntry {
  return Object.freeze({ ...sequence, action });
}

export function compileBindings(bindings: BindingMap): BindingSnapshot {
  const entries = new Map<BindingKey, BindingEntry>();
  for (const [key, action] of Object.entries(bindings)) {
    const sequence = parseBindingKey(key);
    if (!sequence) throw new Error(`Invalid authored binding: ${key}`);
    entries.set(sequence.key, bindingEntry(sequence, action));
  }
  return new BindingSnapshot([...entries.values()]);
}

export const DEFAULT_BINDINGS = {
  'reader-normal:j': 'scrollDown',
  'reader-normal:k': 'scrollUp',
  'reader-normal:H': 'previousTab',
  'reader-normal:L': 'nextTab',
  'reader-normal:zh': 'scrollLeft',
  'reader-normal:zl': 'scrollRight',
  'reader-normal:h': 'prevPage',
  'reader-normal:l': 'nextPage',
  'reader-normal:gg': 'firstPage',
  'reader-normal:G': 'lastPage',
  'reader-normal:<C-d>': 'halfPageDown',
  'reader-normal:<C-u>': 'halfPageUp',
  'reader-normal:<C-f>': 'fullPageDown',
  'reader-normal:<C-b>': 'fullPageUp',
  'reader-normal:+': 'zoomIn',
  'reader-normal:-': 'zoomOut',
  'reader-normal:zI': 'zoomIn',
  'reader-normal:zO': 'zoomOut',
  'reader-normal:=': 'zoomReset',
  'reader-normal:z0': 'zoomReset',
  'reader-normal:<C-o>': 'navigateBack',
  'reader-normal:<C-i>': 'navigateForward',
  'reader-normal:f': 'followLink',
  'reader-normal:/': 'openSearch',
  'reader-normal::': 'openCommandPalette',
  'reader-normal:n': 'findNext',
  'reader-normal:N': 'findPrevious',
  'reader-normal:[s': 'prevHeading',
  'reader-normal:]s': 'nextHeading',
  'reader-normal:[f': 'prevFigure',
  'reader-normal:]f': 'nextFigure',
  'reader-normal:[t': 'prevTable',
  'reader-normal:]t': 'nextTable',
  'reader-normal:[a': 'prevAnnotation',
  'reader-normal:]a': 'nextAnnotation',
  'reader-normal:[m': 'prevBookmark',
  'reader-normal:]m': 'nextBookmark',
  'reader-normal:<Enter>': 'editAnnotation',
  'reader-normal:<Return>': 'editAnnotation',
  'reader-normal:dd': 'deleteAnnotation',
  'reader-normal:y': 'copyTarget',
  'reader-normal:Y': 'yankAnnotationComment',
  'reader-normal:zy': 'recolorYellow',
  'reader-normal:zr': 'recolorRed',
  'reader-normal:zg': 'recolorGreen',
  'reader-normal:zb': 'recolorBlue',
  'reader-normal:zp': 'recolorPurple',
  'reader-normal:zt': 'scrollTop',
  'reader-normal:zz': 'scrollCenter',
  'reader-normal:Zy': 'filterYellow',
  'reader-normal:Zr': 'filterRed',
  'reader-normal:Zg': 'filterGreen',
  'reader-normal:Zb': 'filterBlue',
  'reader-normal:Zp': 'filterPurple',
  'reader-normal:Za': 'filterClear',
  'reader-normal:v': 'enterVisual',
  'reader-normal:i': 'enterInsert',
  'reader-normal:<C-h>': 'focusReaderSplitLeft',
  'reader-normal:<C-j>': 'focusReaderSplitDown',
  'reader-normal:<C-k>': 'focusReaderSplitUp',
  'reader-normal:<C-l>': 'focusReaderSplitRight',
  'reader-normal:<Esc>': 'clearSearch',
  'reader-normal:<Space>rr': 'toggleReadingMode',
  'reader-normal:<Space>ro': 'focusReaderOutline',
  'reader-normal:<Space>rm': 'focusReaderMarks',
  'reader-normal:<Space>ra': 'focusReaderAnnotations',
  'reader-normal:<Space>rt': 'focusReaderThumbnails',
  'reader-normal:<Space>-': 'toggleReaderSplitHorizontal',
  'reader-normal:<Space>|': 'toggleReaderSplitVertical',
  'reader-normal:<Space>ff': 'findAllItems',
  'reader-normal:<Space>fc': 'findCollectionItems',
  'reader-normal:<Space>,': 'switchTab',
  'reader-normal:<Space>q': 'closeCurrentTab',
  'reader-normal:<Space>ta': 'addTag',
  'reader-normal:<Space>tr': 'removeTag',
  'reader-normal:<Space>ca': 'addToCollection',
  'reader-normal:<Space>cr': 'removeFromCollection',
  'reader-normal:<Space>fn': 'findNotes',
  'reader-normal:<Space>pp': 'managePlugins',
  'reader-normal:<Space>ps': 'openNeoSettings',
  'reader-normal:<Space>ob': 'openZoteroBases',
  'reader-normal:<Space>yy': 'mainYankCitekey',
  'reader-normal:<Space>ai': 'mainAddByIdentifier',
  'reader-select:s': 'flashText',
  'reader-select:a': 'openSelectionActions',
  'reader-select:<Enter>': 'openSelectionActions',
  'reader-select:<Return>': 'openSelectionActions',
  'reader-select:j': 'extendTokenDown',
  'reader-select:k': 'extendTokenUp',
  'reader-select:h': 'extendTokenBackward',
  'reader-select:l': 'extendTokenForward',
  'reader-select:H': 'extendLeft',
  'reader-select:L': 'extendRight',
  'reader-select:)': 'extendSentenceForward',
  'reader-select:(': 'extendSentenceBackward',
  'reader-select:}': 'extendParagraphForward',
  'reader-select:{': 'extendParagraphBackward',
  'reader-select:w': 'extendWordForward',
  'reader-select:b': 'extendWordBackward',
  'reader-select:0': 'extendLineStart',
  'reader-select:$': 'extendLineEnd',
  'reader-select:zy': 'highlightYellow',
  'reader-select:zr': 'highlightRed',
  'reader-select:zg': 'highlightGreen',
  'reader-select:zb': 'highlightBlue',
  'reader-select:zp': 'highlightPurple',
  'reader-select:za': 'addNote',
  'reader-select:i': 'addNote',
  'reader-select:y': 'copySelection',
  'reader-select:#': 'searchSelection',
  'reader-select:o': 'swapVisualEnds',
  'reader-select:v': 'exitMode',
  'reader-select:<Esc>': 'exitMode',
  'main-normal:<C-o>': 'navigateBack',
  'main-normal:<C-i>': 'navigateForward',
  'main-normal:<Space>ff': 'findAllItems',
  'main-normal:<Space>fq': 'mainQuickSearch',
  'main-normal:<Space>fa': 'mainAdvancedSearch',
  'main-normal:/': 'openSearch',
  'main-normal:n': 'findNext',
  'main-normal:N': 'findPrevious',
  'main-normal::': 'openCommandPalette',
  'main-normal:<Space>fc': 'findCollectionItems',
  'main-normal:<Space>,': 'switchTab',
  'main-normal:<Space>ta': 'addTag',
  'main-normal:<Space>tr': 'removeTag',
  'main-normal:<Space>ca': 'addToCollection',
  'main-normal:<Space>cr': 'removeFromCollection',
  'main-normal:<Space>tf': 'toggleTagFilter',
  'main-normal:<Space>tc': 'clearTagFilters',
  'main-normal:<Space>q': 'closeCurrentTab',
  'main-normal:<Space>fn': 'findNotes',
  'main-normal:<Space>pp': 'managePlugins',
  'main-normal:<Space>ps': 'openNeoSettings',
  'main-normal:<Space>ob': 'openZoteroBases',
  'main-normal:<Space>ss': 'manageSelection',
  'main-normal:<Space>sc': 'mainClearSelection',
  'main-normal:e': 'mainFocusTree',
  'main-normal:<Space>yy': 'mainYankCitekey',
  'main-normal:<Space>ai': 'mainAddByIdentifier',
  'main-normal:o': 'mainOpenPDF',
  'main-normal:wh': 'mainFocusLeft',
  'main-normal:wl': 'mainFocusRight',
  'main-normal:ww': 'mainFocusItems',
  'main-normal:<C-h>': 'focusReaderSplitLeft',
  'main-normal:<C-j>': 'focusReaderSplitDown',
  'main-normal:<C-k>': 'focusReaderSplitUp',
  'main-normal:<C-l>': 'focusReaderSplitRight',
  'main-normal:dd': 'mainTrashItems',
  'main-normal:x': 'mainTrashItems',
  'main-normal:u': 'mainRestoreTrashedItems',
  'main-normal:h': 'mainTreeCollapse',
  'main-normal:l': 'mainTreeExpand',
  'main-normal:j': 'mainNavDown',
  'main-normal:k': 'mainNavUp',
  'main-normal:za': 'mainTreeToggle',
  'main-normal:zo': 'mainTreeOpenOnly',
  'main-normal:zc': 'mainTreeCloseOnly',
  'main-normal:R': 'mainTreeExpandAll',
  'main-normal:M': 'mainTreeCollapseAll',
  'main-normal:<BS>': 'mainTreeParent',
  'main-normal:gg': 'mainNavFirst',
  'main-normal:G': 'mainNavLast',
  'main-normal:H': 'previousTab',
  'main-normal:L': 'nextTab',
  'main-normal:<Enter>': 'mainActivate',
  'main-normal:<Return>': 'mainActivate',
  'main-normal:s': 'mainToggleSelection',
  'main-normal:<Esc>': 'mainCancelTarget',
  'main-normal:v': 'mainEnterSelect',
  'main-select:s': 'mainSelectFinish',
  'main-select:j': 'mainSelectDown',
  'main-select:k': 'mainSelectUp',
  'main-select:gg': 'mainSelectFirst',
  'main-select:G': 'mainSelectLast',
  'main-select:o': 'mainSelectSwapEnds',
  'main-select:v': 'mainSelectCancel',
  'main-select:<Esc>': 'mainSelectCancel',
  'reader-outline:[s': 'prevHeading',
  'reader-outline:]s': 'nextHeading',
  'reader-marks:[s': 'prevHeading',
  'reader-marks:]s': 'nextHeading',
  'reader-annotations:[s': 'prevHeading',
  'reader-annotations:]s': 'nextHeading',
  'reader-thumbnails:[s': 'prevHeading',
  'reader-thumbnails:]s': 'nextHeading',
  'reader-outline:<Space>ro': 'focusReaderOutline',
  'reader-outline:<Space>rm': 'focusReaderMarks',
  'reader-outline:<Space>ra': 'focusReaderAnnotations',
  'reader-outline:<Space>rt': 'focusReaderThumbnails',
  'reader-marks:<Space>ro': 'focusReaderOutline',
  'reader-marks:<Space>rm': 'focusReaderMarks',
  'reader-marks:<Space>ra': 'focusReaderAnnotations',
  'reader-marks:<Space>rt': 'focusReaderThumbnails',
  'reader-annotations:<Space>ro': 'focusReaderOutline',
  'reader-annotations:<Space>rm': 'focusReaderMarks',
  'reader-annotations:<Space>ra': 'focusReaderAnnotations',
  'reader-annotations:<Space>rt': 'focusReaderThumbnails',
  'reader-thumbnails:<Space>ro': 'focusReaderOutline',
  'reader-thumbnails:<Space>rm': 'focusReaderMarks',
  'reader-thumbnails:<Space>ra': 'focusReaderAnnotations',
  'reader-thumbnails:<Space>rt': 'focusReaderThumbnails',
  'reader-outline:j': 'uiNext',
  'reader-outline:k': 'uiPrevious',
  'reader-outline:h': 'uiParent',
  'reader-outline:l': 'uiChild',
  'reader-outline:<Esc>': 'uiCancel',
  'reader-marks:j': 'uiNext',
  'reader-marks:k': 'uiPrevious',
  'reader-marks:gg': 'uiFirst',
  'reader-marks:G': 'uiLast',
  'reader-marks:<Enter>': 'uiConfirm',
  'reader-marks:<Esc>': 'uiCancel',
  'reader-marks:d': 'uiDelete',
  'reader-marks:x': 'uiClear',
  'reader-annotations:j': 'uiNext',
  'reader-annotations:k': 'uiPrevious',
  'reader-annotations:<Esc>': 'uiCancel',
  'reader-thumbnails:j': 'uiNext',
  'reader-thumbnails:k': 'uiPrevious',
  'reader-thumbnails:<Esc>': 'uiCancel',
  'picker-input:<C-j>': 'uiNext',
  'picker-input:<C-n>': 'uiNext',
  'picker-input:<Down>': 'uiNext',
  'picker-input:<C-k>': 'uiPrevious',
  'picker-input:<C-p>': 'uiPrevious',
  'picker-input:<Up>': 'uiPrevious',
  'picker-input:<C-d>': 'uiPreviewDown',
  'picker-input:<C-u>': 'uiPreviewUp',
  'picker-input:<Enter>': 'uiConfirm',
  'picker-input:<S-Enter>': 'uiConfirm',
  'picker-input:<Esc>': 'uiCancel',
  'picker-list:<C-j>': 'uiNext',
  'picker-list:<C-n>': 'uiNext',
  'picker-list:<Down>': 'uiNext',
  'picker-list:<C-k>': 'uiPrevious',
  'picker-list:<C-p>': 'uiPrevious',
  'picker-list:<Up>': 'uiPrevious',
  'picker-list:<C-d>': 'uiPreviewDown',
  'picker-list:<C-u>': 'uiPreviewUp',
  'picker-list:<Enter>': 'uiConfirm',
  'picker-list:<S-Enter>': 'uiConfirm',
  'picker-list:<Esc>': 'uiCancel',
  'picker-list:j': 'uiNext',
  'picker-list:k': 'uiPrevious',
  'picker-list:/': 'uiSearch',
  'plugins-input:<Esc>': 'uiFocusList',
  'plugins-list:<Esc>': 'uiCancel',
  'plugins-list:q': 'uiCancel',
  'plugins-list:/': 'uiSearch',
  'plugins-list:j': 'uiNext',
  'plugins-list:<Down>': 'uiNext',
  'plugins-list:k': 'uiPrevious',
  'plugins-list:<Up>': 'uiPrevious',
  'plugins-list:gg': 'uiFirst',
  'plugins-list:<Home>': 'uiFirst',
  'plugins-list:G': 'uiLast',
  'plugins-list:<End>': 'uiLast',
  'plugins-list:<C-d>': 'uiPageDown',
  'plugins-list:<C-u>': 'uiPageUp',
  'plugins-list:r': 'pluginsRefresh',
  'plugins-list:i': 'pluginsInstall',
  'plugins-list:u': 'pluginsUpdate',
  'plugins-list:U': 'pluginsUpdateAll',
  'plugins-list:x': 'pluginsUninstall',
  'plugins-list:e': 'pluginsEnable',
  'plugins-list:d': 'pluginsDisable',
  'plugins-list:p': 'pluginsPreferences',
  'plugins-list:o': 'pluginsHomepage',
  'plugins-list:R': 'pluginsReadme',
  'plugins-list:L': 'pluginsGitLog',
} as const satisfies BindingMap;

export const DEFAULT_BINDING_SNAPSHOT = compileBindings(DEFAULT_BINDINGS);
const defaultActions = DEFAULT_BINDING_SNAPSHOT.bindings;

const PREFIX_LABELS = {
  commands: { en: 'Commands', 'zh-CN': '命令' },
  add: { en: 'Add', 'zh-CN': '添加' },
  navigation: { en: 'Navigation', 'zh-CN': '导航' },
  view: { en: 'View', 'zh-CN': '视图' },
  filters: { en: 'Filters', 'zh-CN': '筛选' },
  delete: { en: 'Delete', 'zh-CN': '删除' },
  tags: { en: 'Tags', 'zh-CN': '标签' },
  collections: { en: 'Collections', 'zh-CN': '分类' },
  find: { en: 'Find', 'zh-CN': '查找' },
  open: { en: 'Open', 'zh-CN': '打开' },
  panes: { en: 'Panes', 'zh-CN': '窗格' },
  citations: { en: 'Citations', 'zh-CN': '引用' },
  neo: { en: 'Neo', 'zh-CN': 'Neo' },
  selection: { en: 'Selection', 'zh-CN': '选择' },
  reader: { en: 'Reader panels', 'zh-CN': '阅读器面板' },
  previous: { en: 'Previous target', 'zh-CN': '上一个目标' },
  next: { en: 'Next target', 'zh-CN': '下一个目标' },
} as const;

function prefix(label: keyof typeof PREFIX_LABELS) {
  return { kind: 'prefix', label: PREFIX_LABELS[label] } as const;
}

/** Explicit, non-executing namespaces; keys include their owning mode. */
export const DEFAULT_PREFIX_BINDINGS = {
  'reader-normal:g': prefix('navigation'),
  'reader-normal:d': prefix('delete'),
  'reader-normal:z': prefix('view'),
  'reader-normal:Z': prefix('filters'),
  'reader-normal:[': prefix('previous'),
  'reader-normal:]': prefix('next'),
  'reader-normal:<Space>': prefix('commands'),
  'reader-normal:<Space>a': prefix('add'),
  'reader-normal:<Space>f': prefix('find'),
  'reader-normal:<Space>o': prefix('open'),
  'reader-normal:<Space>t': prefix('tags'),
  'reader-normal:<Space>c': prefix('collections'),
  'reader-normal:<Space>p': prefix('neo'),
  'reader-normal:<Space>y': prefix('citations'),
  'reader-normal:<Space>r': prefix('reader'),
  'reader-select:z': prefix('view'),
  'main-normal:g': prefix('navigation'),
  'main-normal:d': prefix('delete'),
  'main-normal:z': prefix('view'),
  'main-normal:w': prefix('panes'),
  'main-normal:<Space>': prefix('commands'),
  'main-normal:<Space>a': prefix('add'),
  'main-normal:<Space>f': prefix('find'),
  'main-normal:<Space>o': prefix('open'),
  'main-normal:<Space>t': prefix('tags'),
  'main-normal:<Space>c': prefix('collections'),
  'main-normal:<Space>p': prefix('neo'),
  'main-normal:<Space>s': prefix('selection'),
  'main-normal:<Space>y': prefix('citations'),
  'main-select:g': prefix('navigation'),
  'reader-marks:g': prefix('navigation'),
  'plugins-list:g': prefix('navigation'),
  'reader-outline:[': prefix('previous'),
  'reader-outline:]': prefix('next'),
  'reader-marks:[': prefix('previous'),
  'reader-marks:]': prefix('next'),
  'reader-annotations:[': prefix('previous'),
  'reader-annotations:]': prefix('next'),
  'reader-thumbnails:[': prefix('previous'),
  'reader-thumbnails:]': prefix('next'),
  'reader-outline:<Space>': prefix('commands'),
  'reader-outline:<Space>r': prefix('reader'),
  'reader-marks:<Space>': prefix('commands'),
  'reader-marks:<Space>r': prefix('reader'),
  'reader-annotations:<Space>': prefix('commands'),
  'reader-annotations:<Space>r': prefix('reader'),
  'reader-thumbnails:<Space>': prefix('commands'),
  'reader-thumbnails:<Space>r': prefix('reader'),
} as const satisfies Partial<
  Record<BindingKey, { readonly label: Readonly<Record<'en' | 'zh-CN', string>> }>
>;

type Overrides = Map<BindingKey, BindingEntry | null>;

const LEGACY_ACTION_ALIASES: Readonly<Record<string, ActionId>> = {
  mainFuzzyAll: 'findAllItems',
  mainFuzzyCollection: 'findCollectionItems',
  mainNotesLayout: 'findNotes',
  mainTabPick: 'switchTab',
  mainClosePDF: 'closeCurrentTab',
  mainPrevTab: 'previousTab',
  mainNextTab: 'nextTab',
  mainTagEditor: 'addTag',
  mainTagPicker: 'toggleTagFilter',
  mainReturnContext: 'navigateBack',
  historyBack: 'navigateBack',
  historyForward: 'navigateForward',
};

function canonicalAction(value: unknown): ActionId | null | undefined {
  if (value === null || isActionId(value)) return value;
  if (typeof value === 'string' && Object.hasOwn(LEGACY_ACTION_ALIASES, value))
    return LEGACY_ACTION_ALIASES[value];
  return undefined;
}

function bindingRecord(raw: string): Record<string, unknown> | null {
  if (raw === '') return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function currentOverrides(raw: string): Overrides {
  const overrides: Overrides = new Map();
  const source = bindingRecord(raw);
  if (!source) return overrides;
  for (const [key, value] of Object.entries(source)) {
    const sequence = parseBindingKey(key);
    const action = canonicalAction(value);
    if (sequence && action !== undefined)
      overrides.set(sequence.key, action === null ? null : bindingEntry(sequence, action));
  }
  return overrides;
}

export function parseBindingOverrides(
  raw: string,
): Readonly<Partial<Record<BindingKey, ActionId | null>>> {
  return Object.fromEntries(actionRows(currentOverrides(raw)));
}

const RETIRED_DEFAULT_BINDINGS = {
  'reader-select:h': 'extendLeft',
  'reader-select:l': 'extendRight',
  'reader-select:j': 'extendDown',
  'reader-select:k': 'extendUp',
  'reader-normal:gr': 'mainReturnContext',
  'main-normal:gr': 'mainReturnContext',
  'reader-normal:s': 'flashText',
  'reader-normal:yy': 'yankAnnotationComment',
  'reader-select:yy': 'yankParagraph',
  'reader-normal:H': 'scrollLeft',
  'reader-normal:L': 'scrollRight',
  'reader-normal:J': 'previousTab',
  'reader-normal:K': 'nextTab',
  'main-normal:J': 'previousTab',
  'main-normal:K': 'nextTab',
  'reader-normal: fb': 'findCollectionItems',
  'reader-normal: bj': 'switchTab',
  'reader-normal: o': 'mainOpenPDF',
  'reader-normal: q': 'closeCurrentTab',
  'main-normal: fb': 'findCollectionItems',
  'main-normal: bj': 'switchTab',
  'main-normal: q': 'closeCurrentTab',
  'reader-normal: n': 'findNotes',
  'main-normal: n': 'findNotes',
  'reader-normal: tp': 'switchTab',
  'main-normal: tp': 'switchTab',
  'reader-normal: ft': 'switchTab',
  'main-normal: ft': 'switchTab',
  'reader-normal: td': 'closeCurrentTab',
  'main-normal: td': 'closeCurrentTab',
  'main-normal: fT': 'toggleTagFilter',
  'main-normal:ctrl+u': 'mainRestoreTrashedItems',
} as const;

function actionRows(overrides: Overrides): [BindingKey, ActionId | null][] {
  return Array.from(overrides, ([key, entry]) => [key, entry?.action ?? null]);
}

function stringifyOverrides(rows: [BindingKey, ActionId | null][]): string {
  return rows.length
    ? JSON.stringify(Object.fromEntries(rows.sort(([left], [right]) => left.localeCompare(right))))
    : '';
}

/** Move inherited-default tombstones without overwriting explicit destinations. */
function moveNulls(
  overrides: Overrides,
  moves: Iterable<readonly [BindingKey, BindingKey]>,
): boolean {
  let changed = false;
  for (const [oldKey, newKey] of moves) {
    if (overrides.get(oldKey) !== null) continue;
    overrides.delete(oldKey);
    if (!overrides.has(newKey)) overrides.set(newKey, null);
    changed = true;
  }
  return changed;
}

const SEMANTIC_LEADER_MOVES = [
  ['reader-normal:<Space>ft', 'reader-normal:<Space>,'],
  ['main-normal:<Space>ft', 'main-normal:<Space>,'],
  ['reader-normal:<Space>td', 'reader-normal:<Space>q'],
  ['main-normal:<Space>td', 'main-normal:<Space>q'],
  ['main-normal:<Space>fT', 'main-normal:<Space>tf'],
] as const;

const MAIN_DIRECT_KEYS = [
  'ff',
  'fc',
  ',',
  'ta',
  'tr',
  'tf',
  'tc',
  'q',
  'fn',
  'pp',
  'e',
  'yy',
  'o',
  'wh',
  'wl',
  'ww',
] as const;
const MAIN_LEADER_KEYS = [
  'ff',
  'fq',
  'fa',
  'fc',
  ',',
  'ta',
  'tr',
  'ca',
  'cr',
  'tf',
  'tc',
  'q',
  'fn',
  'pp',
  'yy',
] as const;
const READER_SHORTCUT_MOVES = [
  ['reader-normal:<Space>e', 'reader-normal:<Space>ro'],
  ['reader-normal:<Space>m', 'reader-normal:<Space>rm'],
  ['reader-normal:[', 'reader-normal:[a'],
  ['reader-normal:]', 'reader-normal:]a'],
] as const;

/** Schema 14 released Main Space for Selection. Keep custom chords at their direct sequence. */
function releaseMainSpace(overrides: Overrides): void {
  const prefix = 'main-normal:<Space>';
  for (const [key, entry] of [...overrides]) {
    if (!key.startsWith(prefix)) continue;
    overrides.delete(key);
    const sequence = key.slice(prefix.length);
    const next = bindingKey('main-normal', sequence);
    if (!sequence || overrides.has(next)) continue;
    overrides.set(
      next,
      entry
        ? bindingEntry(
            { key: next, mode: entry.mode, sequence, tokens: Object.freeze(entry.tokens.slice(1)) },
            entry.action,
          )
        : null,
    );
  }
}

const selectionSlots = DEFAULT_BINDING_SNAPSHOT.entries.filter(
  ({ key }) => key === 'main-normal:s' || key === 'main-select:s',
);
const selectionCommands = DEFAULT_BINDING_SNAPSHOT.entries.filter(
  ({ key }) => key === 'main-normal:<Space>ss' || key === 'main-normal:<Space>sc',
);

/** Schema 15 moved Selection's exact Space override to s and restored the leader. */
function restoreMainLeader(overrides: Overrides): void {
  moveNulls(
    overrides,
    MAIN_LEADER_KEYS.map((key) => [`main-normal:${key}`, `main-normal:<Space>${key}`] as const),
  );
  for (const slot of selectionSlots) {
    const old = bindingKey(slot.mode, '<Space>');
    const entry = overrides.get(old);
    if (entry === undefined) continue;
    overrides.delete(old);
    if (!overrides.has(slot.key))
      overrides.set(slot.key, entry ? bindingEntry(slot, entry.action) : null);
  }
}

/** Keep schema-15 custom chords from acquiring a new timing conflict. */
function protectSelectionCommands(overrides: Overrides): void {
  for (const command of selectionCommands) {
    if (overrides.has(command.key)) continue;
    for (const entry of overrides.values()) {
      if (entry?.mode !== command.mode) continue;
      const tokens = entry.tokens;
      const conflicts =
        tokens.length < command.tokens.length
          ? tokenPrefix(tokens, command.tokens)
          : tokens.length > command.tokens.length && tokenPrefix(command.tokens, tokens);
      if (conflicts) {
        overrides.set(command.key, null);
        break;
      }
    }
  }
}

const RETIRED_SHORTCUT_ACTIONS = new Map<string, ActionId | null>([
  ['copyIdentifier', 'copyTarget'],
  ['followIdentifier', 'followLink'],
  ['focusReaderSidebar', 'focusReaderOutline'],
  ['openSettingsTransfer', 'openSettingsSnapshots'],
  ['manageItemAttributes', null],
  ['editItemAttributes', null],
  ['toggleBodySelection', null],
]);

function rewriteBindings(version: number, raw: string, portable: boolean): string | null {
  if (raw === '') return '';
  const source = bindingRecord(raw);
  // Preferences before schema 16 always scrubbed invalid rows; later steps preserve untouched bytes.
  if (!source) return portable ? null : version < 16 ? '' : raw;
  const parseSequence = version < 13 ? parseLegacyBindingSequence : parseBindingSequence;
  const overrides: Overrides = new Map();
  // The late H/L migration historically checks destination *presence*, including unknown values.
  const selectionRows =
    !portable && version >= 16 && version < 20 ? new Map<BindingKey, unknown>() : null;
  const seen = portable ? new Set<BindingKey>() : null;
  let rawChanged = false;
  let insertRemoved = false;
  for (const [key, value] of Object.entries(source)) {
    const separator = key.indexOf(':');
    const rawMode = separator < 1 ? '' : key.slice(0, separator);
    const inactive = version < 17 && (rawMode === 'insert' || rawMode === 'reader-insert');
    const mode = inactive ? 'reader-normal' : canonicalMode(rawMode);
    const rawSequence = key.slice(separator + 1);
    const needsSequence =
      portable || version < 18 || (selectionRows !== null && mode === 'reader-select');
    const parsed = mode && needsSequence ? parseSequence(rawSequence) : null;
    const binding = mode && parsed ? sequenceInMode(mode, parsed) : null;
    const translated = typeof value === 'string' ? RETIRED_SHORTCUT_ACTIONS.get(value) : undefined;
    const retired = translated === undefined ? value : translated;
    const discarded = translated === null;
    // The original full table excluded then-native advanced search, still a current action.
    const discardedFullTable =
      version < 7 &&
      (value === 'mainAdvancedSearch' ||
        (portable && (value === 'mainFocusSearch' || value === 'yankParagraph')));
    const action = canonicalAction(retired);

    if (portable && (!binding || (action === undefined && !discardedFullTable))) return null;
    if (inactive || discarded) {
      delete source[key];
      rawChanged = true;
      insertRemoved ||= inactive && !discarded;
      continue;
    }
    if (retired !== value) {
      source[key] = retired;
      rawChanged = true;
    }
    if (!binding || discardedFullTable) continue;
    if (seen?.has(binding.key)) return null;
    seen?.add(binding.key);
    if (binding.mode === 'reader-select') selectionRows?.set(binding.key, retired);
    if (action === undefined) continue;
    if (version < 7) {
      const exactKey = bindingKey(binding.mode, rawSequence);
      const retiredDefault =
        RETIRED_DEFAULT_BINDINGS[exactKey as keyof typeof RETIRED_DEFAULT_BINDINGS];
      if (
        action === null ||
        retiredDefault === action ||
        (value === 'mainReturnContext' && retiredDefault === value) ||
        defaultActions[binding.key] === action
      )
        continue;
    }
    overrides.set(binding.key, action === null ? null : bindingEntry(binding, action));
  }

  if (version < 10) {
    moveNulls(overrides, [['reader-normal:yy', 'reader-normal:Y']]);
    if (overrides.get('reader-select:yy') === null) overrides.delete('reader-select:yy');
  }
  if (version < 11) moveNulls(overrides, SEMANTIC_LEADER_MOVES);
  if (version < 12) {
    moveNulls(
      overrides,
      MAIN_DIRECT_KEYS.map((key) => [`main-normal:<Space>${key}`, `main-normal:${key}`] as const),
    );
  }
  if (version < 14) releaseMainSpace(overrides);
  if (version < 15) restoreMainLeader(overrides);
  if (version < 16) protectSelectionCommands(overrides);
  const shortcutChanged = version < 18 && moveNulls(overrides, READER_SHORTCUT_MOVES);
  const canonical = version < 16 || shortcutChanged;
  if (version < 20) {
    const rows = (!canonical && selectionRows) || overrides;
    for (const [key, fallback] of [
      ['reader-select:h', 'reader-select:H'],
      ['reader-select:l', 'reader-select:L'],
    ] as const) {
      if (rows.get(key) !== null || rows.has(fallback)) continue;
      overrides.set(fallback, null);
      source[fallback] = null;
      rawChanged = true;
    }
  }
  if (canonical) return stringifyOverrides(actionRows(overrides));
  if (portable) {
    return insertRemoved && !overrides.size
      ? ''
      : JSON.stringify(Object.fromEntries(actionRows(overrides)));
  }
  if (rawChanged)
    return insertRemoved && Object.keys(source).length === 0 ? '' : JSON.stringify(source);
  return raw;
}

export function migrateBindingOverrides(version: number, raw: string): string {
  return version >= BINDING_SCHEMA_VERSION ? raw : rewriteBindings(version, raw, false)!;
}

/** Validate every source row before historical migration can discard known retired rows. */
export function preparePortableBindingOverrides(version: number, raw: string): string | null {
  return rewriteBindings(version, raw, true);
}

export function encodeBindingOverrides(bindings: BindingSnapshot): string {
  if (bindings === DEFAULT_BINDING_SNAPSHOT) return '';
  const rows: [BindingKey, ActionId | null][] = [];
  for (const { key, action } of bindings.entries) {
    if (defaultActions[key] !== action) rows.push([key, action]);
  }
  const lookup = bindings.bindings;
  for (const { key } of DEFAULT_BINDING_SNAPSHOT.entries) {
    if (lookup[key] === undefined) rows.push([key, null]);
  }
  return stringifyOverrides(rows);
}

// Preferences are serialized; retain only the latest value, not an edit history.
let lastSerializedBindings = '';
let lastResolvedBindings = DEFAULT_BINDING_SNAPSHOT;
const MODE_BINDINGS = new WeakMap<BindingSnapshot, Map<BindingContext, BindingSnapshot>>();

export function resolveBindings(raw: string): BindingSnapshot {
  if (raw === lastSerializedBindings) return lastResolvedBindings;
  const overrides = currentOverrides(raw);
  let resolved = DEFAULT_BINDING_SNAPSHOT;
  if (overrides.size) {
    const entries: BindingEntry[] = [];
    for (const entry of DEFAULT_BINDING_SNAPSHOT.entries) {
      const override = overrides.get(entry.key);
      if (override !== null) entries.push(override ?? entry);
      overrides.delete(entry.key);
    }
    for (const entry of overrides.values()) if (entry) entries.push(entry);
    resolved = new BindingSnapshot(entries);
  }
  lastSerializedBindings = raw;
  return (lastResolvedBindings = resolved);
}

export function bindingsForMode(bindings: BindingSnapshot, mode: BindingContext): BindingSnapshot {
  let modes = MODE_BINDINGS.get(bindings);
  if (!modes) MODE_BINDINGS.set(bindings, (modes = new Map()));
  const cached = modes.get(mode);
  if (cached) return cached;
  const projected = new BindingSnapshot(bindings.entries.filter((entry) => entry.mode === mode));
  modes.set(mode, projected);
  return projected;
}
