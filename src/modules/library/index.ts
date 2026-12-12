import type { Cleanup } from '../../core/cleanup';
import type { MainWindow } from '../../core/contracts';
import type { ItemTargetSet } from '../../core/item-target';
import type { Logger } from '../../core/logging';
import type { ModuleScope } from '../../core/module-host';
import type { KeyGuideLanguage } from '../../core/key-guide';
import type { MainCurrentTarget, MainSelectionSource } from '../../main/action-targets';
import type { PickerOpenOptions } from '../../main/picker/types';
import type {
  MainPanelNavigationAction,
  NavigationExecution,
  NavigationIntent,
  NavigationOperation,
  NavigationResult,
  NavigationSurface,
} from '../../core/navigation';
import { copyCitekeys } from '../../operations/citekeys';
import {
  focusMainQuickSearch,
  mainTreeFocused,
  openMainAdvancedSearch,
  openMainIdentifierLookup,
  type MainTreePanel as MainPanel,
} from '../../toolkit/main';
import { t } from '../../i18n';
import { batchStatus } from '../../i18n/batch-result';
import { createItemsProvider } from './items-provider';
import { MainLocalFind } from './local-find';
import { LibraryNavigation } from './navigation';

export interface LibraryModuleHost {
  readonly window: MainWindow;
  readonly logger: Logger;
  readonly status: (message: string, milliseconds?: number) => void;
  readonly language: () => KeyGuideLanguage;
  readonly panel: () => MainPanel;
  readonly focusPanel: (panel: MainPanel) => boolean;
  readonly themeRoot: (root: HTMLElement) => Cleanup;
  readonly leaveVisual: () => void;
  readonly prepareQuickSearch: () => void;
  readonly prepareIdentifierLookup: () => void;
  readonly choose: (kind: 'all' | 'collection', options: PickerOpenOptions) => Cleanup | null;
  readonly selectItem: (
    itemID: number,
    intent: NavigationIntent & {
      readonly kind: 'action';
      readonly action: 'findAllItems' | 'findCollectionItems';
      readonly isCurrent: () => boolean;
    },
  ) => Promise<NavigationResult>;
  readonly executeNavigation: (
    intent: NavigationIntent,
    operation: NavigationOperation,
  ) => NavigationExecution;
  readonly scopeActivation: () => NavigationOperation;
}

interface LibraryTrashRequest {
  readonly selection: MainSelectionSource | null;
  readonly currentTarget?: MainCurrentTarget | null;
  readonly afterTrash?: () => void;
}

type MotionDirection = 1 | -1 | 'first' | 'last';
type YankCitekeys = (targets: ItemTargetSet<'main'>) => boolean;
export type LibraryModule = ReturnType<typeof createLibraryModule>;

