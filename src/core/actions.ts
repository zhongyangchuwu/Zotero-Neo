// The same immutable families drive registration, capability checks and the ID
// union. Keep the practice allowlist independent: a new command is unsafe by default.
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
export const READER_HINT_ACTIONS = Object.freeze(['followLink', 'copyTarget'] as const);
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
export const SPLIT_FOCUS_ACTIONS = Object.freeze([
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
export const ITEM_FIND_ACTIONS = Object.freeze(['findAllItems', 'findCollectionItems'] as const);
export const LIBRARY_MAIN_ACTIONS = Object.freeze([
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
export const TAB_ACTIONS = Object.freeze([
  'switchTab',
  'closeCurrentTab',
  'previousTab',
  'nextTab',
] as const);
export const TAG_ITEM_ACTIONS = Object.freeze(['addTag', 'removeTag'] as const);
export const TAG_MAIN_ACTIONS = Object.freeze([
  ...TAG_ITEM_ACTIONS,
  'toggleTagFilter',
  'clearTagFilters',
] as const);
export const COLLECTION_MEMBERSHIP_ACTIONS = Object.freeze([
  'addToCollection',
  'removeFromCollection',
] as const);
export const COLLECTION_MAIN_ACTIONS = Object.freeze([
  ...COLLECTION_MEMBERSHIP_ACTIONS,
  'findCollections',
  'addItemsToCurrentCollection',
  'moveToCollection',
  'moveCollection',
  'createCollection',
  'renameCollection',
  'deleteCollection',
] as const);
export const WORKSETS_MAIN_ACTIONS = Object.freeze([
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
const SHARED_COMMANDS = [
  'openCommandPalette',
  'openZoteroBases',
  'openNeoSettings',
  'openTutor',
  'findNotes',
  'navigateBack',
  'navigateForward',
] as const;
export const EXTENSIONS_SURFACE_ACTIONS = Object.freeze(['managePlugins'] as const);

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

/** Ordered settings catalog and executor domains. A command exists only in its listed contexts. */
export const ACTIONS_BY_CONTEXT = Object.freeze({
  'reader-normal': Object.freeze([
    ...READER_NAVIGATION_ACTIONS,
    ...READER_HINT_ACTIONS,
    ...READER_ANNOTATION_NORMAL_ACTIONS,
    ...READER_SELECTION_NORMAL_ACTIONS,
    ...READER_WORKSPACE_ACTIONS,
    ...SHARED_COMMANDS,
    ...ITEM_FIND_ACTIONS,
    ...TAG_ITEM_ACTIONS,
    ...COLLECTION_MEMBERSHIP_ACTIONS,
    ...TAB_ACTIONS,
    ...EXTENSIONS_SURFACE_ACTIONS,
    'enterInsert',
    // zb scrolls to the bottom unless there is an annotation to recolor.
    'recolorBlue',
    'showInLibrary',
    'mainYankCitekey',
    'mainAddByIdentifier',
  ] as const),
  'reader-select': Object.freeze([
    ...READER_SELECTION_SELECT_ACTIONS,
    ...READER_ANNOTATION_SELECT_ACTIONS,
  ] as const),
  'main-normal': Object.freeze([
    ...SHARED_COMMANDS,
    ...LIBRARY_MAIN_ACTIONS,
    ...SPLIT_FOCUS_ACTIONS,
    ...TAB_ACTIONS,
    ...WORKSETS_MAIN_ACTIONS,
    ...EXTENSIONS_SURFACE_ACTIONS,
    'openSettingsSnapshots',
    'mainFocusTree',
    'mainFocusLeft',
    'mainFocusRight',
    'mainFocusItems',
    ...TAG_MAIN_ACTIONS,
    ...COLLECTION_MAIN_ACTIONS,
    'mainCancelTarget',
  ] as const),
  // Trash is explicitly bindable here; Visual never inherits a Normal key.
  'main-select': Object.freeze([...WORKSETS_SELECT_ACTIONS, 'mainTrashItems'] as const),
  'reader-outline': Object.freeze([
    ...READER_PANEL,
    'uiParent',
    'uiChild',
    'uiConfirm',
    'uiCancel',
  ] as const),
  'reader-marks': Object.freeze([
    ...READER_PANEL,
    'uiFirst',
    'uiLast',
    'uiConfirm',
    'uiCancel',
    'uiDelete',
    'uiClear',
  ] as const),
  'reader-annotations': NATIVE_LIST,
  'reader-thumbnails': NATIVE_LIST,
  'picker-input': PICKER_INPUT,
  'picker-list': Object.freeze([...PICKER_INPUT, 'uiSearch'] as const),
  'plugins-input': Object.freeze(['uiFocusList'] as const),
  'plugins-list': Object.freeze([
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
  ] as const),
});

type Context = keyof typeof ACTIONS_BY_CONTEXT;
export type ActionFor<C extends Context> = (typeof ACTIONS_BY_CONTEXT)[C][number];
export type ActionId = ActionFor<Context>;

// Only these operations have identical payloads on Main and Reader. A command
// with a contextual target never crosses the window boundary as a bare ID.
const WINDOW_COMMANDS = [
  ...ITEM_FIND_ACTIONS,
  ...TAB_ACTIONS,
  ...EXTENSIONS_SURFACE_ACTIONS,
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
  const actions: readonly unknown[] = ACTIONS_BY_CONTEXT[context];
  return actions.includes(action);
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

const ids = new Set<ActionId>();
for (const actions of Object.values(ACTIONS_BY_CONTEXT))
  for (const action of actions) ids.add(action);
export const ACTION_IDS = Object.freeze([...ids]);

export function isActionId(value: unknown): value is ActionId {
  const known: ReadonlySet<unknown> = ids;
  return known.has(value);
}
