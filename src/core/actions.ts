// Families containing commands also available without a default shortcut.
// Keep the Tutor allowlist independent: a new command is unsafe by default.
const SEARCH = ['openSearch', 'findNext', 'findPrevious'] as const;
const NAVIGATION = [
  'scrollDown',
  'scrollUp',
  'scrollLeft',
  'scrollRight',
  'prevPage',
  'nextPage',
  'firstPage',
  'lastPage',
  'halfPageDown',
  'halfPageUp',
  'fullPageDown',
  'fullPageUp',
  'toggleReadingMode',
  'zoomIn',
  'zoomOut',
  'zoomReset',
  'scrollTop',
  'scrollCenter',
  'scrollBottom',
  'prevAnnotation',
  'nextAnnotation',
  'prevHeading',
  'nextHeading',
  'prevFigure',
  'nextFigure',
  'prevTable',
  'nextTable',
  'prevBookmark',
  'nextBookmark',
  'clearSearch',
  'toggleReaderSidebarOutline',
  'focusReaderOutline',
  'toggleMarksExplorer',
  'focusReaderMarks',
  'focusReaderAnnotations',
  'focusReaderThumbnails',
] as const;
export const READER_NAVIGATION_ACTIONS = Object.freeze([...NAVIGATION, ...SEARCH] as const);
export const READER_SELECTION_NORMAL_ACTIONS = Object.freeze(['enterVisual'] as const);
export const READER_SELECTION_SELECT_ACTIONS = Object.freeze([
  'flashText',
  'openSelectionActions',
  'extendDown',
  'extendUp',
  'extendLeft',
  'extendRight',
  'extendTokenBackward',
  'extendTokenForward',
  'extendTokenDown',
  'extendTokenUp',
  'extendSentenceForward',
  'extendSentenceBackward',
  'extendParagraphForward',
  'extendParagraphBackward',
  'extendWordForward',
  'extendWordBackward',
  'extendLineStart',
  'extendLineEnd',
  'copySelection',
  'searchSelection',
  'swapVisualEnds',
  'exitMode',
] as const);
export const READER_ANNOTATION_SELECT_ACTIONS = Object.freeze([
  'highlightYellow',
  'highlightRed',
  'highlightGreen',
  'highlightBlue',
  'highlightPurple',
  'underlineSelection',
  'addNote',
] as const);
export const READER_ANNOTATION_NORMAL_ACTIONS = Object.freeze([
  'editAnnotation',
  'deleteAnnotation',
  'filterYellow',
  'filterRed',
  'filterGreen',
  'filterBlue',
  'filterPurple',
  'filterClear',
  'recolorYellow',
  'recolorRed',
  'recolorGreen',
  'recolorPurple',
  'yankAnnotation',
  'yankAnnotationComment',
] as const);
const SPLIT_FOCUS_ACTIONS = Object.freeze([
  'focusReaderSplitLeft',
  'focusReaderSplitDown',
  'focusReaderSplitUp',
  'focusReaderSplitRight',
] as const);
export const READER_WORKSPACE_ACTIONS = Object.freeze([
  ...SPLIT_FOCUS_ACTIONS,
  'toggleReaderSplitHorizontal',
  'toggleReaderSplitVertical',
] as const);
const ITEM_FIND_ACTIONS = Object.freeze(['findAllItems', 'findCollectionItems'] as const);
const LIBRARY_MAIN_ACTIONS = Object.freeze([
  ...ITEM_FIND_ACTIONS,
  ...SEARCH,
  'mainQuickSearch',
  'mainAdvancedSearch',
  'mainTrashItems',
  'mainRestoreTrashedItems',
  'mainYankCitekey',
  'mainAddByIdentifier',
  'mainOpenPDF',
  'mainActivate',
  'mainNavDown',
  'mainNavUp',
  'mainNavFirst',
  'mainNavLast',
  'mainTreeToggle',
  'mainTreeOpenOnly',
  'mainTreeCloseOnly',
  'mainTreeExpand',
  'mainTreeCollapse',
  'mainTreeParent',
  'mainTreeExpandAll',
  'mainTreeCollapseAll',
] as const);
const TAB_ACTIONS = Object.freeze([
  'switchTab',
  'closeCurrentTab',
  'previousTab',
  'nextTab',
] as const);
const TAG_ITEM_ACTIONS = Object.freeze(['addTag', 'removeTag'] as const);
const TAG_MAIN_ACTIONS = Object.freeze([
  ...TAG_ITEM_ACTIONS,
  'toggleTagFilter',
  'clearTagFilters',
] as const);
const COLLECTION_MEMBERSHIP_ACTIONS = Object.freeze([
  'addToCollection',
  'removeFromCollection',
] as const);
const COLLECTION_MAIN_ACTIONS = Object.freeze([
  ...COLLECTION_MEMBERSHIP_ACTIONS,
  'findCollections',
  'addItemsToCurrentCollection',
  'moveToCollection',
  'moveCollection',
  'createCollection',
  'renameCollection',
  'deleteCollection',
] as const);
const WORKSETS_MAIN_ACTIONS = Object.freeze([
  'manageSelection',
  'mainToggleSelection',
  'mainClearSelection',
  'mainEnterSelect',
] as const);
export const WORKSETS_SELECT_ACTIONS = Object.freeze([
  'mainSelectDown',
  'mainSelectUp',
  'mainSelectFirst',
  'mainSelectLast',
  'mainSelectSwapEnds',
  'mainSelectFinish',
  'mainSelectCancel',
] as const);
const READER_PANEL = [
  'focusReaderOutline',
  'focusReaderMarks',
  'focusReaderAnnotations',
  'focusReaderThumbnails',
  'prevHeading',
  'nextHeading',
  'uiNext',
  'uiPrevious',
] as const;
const NATIVE_LIST = Object.freeze([...READER_PANEL, 'uiCancel'] as const);
const PICKER_INPUT = Object.freeze([
  'uiNext',
  'uiPrevious',
  'uiFirst',
  'uiLast',
  'uiConfirm',
  'uiCancel',
  'uiFocusList',
  'uiPreviewDown',
  'uiPreviewUp',
  'uiNextPane',
  'uiPreviousPane',
] as const);