/** Owns one Main window's Library workflows; shared navigation and input stay with the Surface. */
export function createLibraryModule(scope: ModuleScope, ports: LibraryModuleHost) {
  const status = (message: string, milliseconds?: number) => {
    if (scope.isCurrent()) ports.status(message, milliseconds);
  };
  const isCurrent = () => scope.isCurrent();
  const navigation = new LibraryNavigation({
    window: ports.window,
    logger: ports.logger,
    status,
    panel: ports.panel,
    focusPanel: ports.focusPanel,
    isCurrent,
  });
  const execute = (intent: NavigationIntent, operation: NavigationOperation) =>
    ports.executeNavigation({ ...intent, isCurrent }, operation);
  const localFind = new MainLocalFind({
    window: ports.window,
    status,
    themeRoot: ports.themeRoot,
    isCurrent,
    navigate: (cause, move) => {
      execute(
        { ...cause, surface: 'main' },
        {
          dispatch: 'inline',
          start: () => ({
            kind: 'immediate',
            outcome: move()
              ? { kind: 'completed', evidence: 'settled-change' }
              : { kind: 'unchanged' },
          }),
        },
      );
    },
  });
  const choose = scope.latest();
  scope.add(() => localFind.close(false));
  const search = (direction?: 1 | -1) => {
    if (!mainTreeFocused(ports.window, 'items')) {
      status('✗ Focus the items list first');
      return;
    }
    ports.leaveVisual();
    if (!scope.isCurrent()) return;
    if (direction) localFind.repeat(direction);
    else localFind.open();
  };
  const quickSearch = () => {
    ports.leaveVisual();
    if (!scope.isCurrent()) return;
    ports.prepareQuickSearch();
    if (scope.isCurrent() && !focusMainQuickSearch(ports.window))
      status('✗ Quick Search is unavailable in this view');
  };
  const advancedSearch = () => {
    ports.leaveVisual();
    if (!scope.isCurrent()) return;
    void openMainAdvancedSearch(ports.window)
      .then((opened) => {
        if (!opened) status('✗ Advanced Search is unavailable');
      })
      .catch((error) => {
        ports.logger.debug(`open Advanced Search failed: ${String(error)}`);
        status('✗ Unable to open Advanced Search');
      });
  };
  const contexts = ['main-normal', 'reader-normal'] as const;
  const bindFind = (kind: 'all' | 'collection') => {
    const action = kind === 'all' ? 'findAllItems' : 'findCollectionItems';
    return scope.bind<NavigationSurface>(contexts, action, (surface) =>
      choose((isCurrent, onClose) =>
        ports.choose(kind, {
          source: createItemsProvider(ports.window, kind, ports.language()),
          onClose,
          confirm: async (candidate) => {
            if (!isCurrent()) return;
            const result = await ports.selectItem(Number(candidate.id), {
              kind: 'action',
              action,
              surface,
              isCurrent,
            });
            if (result.kind === 'failed') throw result.error;
            if (result.kind === 'unavailable') throw new Error('Library selection is unavailable');
          },
        }),
      ),
    );
  };
  const find = { all: bindFind('all'), collection: bindFind('collection') };
  const identifier = scope.bind<void>(contexts, 'mainAddByIdentifier', () => {
    ports.prepareIdentifierLookup();
    if (!scope.isCurrent()) return;
    try {
      if (!openMainIdentifierLookup(ports.window))
        status(t('status.identifierLookupUnavailable', ports.language()));
    } catch (error) {
      ports.logger.debug(`add by identifier failed: ${String(error)}`);
      status(t('status.identifierLookupFailed', ports.language()));
    }
  });
  const yank: YankCitekeys = scope.bind('main-normal', 'mainYankCitekey', (targets) =>
    status(batchStatus('citekeys', copyCitekeys(targets, ports.logger), ports.language())),
  );
  const open = (item: Zotero.Item | null, action: 'mainOpenPDF' | 'mainActivate') => {
    execute(
      action === 'mainOpenPDF'
        ? { kind: 'action', action, surface: 'main', mainPanel: ports.panel() }
        : { kind: 'action', action, surface: 'main' },
      {
        dispatch: 'serial-navigation',
        start: (attempt) => ({
          kind: 'deferred',
          settled: navigation
            .openPDF(item, () => scope.isCurrent() && attempt.isCurrent(), ports.language())
            .then((opened) =>
              opened ? { kind: 'completed', evidence: 'settled-change' } : { kind: 'unchanged' },
            ),
        }),
      },
    );
  };
  const openItem = scope.bind<Zotero.Item | null>('main-normal', 'mainOpenPDF', (item) =>
    open(item, 'mainOpenPDF'),
  );
  const activate = scope.bind<Zotero.Item | null>('main-normal', 'mainActivate', (item) => {
    if (ports.panel() === 'collections')
      execute({ kind: 'action', action: 'mainActivate', surface: 'main' }, ports.scopeActivation());
    else open(item, 'mainActivate');
  });
  const trash = (request: LibraryTrashRequest): void => {
    void navigation
      .trashSelectedItems(request.selection, request.currentTarget, ports.language())
      .then((trashed) => {
        if (trashed && scope.isCurrent()) request.afterTrash?.();
      });
  };
  const trashItems = scope.bind(['main-normal', 'main-select'], 'mainTrashItems', trash);
  const motion =
    (action: Exclude<MainPanelNavigationAction, 'mainOpenPDF'>, direction: MotionDirection) =>
    (count: number, repeat: boolean) => {
      const step = direction === 1 || direction === -1;
      execute(
        { kind: 'action', action, surface: 'main', mainPanel: ports.panel() },
        {
          dispatch: 'inline',
          admission: step ? 'motion' : undefined,
          start: () => ({
            kind: 'immediate',
            outcome: navigation.navigate(direction, count, step && repeat)
              ? { kind: 'completed', evidence: 'settled-change' }
              : { kind: 'unchanged' },
          }),
        },
      );
    };
  // Commands that need no captured target use their binding ID directly. The table
  // both declares the contribution and runs it; there is no second controller switch.
  const commands = {
    openSearch: () => search(),
    findNext: () => search(1),
    findPrevious: () => search(-1),
    mainQuickSearch: quickSearch,
    mainAdvancedSearch: advancedSearch,
    mainRestoreTrashedItems: () => navigation.restoreLastTrashedItems(ports.language()),
    mainNavDown: motion('mainNavDown', 1),
    mainNavUp: motion('mainNavUp', -1),
    mainNavFirst: motion('mainNavFirst', 'first'),
    mainNavLast: motion('mainNavLast', 'last'),
    mainTreeToggle: () => navigation.toggleTree(),
    mainTreeOpenOnly: () => navigation.openTree(),
    mainTreeCloseOnly: () => navigation.closeTree(),
    mainTreeExpand: () => navigation.expandTree(),
    mainTreeCollapse: () => navigation.collapseTree(),
    mainTreeParent: () => navigation.parentTree(),
    mainTreeExpandAll: () => navigation.expandAll(),
    mainTreeCollapseAll: () => navigation.collapseAll(),
  };
  type Command = keyof typeof commands;
  const dispatch = scope.bindGroup(
    [['main-normal', Object.keys(commands) as Command[]]],
    (action: Command, count: number, repeat: boolean) => commands[action](count, repeat),
  );
  return {
    get isLocalFindOpen() {
      return scope.isCurrent() && localFind.isOpen;
    },
    handleLocalFindKey: (event: KeyboardEvent) => {
      if (scope.isCurrent()) localFind.handleKey(event);
    },
    closeLocalFind: () => {
      if (scope.isCurrent()) localFind.close();
    },
    dispatch,
    findItems: (kind: 'all' | 'collection', surface: NavigationSurface) => find[kind](surface),
    addByIdentifier: identifier,
    yankCitekeys: yank,
    openItem,
    activate,
    trash: trashItems,
  };
}
