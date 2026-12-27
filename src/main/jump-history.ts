import { showItemInLibrary, type ShowInLibraryHost } from '../operations/show-in-library';
import type { MainWindow, ReaderControllerApi } from '../core/contracts';
import type { EcosystemJumpRequest } from '../core/ecosystem-jump';
import { reportDiagnosticError, type Logger } from '../core/logging';
import { NavigationCoordinator } from '../navigation/coordinator';
import { sameStrings, type NavigationTrailSnapshot } from '../navigation/history';
import type {
  JumpTrailDetail,
  LibraryNavigationLocation,
  NavigationExecution,
  NavigationIntent,
  NavigationLocation,
  NavigationOperation,
  NavigationOutcome,
  NavigationPort,
  NavigationResult,
  TraversalAction,
} from '../core/navigation';
import type { MainPanel, MainWindowSession } from './session';
import {
  currentMainItemCursorRef,
  mainLibrarySelected,
  mainLibrarySelection,
  captureMainLibrary,
  focusMainItemsImmediately,
  mainReaderForTab,
  mainLibraryTreesAvailable,
  captureMainQuickSearchFocusClaim,
  mainScopeSelectedIDs,
  restoreMainItemCursorAnchor,
  selectMainCollection,
  mainScopeCursorID,
  selectMainScope,
  selectMainTab,
  selectedMainTabID,
  selectedMainTabInfo,
  waitForMainLibrary,
} from '../toolkit/main';
import { ReaderJumpHostAdapter, resolveEcosystemJumpItem } from '../toolkit/reader';
import type { MainNavigation } from './navigation';
import type { MainViewFilterState } from '../toolkit/main';

/** Native View capability used by history, independent of Library business actions. */
export interface MainViewOperations {
  state(window: MainWindow): MainViewFilterState;
  applyQuickSearch(window: MainWindow, text: string): Promise<boolean>;
  applyTagFilter(window: MainWindow, tags: readonly string[]): Promise<number>;
  closeAdvancedSearch(window: MainWindow): Promise<boolean>;
}

export interface LibrarySelectionOptions {
  readonly afterSelection?: () => void | Promise<void>;
}

type RestoreResult = 'stale' | { readonly restored: string } | { readonly missing: string };
type TraversalSelection =
  | { readonly count: number }
  | { readonly snapshot: NavigationTrailSnapshot; readonly index: number };

const EMPTY_TRAIL: NavigationTrailSnapshot = Object.freeze({
  locations: Object.freeze([]),
  index: -1,
  revision: -1,
});
const STALE_TRAVERSAL: NavigationExecution = {
  isCurrent: () => false,
  result: { kind: 'stale', recorded: false },
};

/** Main's host adapter for the shared per-session navigation coordinator. */
export class MainNavigationExecutor {
  readonly #logger: Logger;
  readonly #navigation: MainNavigation;
  readonly #viewActions: MainViewOperations;
  readonly #reader: Pick<ReaderControllerApi, 'captureJumpLocation' | 'restoreJumpLocation'>;
  readonly #ecosystemReader = new ReaderJumpHostAdapter();
  readonly #isSessionCurrent: (window: MainWindow, session: MainWindowSession) => boolean;
  readonly #hasLocalOverlay: (session: MainWindowSession) => boolean;
  readonly #scopeMotionSources = new WeakMap<
    MainWindowSession,
    {
      readonly focusEpoch: number;
      readonly location: LibraryNavigationLocation;
      revision: number;
      expectedScopeIDs: readonly string[];
    }
  >();

  constructor(
    logger: Logger,
    navigation: MainNavigation,
    viewActions: MainViewOperations,
    reader: Pick<ReaderControllerApi, 'captureJumpLocation' | 'restoreJumpLocation'>,
    isSessionCurrent: (window: MainWindow, session: MainWindowSession) => boolean,
    hasLocalOverlay: (session: MainWindowSession) => boolean,
  ) {
    this.#logger = logger;
    this.#navigation = navigation;
    this.#viewActions = viewActions;
    this.#reader = reader;
    this.#isSessionCurrent = isSessionCurrent;
    this.#hasLocalOverlay = hasLocalOverlay;
  }

