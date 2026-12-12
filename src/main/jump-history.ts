import { showItemInLibrary, type ShowInLibraryHost } from '../operations/show-in-library';
import type { MainWindow, ReaderControllerApi } from '../core/contracts';
import { reportDiagnosticError, type Logger } from '../core/logging';
import { NavigationCoordinator } from '../navigation/coordinator';
import type {
  LibraryNavigationLocation,
  NavigationExecution,
  NavigationIntent,
  NavigationLocation,
  NavigationOperation,
  NavigationOutcome,
  NavigationPort,
  NavigationSurface,
  TraversalAction,
} from '../core/navigation';
import type { MainPanel, MainWindowSession } from './session';
import {
  currentMainItemCursorRef,
  mainLibrarySelected,
  captureMainLibrary,
  focusMainItemsImmediately,
  mainReaderForTab,
  mainLibraryTreesAvailable,
  captureMainQuickSearchFocusClaim,
  mainScopeSelectedIDs,
  restoreMainItemCursorAnchor,
  restoreMainScopeIDs,
  selectMainCollection,
  mainScopeCursorID,
  selectMainScope,
  selectMainTab,
  selectedMainTabID,
  selectedMainTabInfo,
  waitForMainItemView,
} from '../toolkit/main';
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

interface RestoreResult {
  readonly restored: boolean;
  readonly stale: boolean;
  readonly missing: readonly string[];
}