// Context membership, effective owner and invocation types come from the same ordered rows.
// A surface command has no module dependency. Tutor intentionally keeps a separate allowlist.
function main<const Id extends string, const A extends readonly string[]>(
  module: Id,
  actions: A,
  viaOpener?: true,
) {
  return { owner: { module, host: 'main' as const, viaOpener }, actions };
}
function reader<const Id extends string, const A extends readonly string[]>(
  module: Id,
  actions: A,
) {
  return { owner: { module, host: 'reader' as const }, actions };
}
function surface<const A extends readonly string[]>(...actions: A) {
  return { owner: null, actions };
}

const shared = [
  surface('openCommandPalette', 'openZoteroBases', 'openNeoSettings', 'openTutor'),
  main('notes', ['findNotes']),
  surface('navigateBack', 'navigateForward'),
] as const;
const extensions = main('extensions', ['managePlugins']);
const nativeList = reader('reader-navigation', NATIVE_LIST);
export const COMMAND_GROUPS = {
  'reader-normal': [
    reader('reader-navigation', READER_NAVIGATION_ACTIONS),
    reader('reader-hints', ['followLink', 'copyTarget']),
    reader('reader-annotations', READER_ANNOTATION_NORMAL_ACTIONS),
    reader('reader-selection', READER_SELECTION_NORMAL_ACTIONS),
    reader('workspace', READER_WORKSPACE_ACTIONS),
    ...shared,
    main('library', ITEM_FIND_ACTIONS),
    main('tags', TAG_ITEM_ACTIONS),
    main('collections', COLLECTION_MEMBERSHIP_ACTIONS),
    main('workspace', TAB_ACTIONS),
    extensions,
    // zb scrolls unless an annotation can be recolored.
    surface('enterInsert', 'recolorBlue'),
    main('workspace', ['showInLibrary']),
    reader('library', ['mainYankCitekey']),
    main('library', ['mainAddByIdentifier'], true),
  ],
  'reader-select': [
    reader('reader-selection', READER_SELECTION_SELECT_ACTIONS),
    reader('reader-annotations', READER_ANNOTATION_SELECT_ACTIONS),
  ],
  'main-normal': [
    ...shared,
    main('library', LIBRARY_MAIN_ACTIONS),
    surface(...SPLIT_FOCUS_ACTIONS),
    main('workspace', TAB_ACTIONS),
    main('worksets', WORKSETS_MAIN_ACTIONS),
    extensions,
    surface(
      'openSettingsSnapshots',
      'mainFocusTree',
      'mainFocusLeft',
      'mainFocusRight',
      'mainFocusItems',
    ),
    main('tags', TAG_MAIN_ACTIONS),
    main('collections', COLLECTION_MAIN_ACTIONS),
    surface('mainCancelTarget'),
  ],
  'main-select': [main('worksets', WORKSETS_SELECT_ACTIONS), main('library', ['mainTrashItems'])],
  'reader-outline': [
    reader('reader-navigation', [...READER_PANEL, 'uiParent', 'uiChild', 'uiConfirm', 'uiCancel']),
  ],
  'reader-marks': [
    reader('reader-navigation', [
      ...READER_PANEL,
      'uiFirst',
      'uiLast',
      'uiConfirm',
      'uiCancel',
      'uiDelete',
      'uiClear',
    ]),
  ],
  'reader-annotations': [nativeList],
  'reader-thumbnails': [nativeList],
  'picker-input': [surface(...PICKER_INPUT)],
  'picker-list': [surface(...PICKER_INPUT, 'uiSearch')],
  'plugins-input': [surface('uiFocusList')],
  'plugins-list': [
    surface(
      'uiNext',
      'uiPrevious',
      'uiFirst',
      'uiLast',
      'uiPageDown',
      'uiPageUp',
      'uiCancel',
      'uiSearch',
      'pluginsRefresh',
      'pluginsInstall',
      'pluginsUpdate',
      'pluginsUpdateAll',
      'pluginsUninstall',
      'pluginsEnable',
      'pluginsDisable',
      'pluginsPreferences',
      'pluginsHomepage',
      'pluginsReadme',
      'pluginsGitLog',
    ),
  ],
} as const;

