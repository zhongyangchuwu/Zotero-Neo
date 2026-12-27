// Rows are in palette order. A command without a key is still available for rebinding.
// Tutor keeps its own allowlist: new capabilities are unsafe there by default.
type Command = readonly [action: string, ...shortcuts: string[]];

const SEARCH = [
  ['openSearch', '/'],
  ['findNext', 'n'],
  ['findPrevious', 'N'],
] as const;
const HEADINGS = [
  ['prevHeading', '[s'],
  ['nextHeading', ']s'],
] as const;
const OUTLINE_FOCUS = ['focusReaderOutline', '<Space>ro'] as const;
const PANEL_FOCUS = [
  ['focusReaderMarks', '<Space>rm'],
  ['focusReaderAnnotations', '<Space>ra'],
  ['focusReaderThumbnails', '<Space>rt'],
] as const;
const SPLIT_FOCUS = [
  ['focusReaderSplitLeft', '<C-h>'],
  ['focusReaderSplitDown', '<C-j>'],
  ['focusReaderSplitUp', '<C-k>'],
  ['focusReaderSplitRight', '<C-l>'],
] as const;
const ITEM_FIND = [
  ['findAllItems', '<Space>ff'],
  ['findCollectionItems', '<Space>fc'],
] as const;
const ITEM_TAGS = [
  ['addTag', '<Space>ta'],
  ['removeTag', '<Space>tr'],
] as const;
const MEMBERSHIP = [
  ['addToCollection', '<Space>ca'],
  ['removeFromCollection', '<Space>cr'],
] as const;
const CITEKEY = ['mainYankCitekey', '<Space>yy'] as const;
const ADD_IDENTIFIER = ['mainAddByIdentifier', '<Space>ai'] as const;
const READER_PANEL = [
  OUTLINE_FOCUS,
  ...PANEL_FOCUS,
  ...HEADINGS,
  ['uiNext', 'j'],
  ['uiPrevious', 'k'],
] as const;
const PICKER_NEXT = ['<C-j>', '<C-n>', '<Down>'] as const;
const PICKER_PREVIOUS = ['<C-k>', '<C-p>', '<Up>'] as const;
const PICKER_COMMANDS = [
  ['uiFirst'],
  ['uiLast'],
  ['uiConfirm', '<Enter>', '<S-Enter>'],
  ['uiCancel', '<Esc>'],
  ['uiFocusList'],
  ['uiPreviewDown', '<C-d>'],
  ['uiPreviewUp', '<C-u>'],
  ['uiNextPane'],
  ['uiPreviousPane'],
] as const;

function main<const Id extends string, const A extends readonly Command[]>(module: Id, actions: A) {
  return { owner: { module, host: 'main' as const }, actions };
}
function reader<const Id extends string, const A extends readonly Command[]>(
  module: Id,
  actions: A,
) {
  return { owner: { module, host: 'reader' as const }, actions };
}
function surface<const A extends readonly Command[]>(...actions: A) {
  return { owner: null, actions };
}

const shared = [
  surface(
    ['openCommandPalette', ':'],
    ['openZoteroBases', '<Space>ob'],
    ['openNeoSettings', '<Space>ps'],
    ['openTutor'],
  ),
  main('notes', [['findNotes', '<Space>fn']]),
  surface(
    ['navigateBack', '<C-o>'],
    ['navigateForward', '<C-i>'],
    ['jump-trail.open', '<M-Up>', '<Space>j'],
  ),
] as const;
const extensions = main('extensions', [['managePlugins', '<Space>pp']]);
const tabs = main('workspace', [
  ['switchTab', '<Space>,'],
  ['closeCurrentTab', '<Space>q'],
  ['previousTab', 'H'],
  ['nextTab', 'L'],
]);
const visual = main('worksets', [
  ['mainSelectDown', 'j'],
  ['mainSelectUp', 'k'],
  ['mainSelectFirst', 'gg'],
  ['mainSelectLast', 'G'],
  ['mainSelectSwapEnds', 'o'],
  ['mainSelectFinish', 's'],
  ['mainSelectCancel', 'v', '<Esc>'],
]);
export type WorksetSelectAction = (typeof visual.actions)[number][0];
const nativeList = reader('reader-navigation', [...READER_PANEL, ['uiCancel', '<Esc>']]);