/** Main's host adapter for the shared per-session navigation coordinator. */
export class MainNavigationExecutor {
  readonly #logger: Logger;
  readonly #navigation: MainNavigation;
  readonly #viewActions: MainViewOperations;
  readonly #reader: Pick<ReaderControllerApi, 'captureJumpLocation' | 'restoreJumpLocation'>;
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
      if (!execution.pending && execution.result.kind === 'completed') {
        source.revision = session.jumpHistory.revision;
        source.expectedScopeIDs = mainScopeSelectedIDs(window);
      } else {
        this.#scopeMotionSources.delete(session);
      }
    }
    return execution;
  }

  port(window: MainWindow, session: MainWindowSession): NavigationPort {
    return this.coordinatorFor(window, session).port();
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
        this.#reader.captureJumpLocation(tabID, tabInfo?.data?.itemID) ?? { kind: 'tab', tabID }
      );
    }
    if (!mainLibrarySelected(window, tabInfo)) return { kind: 'tab', tabID };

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
      start: (attempt) => ({
        kind: 'deferred',
        settled: (async (): Promise<NavigationOutcome> => {
          await showItemInLibrary(itemID, host);
          if (!attempt.isCurrent()) return { kind: 'stale' };
          await options.afterSelection?.();
          if (!attempt.isCurrent()) return { kind: 'stale' };
          return { kind: 'completed', evidence: 'settled-change' };
        })(),
      }),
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
      start: (attempt) => {
        const isCurrent = (): boolean =>
          attempt.isCurrent() && ownsView() && selectedMainTabID(window) === tabID;
        return {
          kind: 'deferred',
          settled: (async (): Promise<NavigationOutcome> => {
            if (!isCurrent()) return { kind: 'stale' };
            const selected = await select(isCurrent);
            if (!isCurrent()) return { kind: 'stale' };
            if (!selected || !this.#navigation.focusPanel(window, session, 'items'))
              return { kind: 'unavailable' };
            focusMainItemsImmediately(window);
            return isCurrent()
              ? { kind: 'completed', evidence: 'settled-change' }
              : { kind: 'stale' };
          })(),
        };
      },
    };
  }

  traverse(
    window: MainWindow,
    session: MainWindowSession,
    action: TraversalAction,
    surface: NavigationSurface,
    count = 1,
  ): NavigationExecution {
    this.#scopeMotionSources.delete(session);
    const backwards = action === 'navigateBack';
    const direction = backwards ? -1 : 1;
    return this.coordinatorFor(window, session).traverse(action, surface, ({ isCurrent }) => {
      const history = session.jumpHistory;
      history.refresh(this.captureSafely(window, session));
      const targetIndex = Math.max(
        0,
        Math.min(
          history.locations.length - 1,
          history.index + direction * Math.max(1, Math.trunc(count)),
        ),
      );
      const target = history.locations[targetIndex];
      if (!target || targetIndex === history.index) {
        if (isCurrent())
          this.#navigation.status(
            session,
            backwards ? '✗ No earlier location' : '✗ No later location',
          );
        return { kind: 'immediate', outcome: { kind: 'unavailable' } };
      }

      const settled = this.restoreLocation(window, session, target, isCurrent).then(
        (result) => {
          if (result.stale || !isCurrent()) return { kind: 'stale' } as const;
          if (!result.restored) {
            this.#navigation.status(
              session,
              `→ ${backwards ? 'Back' : 'Forward'} partial · missing ${result.missing.join(', ')}`,
              3200,
            );
            return { kind: 'unavailable' } as const;
          }
          return { kind: 'completed', evidence: 'managed-final', targetIndex } as const;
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
      return { kind: 'deferred', settled };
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
      if (!isCurrent()) return { restored: false, stale: true, missing: [] };
      if (!tabID) return { restored: false, stale: false, missing: ['Reader location'] };
      if (selectedMainTabID(window) !== tabID) return { restored: false, stale: true, missing: [] };
      // Exact duplicate-PDF views keep their own history identity; only a fallback remaps it.
      if (tabID !== location.tabID) session.jumpHistory.remapReaderTab(location, tabID);
      this.#navigation.afterTabSwitch(window);
      return { restored: true, stale: false, missing: [] };
    }
    if (!selectMainTab(window, location.tabID))
      return { restored: false, stale: false, missing: ['tab'] };
    this.#navigation.afterTabSwitch(window);
    if (!isCurrent() || selectedMainTabID(window) !== location.tabID) return STALE;
    if (location.kind === 'tab') return RESTORED;
    const ownsView = captureMainLibrary(window);
    const current = () => isCurrent() && ownsView() && selectedMainTabID(window) === location.tabID;
    const claimed = captureMainQuickSearchFocusClaim(window);
    const inScope = () =>
      current() && !claimed() && sameStrings(mainScopeSelectedIDs(window), location.scopeIDs);
    const view = this.#viewActions;
    // Each step must land on its requested state in the same view before the next
    // native write. A refused or partial restore never advances the history cursor.
    let step = 'scope';
    try {
      if (
        !(await restoreMainScopeIDs(window, location.scopeIDs, current)) ||
        !(await waitForMainItemView(window, current))
      )
        return current() ? missing(step) : STALE;
      if (!inScope()) return STALE;
      step = 'Quick Search';
      const applied = await view.applyQuickSearch(window, location.quickSearchText);
      if (!inScope()) return STALE;
      if (!applied || view.state(window).quickSearchText !== location.quickSearchText)
        return missing(step);
      step = 'tags';
      await view.applyTagFilter(window, location.tags);
      if (!inScope()) return STALE;
      const filters = view.state(window);
      if (!sameStrings(filters.tags, location.tags)) return missing(step);
      step = 'Advanced Search';
      if (filters.advancedSearch !== location.advancedSearch) {
        if (location.advancedSearch || !(await view.closeAdvancedSearch(window)))
          return current() ? missing(step) : STALE;
        if (!inScope()) return STALE;
        if (view.state(window).advancedSearch) return missing(step);
      }
      step = 'Cursor';
      if (location.cursor && !restoreMainItemCursorAnchor(window, location.cursor))
        return missing(step);
      if (!inScope()) return STALE;
      const cursor = currentMainItemCursorRef(window);
      if (
        cursor?.libraryID !== location.cursor?.libraryID ||
        cursor?.itemID !== location.cursor?.itemID
      )
        return missing(step);
      step = 'focus';
      if (!this.#navigation.focusPanel(window, session, location.panel)) return missing(step);
      if (!current()) return STALE;
      if (location.panel === 'items') focusMainItemsImmediately(window);
      if (!current()) return STALE;
      return this.#navigation.panel(window, session) === location.panel ? RESTORED : missing(step);
    } catch (error) {
      this.#logger.debug(`jump history ${step} restore failed: ${String(error)}`);
      return current() ? missing(step) : STALE;
    }
  }
}

const STALE: RestoreResult = { restored: false, stale: true, missing: [] };
const RESTORED: RestoreResult = { restored: true, stale: false, missing: [] };
function missing(name: string): RestoreResult {
  return { restored: false, stale: false, missing: [name] };
}

function sameStrings(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((value) => right.includes(value));
}