type Context = keyof typeof COMMAND_GROUPS;
type Group<C extends Context> = (typeof COMMAND_GROUPS)[C][number];
export type ActionFor<C extends Context> = Group<C>['actions'][number];
export type ActionId = ActionFor<Context>;
export type CommandOwner = NonNullable<Group<Context>['owner']>;
export type ReaderAction<Id extends CommandOwner['module']> = Extract<
  Group<'reader-normal' | 'reader-select'>,
  { owner: { host: 'reader'; module: Id } }
>['actions'][number];

const commands = {} as Record<Context, Map<ActionId, CommandOwner | null>>;
const ordered = {} as Record<Context, readonly ActionId[]>;
const ids = new Set<ActionId>();
for (const context of Object.keys(COMMAND_GROUPS) as Context[]) {
  const index = new Map<ActionId, CommandOwner | null>();
  for (const { owner, actions } of COMMAND_GROUPS[context]) {
    for (const action of actions) {
      if (index.has(action)) throw new Error(`Duplicate contribution: ${context}:${action}`);
      index.set(action, owner);
      ids.add(action);
    }
  }
  commands[context] = index;
  ordered[context] = Object.freeze([...index.keys()]);
}
export const ACTIONS_BY_CONTEXT = Object.freeze(ordered) as {
  readonly [C in Context]: readonly ActionFor<C>[];
};
export const ACTION_IDS = Object.freeze([...ids]);
export function actionContribution(context: Context, action: ActionId) {
  return commands[context]?.get(action) ?? null;
}
export function isReaderAction<Id extends CommandOwner['module']>(
  context: 'reader-normal' | 'reader-select',
  action: ActionId,
  id: Id,
): action is ReaderAction<Id> {
  const owner = actionContribution(context, action);
  return owner?.host === 'reader' && owner.module === id;
}

// Only these operations have identical payloads on Main and Reader. A command
// with a contextual target never crosses the window boundary as a bare ID.
const WINDOW_COMMANDS = [
  ...ITEM_FIND_ACTIONS,
  ...TAB_ACTIONS,
  ...extensions.actions,
  'mainAddByIdentifier',
  'openTutor',
  'openNeoSettings',
  'navigateBack',
  'navigateForward',
] as const satisfies readonly (ActionFor<'main-normal'> & ActionFor<'reader-normal'>)[];
export type WindowCommand = (typeof WINDOW_COMMANDS)[number];
export function isWindowCommand(action: ActionId): action is WindowCommand {
  return (WINDOW_COMMANDS as readonly ActionId[]).includes(action);
}

export function isContextAction<C extends Context>(
  context: C,
  action: unknown,
): action is ActionFor<C> {
  return typeof action === 'string' && commands[context]?.has(action as ActionId) === true;
}

export function unhandledAction(value: never): never {
  throw new Error(`Unhandled action: ${String(value)}`);
}

export type FocusDirection = 'left' | 'down' | 'up' | 'right';

const FOCUS_DIRECTION_BY_ACTION: Partial<Record<ActionId, FocusDirection>> = {
  focusReaderSplitLeft: 'left',
  focusReaderSplitDown: 'down',
  focusReaderSplitUp: 'up',
  focusReaderSplitRight: 'right',
};

export function focusDirectionForAction(action: ActionId | undefined): FocusDirection | null {
  return action ? (FOCUS_DIRECTION_BY_ACTION[action] ?? null) : null;
}

export function isActionId(value: unknown): value is ActionId {
  const known: ReadonlySet<unknown> = ids;
  return known.has(value);
}