export const COMMAND_GROUPS = {
  'reader-normal': [
    reader('reader-navigation', [
      ['scrollDown', 'j'],
      ['scrollUp', 'k'],
      ['scrollLeft', 'zh'],
      ['scrollRight', 'zl'],
      ['prevPage', 'h'],
      ['nextPage', 'l'],
      ['firstPage', 'gg'],
      ['lastPage', 'G'],
      ['halfPageDown', '<C-d>'],
      ['halfPageUp', '<C-u>'],
      ['fullPageDown', 'zf'],
      ['fullPageUp', '<C-b>'],
      ['toggleReadingMode', '<Space>rr'],
      ['zoomIn', '+', 'zI'],
      ['zoomOut', '-', 'zO'],
      ['zoomReset', '=', 'z0'],
      ['scrollTop', 'zt'],
      ['scrollCenter', 'zz'],
      ['scrollBottom'],
      ['prevAnnotation', '[a'],
      ['nextAnnotation', ']a'],
      ...HEADINGS,
      ['prevFigure', '[f'],
      ['nextFigure', ']f'],
      ['prevTable', '[t'],
      ['nextTable', ']t'],
      ['prevBookmark', '[m'],
      ['nextBookmark', ']m'],
      ['clearSearch', '<Esc>'],
      ['toggleReaderSidebarOutline'],
      OUTLINE_FOCUS,
      ['toggleMarksExplorer'],
      ...PANEL_FOCUS,
      ...SEARCH,
    ]),
    reader('reader-hints', [
      ['followLink', 'f'],
      ['copyTarget', 'y'],
    ]),
    reader('reader-annotations', [
      ['editAnnotation', '<Enter>', '<Return>'],
      ['deleteAnnotation', 'dd'],
      ['filterYellow', 'Zy'],
      ['filterRed', 'Zr'],
      ['filterGreen', 'Zg'],
      ['filterBlue', 'Zb'],
      ['filterPurple', 'Zp'],
      ['filterClear', 'Za'],
      ['recolorYellow', 'zy'],
      ['recolorRed', 'zr'],
      ['recolorGreen', 'zg'],
      ['recolorPurple', 'zp'],
      ['yankAnnotation'],
      ['yankAnnotationComment', 'Y'],
    ]),
    reader('reader-selection', [['enterVisual', 'v']]),
    reader('workspace', [
      ...SPLIT_FOCUS,
      ['toggleReaderSplitHorizontal', '<Space>-'],
      ['toggleReaderSplitVertical', '<Space>|'],
    ]),
    ...shared,
    main('library', ITEM_FIND),
    main('tags', ITEM_TAGS),
    main('collections', MEMBERSHIP),
    tabs,
    extensions,
    // zb scrolls unless an annotation can be recolored.
    surface(['enterInsert', 'i'], ['recolorBlue', 'zb']),
    main('workspace', [['showInLibrary']]),
    reader('library', [CITEKEY]),
    main('library', [ADD_IDENTIFIER]),
  ],
  'reader-select': [
    reader('reader-selection', [
      ['flashText', 's'],
      ['openSelectionActions', 'a', '<Enter>', '<Return>'],
      ['extendDown'],
      ['extendUp'],
      ['extendLeft', 'H'],
      ['extendRight', 'L'],
      ['extendTokenBackward', 'h'],
      ['extendTokenForward', 'l'],
      ['extendTokenDown', 'j'],
      ['extendTokenUp', 'k'],
      ['extendSentenceForward', ')'],
      ['extendSentenceBackward', '('],
      ['extendParagraphForward', '}'],
      ['extendParagraphBackward', '{'],
      ['extendWordForward', 'w'],
      ['extendWordBackward', 'b'],
      ['extendLineStart', '0'],
      ['extendLineEnd', '$'],
      ['copySelection', 'y'],
      ['searchSelection', '#'],
      ['swapVisualEnds', 'o'],
      ['exitMode', 'v', '<Esc>'],
    ]),
    reader('reader-annotations', [
      ['highlightYellow', 'zy'],
      ['highlightRed', 'zr'],
      ['highlightGreen', 'zg'],
      ['highlightBlue', 'zb'],
      ['highlightPurple', 'zp'],
      ['underlineSelection'],
      ['addNote', 'za', 'i'],
    ]),
  ],
  'main-normal': [
    ...shared,
    main('library', [
      ...ITEM_FIND,
      ...SEARCH,
      ['mainQuickSearch', '<Space>fq'],
      ['mainAdvancedSearch', '<Space>fa'],
      ['mainTrashItems', 'dd', 'x'],
      ['mainRestoreTrashedItems', 'u'],
      CITEKEY,
      ADD_IDENTIFIER,
      ['mainOpenPDF', 'o'],
      ['mainActivate', '<Enter>', '<Return>'],
      ['mainNavDown', 'j'],
      ['mainNavUp', 'k'],
      ['mainNavFirst', 'gg'],
      ['mainNavLast', 'G'],
      ['mainTreeToggle', 'za'],
      ['mainTreeOpenOnly', 'zo'],
      ['mainTreeCloseOnly', 'zc'],
      ['mainTreeExpand', 'l'],
      ['mainTreeCollapse', 'h'],
      ['mainTreeParent', '<BS>'],
      ['mainTreeExpandAll', 'R'],
      ['mainTreeCollapseAll', 'M'],
    ]),
    surface(...SPLIT_FOCUS),
    tabs,
    main('worksets', [
      ['manageSelection', '<Space>ss'],
      ['mainToggleSelection', 's'],
      ['mainClearSelection', '<Space>sc'],
      ['mainEnterSelect', 'v'],
    ]),
    extensions,
    surface(
      ['openSettingsSnapshots'],
      ['mainFocusTree', 'e'],
      ['mainFocusLeft', 'wh'],
      ['mainFocusRight', 'wl'],
      ['mainFocusItems', 'ww'],
    ),
    main('tags', [
      ...ITEM_TAGS,
      ['toggleTagFilter', '<Space>tf'],
      ['clearTagFilters', '<Space>tc'],
    ]),
    main('collections', [
      ...MEMBERSHIP,
      ['findCollections'],
      ['addItemsToCurrentCollection'],
      ['moveToCollection'],
      ['moveCollection'],
      ['createCollection'],
      ['renameCollection'],
      ['deleteCollection'],
    ]),
    surface(['mainCancelTarget', '<Esc>']),
  ],
  'main-select': [visual, main('library', [['mainTrashItems']])],
  'reader-outline': [
    reader('reader-navigation', [
      ...READER_PANEL,
      ['uiParent', 'h'],
      ['uiChild', 'l'],
      ['uiConfirm'],
      ['uiCancel', '<Esc>'],
    ]),
  ],
  'reader-marks': [
    reader('reader-navigation', [
      ...READER_PANEL,
      ['uiFirst', 'gg'],
      ['uiLast', 'G'],
      ['uiConfirm', '<Enter>'],
      ['uiCancel', '<Esc>'],
      ['uiDelete', 'd'],
      ['uiClear', 'x'],
    ]),
  ],
  'reader-annotations': [nativeList],
  'reader-thumbnails': [nativeList],
  'picker-input': [
    surface(['uiNext', ...PICKER_NEXT], ['uiPrevious', ...PICKER_PREVIOUS], ...PICKER_COMMANDS),
  ],
  'picker-list': [
    surface(
      ['uiNext', ...PICKER_NEXT, 'j'],
      ['uiPrevious', ...PICKER_PREVIOUS, 'k'],
      ...PICKER_COMMANDS,
      ['uiSearch', '/'],
    ),
  ],
  'plugins-input': [surface(['uiFocusList', '<Esc>'])],
  'plugins-list': [
    surface(
      ['uiNext', 'j', '<Down>'],
      ['uiPrevious', 'k', '<Up>'],
      ['uiFirst', 'gg', '<Home>'],
      ['uiLast', 'G', '<End>'],
      ['uiPageDown', '<C-d>'],
      ['uiPageUp', '<C-u>'],
      ['uiCancel', '<Esc>', 'q'],
      ['uiSearch', '/'],
      ['pluginsRefresh', 'r'],
      ['pluginsInstall', 'i'],
      ['pluginsUpdate', 'u'],
      ['pluginsUpdateAll', 'U'],
      ['pluginsUninstall', 'x'],
      ['pluginsEnable', 'e'],
      ['pluginsDisable', 'd'],
      ['pluginsPreferences', 'p'],
      ['pluginsHomepage', 'o'],
      ['pluginsReadme', 'R'],
      ['pluginsGitLog', 'L'],
    ),
  ],
} as const;

