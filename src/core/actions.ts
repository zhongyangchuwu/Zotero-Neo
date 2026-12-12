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
export const SHARED_COMMANDS = Object.freeze([
  'openCommandPalette',
  'openZoteroBases',
  'openNeoSettings',
  'openTutor',
  'findNotes',
  'navigateBack',
  'navigateForward',
] as const);

export const ACTION_IDS = Object.freeze([
  ...NAVIGATION,
  ...READER_HINT_ACTIONS,
  ...READER_SELECTION_NORMAL_ACTIONS,
  ...READER_SELECTION_SELECT_ACTIONS,
  ...READER_ANNOTATION_NORMAL_ACTIONS,
  ...READER_ANNOTATION_SELECT_ACTIONS,
  ...READER_WORKSPACE_ACTIONS,
  ...LIBRARY_MAIN_ACTIONS,
  ...TAG_MAIN_ACTIONS,
  ...COLLECTION_MAIN_ACTIONS,
  ...WORKSETS_MAIN_ACTIONS,
  ...WORKSETS_SELECT_ACTIONS,
  ...TAB_ACTIONS,
  ...SHARED_COMMANDS,
  'enterInsert',
  'recolorBlue',
  'mainCancelTarget',
  'mainFocusTree',
  'mainFocusLeft',
  'mainFocusRight',
  'mainFocusItems',
  'managePlugins',
  'openSettingsSnapshots',
  'showInLibrary',
  'uiNext',
  'uiPrevious',
  'uiFirst',
  'uiLast',
  'uiParent',
  'uiChild',
  'uiConfirm',
  'uiCancel',
  'uiDelete',
  'uiClear',
  'uiSearch',
  'uiFocusList',
  'uiPreviewDown',
  'uiPreviewUp',
  'uiNextPane',
  'uiPreviousPane',
  'uiPageDown',
  'uiPageUp',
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
] as const);

export type ActionId = (typeof ACTION_IDS)[number];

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

const ACTION_ID_SET = new Set<unknown>(ACTION_IDS);

export function isActionId(value: unknown): value is ActionId {
  return ACTION_ID_SET.has(value);
}