  execute(
    window: MainWindow,
    session: MainWindowSession,
    intent: NavigationIntent,
    operation: NavigationOperation,
  ): NavigationExecution {
    const scopeMotion =
      intent.kind === 'action' &&
      (intent.action === 'mainNavDown' ||
        intent.action === 'mainNavUp' ||
        intent.action === 'mainNavFirst' ||
        intent.action === 'mainNavLast') &&
      intent.mainPanel === 'collections';
    if (scopeMotion) {
      const focusEpoch = this.#navigation.focusEpoch(session);
      const previous = this.#scopeMotionSources.get(session);
      if (
        !previous ||
        previous.focusEpoch !== focusEpoch ||
        previous.revision !== session.jumpHistory.revision ||
        previous.location.tabID !== selectedMainTabID(window) ||
        !sameStrings(previous.expectedScopeIDs, mainScopeSelectedIDs(window))
      ) {
        this.#scopeMotionSources.delete(session);
        const location = this.captureSafely(window, session);
        if (location?.kind === 'library')
          this.#scopeMotionSources.set(session, {
            focusEpoch,
            revision: session.jumpHistory.revision,
            location,
            expectedScopeIDs: location.scopeIDs,
          });
      }
    } else {
      this.#scopeMotionSources.delete(session);
    }
    const execution = this.coordinatorFor(window, session).execute(intent, operation);
    const source = this.#scopeMotionSources.get(session);
    if (scopeMotion && source) {
      if ('kind' in execution.result && execution.result.kind === 'completed') {
        source.revision = session.jumpHistory.revision;
        source.expectedScopeIDs = mainScopeSelectedIDs(window);
      } else {
        this.#scopeMotionSources.delete(session);
      }
    }
    return execution;
  }

  async navigate(
    window: MainWindow,
    session: MainWindowSession,
    request: EcosystemJumpRequest,
    targetLabel?: string,
  ): Promise<NavigationResult> {
    const { signal, source, openInNewTab } = request;
    if (signal?.aborted) return { kind: 'cancelled', recorded: false };
    if (!this.#isSessionCurrent(request.sourceWindow, session))
      return { kind: 'unavailable', recorded: false };
    const target = { ...request.target };
    const { attachmentKey, itemID, libraryID, pageIndex, left, top, rect } = target;
    if (
      typeof source !== 'string' ||
      !/^[\w-]+(?:\.[\w-]+)+$/u.test(source) ||
      !Number.isSafeInteger(libraryID) ||
      libraryID < 1 ||
      (itemID !== undefined && (!Number.isSafeInteger(itemID) || itemID < 1)) ||
      (attachmentKey !== undefined && (typeof attachmentKey !== 'string' || !attachmentKey)) ||
      (itemID === undefined && attachmentKey === undefined) ||
      (pageIndex !== undefined && (!Number.isSafeInteger(pageIndex) || pageIndex < 0)) ||
      (top !== undefined && !Number.isFinite(top)) ||
      (left !== undefined && !Number.isFinite(left)) ||
      (pageIndex === undefined &&
        (top !== undefined || left !== undefined || rect !== undefined)) ||
      (rect !== undefined &&
        (!Array.isArray(rect) ||
          rect.length !== 4 ||
          !Number.isFinite(rect[0]) ||
          !Number.isFinite(rect[1]) ||
          !Number.isFinite(rect[2]) ||
          !Number.isFinite(rect[3]) ||
          rect[2] <= rect[0] ||
          rect[3] <= rect[1] ||
          top !== undefined ||
          left !== undefined))
    )
      return { kind: 'unavailable', recorded: false };
    if (rect) target.rect = [rect[0], rect[1], rect[2], rect[3]];
    const trailSource: JumpTrailDetail['source'] | undefined =
      source === 'neo.gallery'
        ? 'Gallery'
        : source.startsWith('bases.')
          ? 'Bases'
          : source.startsWith('refs.')
            ? 'Refs'
            : pageIndex !== undefined
              ? 'PDF'
              : undefined;
    const label =
      (trailSource === 'Gallery' || trailSource === 'Refs') && typeof targetLabel === 'string'
        ? targetLabel.trim()
        : undefined;
    const destinationTrail: JumpTrailDetail | undefined = trailSource
      ? {
          source: trailSource,
          ...(label && { label }),
          ...(target.rect && { rect: target.rect }),
          ...(pageIndex !== undefined && { pageIndex }),
        }
      : undefined;
    let origin: NavigationLocation | null;
    const execution = this.execute(
      window,
      session,
      { kind: 'ecosystem-jump', source, destinationTrail, isCurrent: () => !signal?.aborted },
      {
        dispatch: 'serial-navigation',
        capture: () => (origin = this.captureSafely(window, session)),
        start: async (attempt) => {
          const sourceTabID = origin?.tabID;
          if (!sourceTabID || selectedMainTabID(window) !== sourceTabID)
            return { kind: 'unavailable' };
          const item = await resolveEcosystemJumpItem(target);
          if (!attempt.isCurrent() || selectedMainTabID(window) !== sourceTabID)
            return { kind: 'stale' };
          if (!item) return { kind: 'unavailable' };

          let destination: NavigationLocation | null;
          if (item.attachment) {
            destination = await this.#ecosystemReader.navigateJump(
              window,
              item.itemID,
              target,
              openInNewTab === true,
              attempt.isCurrent,
            );
          } else {
            if (pageIndex !== undefined || openInNewTab) return { kind: 'unavailable' };
            const host = mainLibrarySelection(window, attempt.isCurrent);
            if (!(await host?.selectItem?.(item.itemID))) return { kind: 'unavailable' };
            if (!attempt.isCurrent()) return { kind: 'stale' };
            destination = this.captureSafely(window, session, 'items');
            if (
              destination?.kind !== 'library' ||
              destination.cursor?.libraryID !== libraryID ||
              destination.cursor.itemID !== item.itemID
            )
              return { kind: 'unavailable' };
            if (!this.#navigation.focusPanel(window, session, 'items'))
              return { kind: 'unavailable' };
            focusMainItemsImmediately(window);
          }
          if (!attempt.isCurrent()) return { kind: 'stale' };
          if (!destination || selectedMainTabID(window) !== destination.tabID)
            return { kind: 'unavailable' };
          if (destination.tabID !== sourceTabID) this.#navigation.afterTabSwitch(window);
          if (!attempt.isCurrent() || selectedMainTabID(window) !== destination.tabID)
            return { kind: 'stale' };
          return { kind: 'completed', evidence: 'settled-change', destination };
        },
      },
    );
    const result = await execution.result;
    return result.kind === 'stale' && signal?.aborted
      ? { kind: 'cancelled', recorded: false }
      : result;
  }

  port(window: MainWindow, session: MainWindowSession): NavigationPort {
    return this.coordinatorFor(window, session);
  }

  private coordinatorFor(window: MainWindow, session: MainWindowSession): NavigationCoordinator {
    if (session.navigationCoordinator) return session.navigationCoordinator;
    const coordinator = new NavigationCoordinator(session.jumpHistory, {
      capture: (operation, phase) =>
        this.captureSafely(
          window,
          session,
          phase === 'destination' ? operation.destinationPanel : undefined,
        ),
      isCurrent: () => this.#isSessionCurrent(window, session),
      onError: (error) => reportDiagnosticError(this.#logger, 'navigation execution failed', error),
      onTraversalCommitted: (action) =>
        this.#navigation.status(session, action === 'navigateBack' ? '✓ Back' : '✓ Forward'),
    });
    session.navigationCoordinator = coordinator;
    return coordinator;
  }

  capture(
    window: MainWindow,
    session: MainWindowSession,
    destinationPanel?: MainPanel,
  ): NavigationLocation | null {
    const tabID = selectedMainTabID(window);
    if (!tabID) return null;

    const tabInfo = selectedMainTabInfo(window);
    if (mainReaderForTab(tabID) || tabInfo?.type?.startsWith('reader')) {
      return (
        this.#reader.captureJumpLocation(tabID, tabInfo?.data?.itemID) ?? {
          kind: 'tab',
          tabID,
          trail: { source: 'PDF' },
        }
      );
    }
    if (!mainLibrarySelected(window)) {
      if (tabInfo?.type === 'neo-visuals')
        return { kind: 'tab', tabID, trail: { source: 'Gallery' } };
      if (tabInfo?.type === 'zoterobases')
        return { kind: 'tab', tabID, trail: { source: 'Bases' } };
      return { kind: 'tab', tabID };
    }

    if (!mainLibraryTreesAvailable(window)) return null;
    const view = this.#viewActions.state(window);
    return {
      kind: 'library',
      tabID,
      scopeIDs: mainScopeSelectedIDs(window),
      quickSearchText: view.quickSearchText,
      tags: [...view.tags],
      advancedSearch: view.advancedSearch,
      cursor: currentMainItemCursorRef(window),
      panel:
        destinationPanel ??
        (this.#hasLocalOverlay(session)
          ? session.activePanel
          : this.#navigation.panel(window, session)),
    };
  }

  private captureSafely(
    window: MainWindow,
    session: MainWindowSession,
    destinationPanel?: MainPanel,
  ): NavigationLocation | null {
    try {
      return this.capture(window, session, destinationPanel);
    } catch (error) {
      this.#logger.debug(`jump history snapshot failed: ${String(error)}`);
      return null;
    }
  }

  librarySelection(
    itemID: number,
    host: ShowInLibraryHost | undefined,
    options: LibrarySelectionOptions = {},
  ): NavigationOperation {
    return {
      dispatch: 'serial-navigation',
      destinationPanel: 'items',
      start: async (attempt): Promise<NavigationOutcome> => {
        await showItemInLibrary(itemID, host);
        if (!attempt.isCurrent()) return { kind: 'stale' };
        await options.afterSelection?.();
        if (!attempt.isCurrent()) return { kind: 'stale' };
        return { kind: 'completed', evidence: 'settled-change' };
      },
    };
  }

  collectionSelection(
    window: MainWindow,
    session: MainWindowSession,
    collectionID: number,
  ): NavigationOperation {
    return this.scopeSelection(window, session, (isCurrent) =>
      selectMainCollection(window, collectionID, isCurrent),
    );
  }

  scopeActivation(window: MainWindow, session: MainWindowSession): NavigationOperation {
    const id = mainScopeCursorID(window);
    const operation = this.scopeSelection(window, session, (isCurrent) =>
      id ? selectMainScope(window, id, isCurrent) : Promise.resolve(false),
    );
    const source = this.#scopeMotionSources.get(session);
    if (
      !source ||
      source.focusEpoch !== this.#navigation.focusEpoch(session) ||
      source.revision !== session.jumpHistory.revision ||
      source.location.tabID !== selectedMainTabID(window) ||
      !sameStrings(source.expectedScopeIDs, mainScopeSelectedIDs(window))
    )
      return operation;

    // Native single-scope j/k already changed the view; Enter commits the whole visit.
    let capturedSource = false;
    return {
      ...operation,
      capture: () => {
        if (!capturedSource) {
          capturedSource = true;
          return source.focusEpoch === this.#navigation.focusEpoch(session) &&
            source.location.tabID === selectedMainTabID(window) &&
            sameStrings(source.expectedScopeIDs, mainScopeSelectedIDs(window))
            ? source.location
            : this.captureSafely(window, session);
        }
        return this.captureSafely(window, session, 'items');
      },
    };
  }

  private scopeSelection(
    window: MainWindow,
    session: MainWindowSession,
    select: (isCurrent: () => boolean) => Promise<boolean>,
  ): NavigationOperation {
    const tabID = selectedMainTabID(window);
    const ownsView = captureMainLibrary(window);
    return {
      dispatch: 'serial-navigation',
      destinationPanel: 'items',
      start: async (attempt): Promise<NavigationOutcome> => {
        const isCurrent = (): boolean =>
          attempt.isCurrent() && ownsView() && selectedMainTabID(window) === tabID;
        if (!isCurrent()) return { kind: 'stale' };
        const selected = await select(isCurrent);
        if (!isCurrent()) return { kind: 'stale' };
        if (!selected || !this.#navigation.focusPanel(window, session, 'items'))
          return { kind: 'unavailable' };
        focusMainItemsImmediately(window);
        return isCurrent() ? { kind: 'completed', evidence: 'settled-change' } : { kind: 'stale' };
      },
    };
  }

  /** Read the actual departure point for display without changing the recorded branch. */
  trail(window: MainWindow, session: MainWindowSession): NavigationTrailSnapshot {
    if (!this.#isSessionCurrent(window, session)) return EMPTY_TRAIL;
    const tabID = selectedMainTabID(window);
    const current = this.captureSafely(window, session);
    const fallback =
      !current && !session.jumpHistory.locations.length && tabID && mainLibrarySelected(window)
        ? ({ kind: 'tab', tabID, trail: { source: 'Library' } } as const)
        : null;
    if (!this.#isSessionCurrent(window, session) || selectedMainTabID(window) !== tabID)
      return EMPTY_TRAIL;
    return session.jumpHistory.trail(current ?? fallback, tabID);
  }

  jumpTo(
    window: MainWindow,
    session: MainWindowSession,
    snapshot: NavigationTrailSnapshot,
    targetIndex: number,
  ): NavigationExecution {
    const action = targetIndex < snapshot.index ? 'navigateBack' : 'navigateForward';
    return this.traverseLocation(window, session, action, { snapshot, index: targetIndex });
  }

  traverse(
    window: MainWindow,
    session: MainWindowSession,
    action: TraversalAction,
    count = 1,
  ): NavigationExecution {
    this.#scopeMotionSources.delete(session);
    return this.traverseLocation(window, session, action, { count });
  }

  private traverseLocation(
    window: MainWindow,
    session: MainWindowSession,
    action: TraversalAction,
    selection: TraversalSelection,
  ): NavigationExecution {
    if (!this.#isSessionCurrent(window, session)) return STALE_TRAVERSAL;
    const backwards = action === 'navigateBack';
    const exact = 'snapshot' in selection;
    const history = session.jumpHistory;
    return this.coordinatorFor(window, session).traverse(action, ({ isCurrent }) => {
      if (!isCurrent()) return { kind: 'stale' };
      const tabID = selectedMainTabID(window);
      if (exact && !history.isTrailCurrent(selection.snapshot, tabID)) return { kind: 'stale' };
      // A live, unrecorded tab or split is projected just after the history cursor.
      // The forward branch still addresses the original, unchanged stack.
      const targetIndex = exact
        ? selection.index -
          (selection.snapshot.index > history.index && selection.index > selection.snapshot.index
            ? 1
            : 0)
        : Math.max(
            0,
            Math.min(
              history.locations.length - 1,
              history.index + (backwards ? -1 : 1) * Math.max(1, Math.trunc(selection.count)),
            ),
          );
      if (exact) {
        if (
          !Number.isInteger(selection.index) ||
          selection.index < 0 ||
          selection.index >= selection.snapshot.locations.length
        )
          return { kind: 'unavailable' };
        if (selection.index === selection.snapshot.index) return { kind: 'unchanged' };
      }
      const target = history.locations[targetIndex];
      if (!target || (!exact && targetIndex === history.index)) {
        if (isCurrent())
          this.#navigation.status(
            session,
            backwards ? '✗ No earlier location' : '✗ No later location',
          );
        return { kind: 'unavailable' };
      }
      const departure = this.captureSafely(window, session);
      if (!isCurrent() || selectedMainTabID(window) !== tabID) return { kind: 'stale' };
      if (exact && !history.isTrailCurrent(selection.snapshot, tabID)) return { kind: 'stale' };
      this.#scopeMotionSources.delete(session);

      return this.restoreLocation(window, session, target, isCurrent).then(
        (result) => {
          if (result === 'stale' || !isCurrent()) return { kind: 'stale' } as const;
          if ('missing' in result) {
            this.#navigation.status(
              session,
              `→ ${backwards ? 'Back' : 'Forward'} partial · missing ${result.missing}`,
              3200,
            );
            return { kind: 'unavailable' } as const;
          }
          const readerRemap =
            target.kind === 'reader' && target.tabID !== result.restored
              ? { location: target, tabID: result.restored }
              : undefined;
          return {
            kind: 'completed',
            evidence: 'managed-final',
            targetIndex,
            departure,
            readerRemap,
            isDestinationCurrent: () =>
              selectedMainTabID(window) === result.restored &&
              (!exact || history.isTrailCurrent(selection.snapshot, tabID)),
          } as const;
        },
        (error: unknown) => {
          this.#logger.debug(`jump history restore failed: ${String(error)}`);
          if (!isCurrent()) return { kind: 'stale' } as const;
          this.#navigation.status(
            session,
            `→ ${backwards ? 'Back' : 'Forward'} partial · missing host state`,
            3200,
          );
          return { kind: 'unavailable' } as const;
        },
      );
    });
  }

  private async restoreLocation(
    window: MainWindow,
    session: MainWindowSession,
    location: NavigationLocation,
    isCurrent: () => boolean,
  ): Promise<RestoreResult> {
    if (location.kind === 'reader') {
      const tabID = await this.#reader.restoreJumpLocation(window, location, isCurrent);
      if (!isCurrent()) return 'stale';
      if (!tabID) return { missing: 'Reader location' };
      if (selectedMainTabID(window) !== tabID) return 'stale';
      // The coordinator remaps only after the exact attachment and pane have settled.
      this.#navigation.afterTabSwitch(window);
      return { restored: tabID };
    }
    if (!selectMainTab(window, location.tabID)) return { missing: 'tab' };
    this.#navigation.afterTabSwitch(window);
    if (!isCurrent() || selectedMainTabID(window) !== location.tabID) return 'stale';
    if (location.kind === 'tab') return { restored: location.tabID };
    const ready = await waitForMainLibrary(window, location.tabID);
    if (!isCurrent() || selectedMainTabID(window) !== location.tabID) return 'stale';
    if (!ready) return { missing: 'library view' };
    const ownsView = captureMainLibrary(window);
    const claimed = captureMainQuickSearchFocusClaim(window);
    const current = () =>
      isCurrent() && ownsView() && selectedMainTabID(window) === location.tabID && !claimed();
    const inScope = () => current() && sameStrings(mainScopeSelectedIDs(window), location.scopeIDs);
    const view = this.#viewActions;
    // Each step must land on its requested state in the same view before the next
    // native write. A refused or partial restore never advances the history cursor.
    let step = 'scope';
    try {
      if (!(await selectMainScope(window, location.scopeIDs, current)))
        return current() ? { missing: step } : 'stale';
      if (!inScope()) return 'stale';
      // Closing Advanced afterward would also remove a structured Quick Search
      // predicate, since Zotero stores both in the same native filter.
      step = 'Advanced Search';
      if (!location.advancedSearch && view.state(window).advancedSearch) {
        if (!(await view.closeAdvancedSearch(window)))
          return current() ? { missing: step } : 'stale';
        if (!inScope()) return 'stale';
        if (view.state(window).advancedSearch) return { missing: step };
      }
      step = 'Quick Search';
      const applied = await view.applyQuickSearch(window, location.quickSearchText);
      if (!inScope()) return 'stale';
      if (!applied || view.state(window).quickSearchText !== location.quickSearchText)
        return { missing: step };
      step = 'tags';
      await view.applyTagFilter(window, location.tags);
      if (!inScope()) return 'stale';
      const filters = view.state(window);
      if (!sameStrings(filters.tags, location.tags)) return { missing: step };
      step = 'Advanced Search';
      if (filters.advancedSearch !== location.advancedSearch) return { missing: step };
      step = 'Cursor';
      if (location.cursor && !restoreMainItemCursorAnchor(window, location.cursor))
        return { missing: step };
      if (!inScope()) return 'stale';
      const cursor = currentMainItemCursorRef(window);
      if (
        cursor?.libraryID !== location.cursor?.libraryID ||
        cursor?.itemID !== location.cursor?.itemID
      )
        return { missing: step };
      step = 'focus';
      if (!this.#navigation.focusPanel(window, session, location.panel)) return { missing: step };
      if (!current()) return 'stale';
      if (location.panel === 'items') focusMainItemsImmediately(window);
      if (!current()) return 'stale';
      return this.#navigation.panel(window, session) === location.panel
        ? { restored: location.tabID }
        : { missing: step };
    } catch (error) {
      this.#logger.debug(`jump history ${step} restore failed: ${String(error)}`);
      return current() ? { missing: step } : 'stale';
    }
  }
}