type Context = keyof typeof COMMAND_GROUPS;
type Group<C extends Context> = (typeof COMMAND_GROUPS)[C][number];
export type ActionFor<C extends Context> = Group<C>['actions'][number][0];
export type ActionId = ActionFor<Context>;
export type CommandOwner = NonNullable<Group<Context>['owner']>;
export type ReaderAction<Id extends CommandOwner['module']> = Extract<
  Group<'reader-normal' | 'reader-select'>,
  { owner: { host: 'reader'; module: Id } }
>['actions'][number][0];

const commands = {} as Record<Context, Map<ActionId, CommandOwner | null>>;
const ordered = {} as Record<Context, readonly ActionId[]>;
const ids = new Set<ActionId>();
for (const context of Object.keys(COMMAND_GROUPS) as Context[]) {
  const index = new Map<ActionId, CommandOwner | null>();
  for (const { owner, actions } of COMMAND_GROUPS[context]) {
    for (const [action] of actions) {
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
  return commands[context]?.get(action);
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
  ...ITEM_FIND.map(([id]) => id),
  ...tabs.actions.map(([id]) => id),
  ...extensions.actions.map(([id]) => id),
  ADD_IDENTIFIER[0],
  'openTutor',
  'openNeoSettings',
  'navigateBack',
  'navigateForward',
  'jump-trail.open',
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
