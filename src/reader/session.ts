import type {
  MainWindow,
  ReaderControllerDependencies,
  ReaderSelectionActionDefinition,
  ReaderSelectionContext,
} from '../core/contracts';
import type { ReaderJumpLocation } from '../core/navigation';
import { reportDiagnosticError } from '../core/logging';
import { sameNavigationLocation } from '../navigation/history';
import type {
  HistoryDecision,
  NavigationExecution,
  NavigationIntent,
  NavigationOperation,
  NavigationOutcome,
  NavigationResult,
} from '../core/navigation';
import { CleanupFailure, CleanupScope } from '../core/cleanup';
import type { BuiltinModuleScope } from '../core/module-runtime';
import {
  keyGuideConfig,
  neoCommandLanguage,
  readerDefaultHighlightColor,
  readerModeEnabled,
  readerScrollStep,
  smoothScrollConfig,
} from '../core/preferences';
import { copyToClipboard } from '../platform/clipboard';
import { cloneInto, isDeadObject } from '../platform/cross-compartment';
import { asElement, asKeyboardEvent, isEditableElement } from '../platform/dom';
import { mountNativeReactView } from '../platform/native-ui';
import { zoteroLocale } from '../platform/zotero-app';
import { zoteroItem } from '../platform/zotero-items';
import { compositionOwnsKey } from '../input/composition';
import { advanceInput } from '../input/engine';
import { InputRuntime, type InputTimerHost } from '../input/runtime';
import { isGuidePrefix } from '../input/key-guide';
import { keyGuideTimeout } from '../input/key-guide-config';
import { KEY_GUIDE_CONFIG, type KeyGuideLanguage } from '../core/key-guide';
import { keyString } from '../input/keys';
import { shortcutsForAction } from '../input/shortcut-catalog';
import { BindingSnapshot, type BindingContext, type KeyToken } from '../core/binding-types';
import { t } from '../i18n';
import {
  READER_NORMAL_ACTIONS,
  isReaderActionForMode,
  type ReaderAction,
} from './action-capabilities';
import { ACTION_LABELS } from '../input/action-labels';
import { focusDirectionForAction, type ActionId } from '../core/actions';
import { PrefixGuideRuntime } from '../ui/key-guide-runtime';
import { ThemeManager } from '../ui/theme';
import type { NativeReactView } from '../platform/native-ui-contracts';
import type { ReaderStatusReactModel } from './status-react-model';
import { ReaderAnnotationNavigationState } from './annotation-navigation-state';
import {
  createReaderNavigationModule,
  type ReaderNavigationModule,
} from '../modules/reader-navigation';
import { isReaderNavigationAction } from '../modules/reader-navigation/actions';
import { createReaderHintsModule, type ReaderHintsModule } from '../modules/reader-hints';
import { createReaderLibraryModule, type ReaderLibraryModule } from '../modules/library/reader';
import {
  createReaderSelectionModule,
  type ReaderSelectionModule,
} from '../modules/reader-selection';
import { isReaderSelectionAction } from '../modules/reader-selection/actions';
import {
  createReaderAnnotationsModule,
  type ReaderAnnotationsModule,
} from '../modules/reader-annotations';
import { isReaderAnnotationAction } from '../modules/reader-annotations/actions';
import { mountReaderOutline } from '../modules/reader-outline';
import { mountReaderCommentLinks } from '../modules/content-links';
import {
  createReaderWorkspaceModule,
  type ReaderWorkspaceModule,
} from '../modules/workspace/reader';
import { isReaderWorkspaceAction } from '../modules/workspace/reader-actions';
import { ReaderNativeInput } from './native-input';
import {
  leaseNativeBodySelection,
  readerHasNativeBodyGesture,
  readerReadingMode,
  readerSelectionIsFiltered,
  readerTabIsActive,
  selectedAnnotationIDs,
} from '../toolkit/reader';
import {
  openSafeURI,
  ReaderHostKeyBridge,
  type ReaderJumpHostAdapter,
  ReaderJumpHistoryBridge,
  ReaderViewLifecycle,
  ReaderNavigationHost,
  readerActionsTagsItemIDs,
  readerSidebarContainsTarget,
  readerInstanceID,
  readerOwnerWindow,
  readerMainWindow,
  readerWindow,
  readerIsClosed,
  readerViewForWindow,
  readerViewIsLive,
  readerByTabID,
  readerSelectedTabID,
  readerScrollContainer,
  readerPagePositionTop,
  readerFindInputFocused,
  flushReaderAnnotations,
  type ReaderNativeNavigation,
  type ReaderOwnedCompletion,
  type ReaderOwnedNavigation,
} from '../toolkit';
import { READER_ITEM_TARGET } from './item-target';
import { ReaderLocalLayout } from './local-layout';
import { smoothScrollSpec } from '../modules/reader-navigation/smooth-scroll';
import {
  COLORS,
  type AnnotationColor,
  type ItemRuntime,
  type Mark,
  type PdfWindow,
  type ReaderMode,
  type ReaderRuntime,
  type ReaderSessionState,
  type ReaderViewRuntime,
} from './types';
import type { AnnotationSelectionParams, ReaderTimer, TutorSave } from '../toolkit/reader';
import { isTutorAction } from './tutor-actions';

interface SessionSelectionBridge {
  readonly registered: (
    context: ReaderSelectionContext,
    isCurrent: () => boolean,
  ) => readonly ReaderSelectionActionDefinition[];
  readonly noteOwner: (session: ReaderSession) => void;
  readonly clearOwner: (session: ReaderSession) => void;
}

interface SessionDependencies {
  readonly host: ReaderControllerDependencies;
  readonly reader: ReaderRuntime;
  readonly firstPdfWindow: PdfWindow;
  readonly bindings: () => BindingSnapshot;
  readonly release: () => void;
  readonly jumpHost: ReaderJumpHostAdapter;
}

type ReaderSessionDependencies = SessionDependencies &
  (
    | { readonly selection?: SessionSelectionBridge; readonly tutor?: never }
    | { readonly selection?: never; readonly tutor: { readonly save: TutorSave } }
  );

function annotationText(value: string): string {
  return value.normalize('NFKC').replace(/\n/g, ' ').replace(/ {2,}/g, ' ').trim();
}

function assertNever(value: never): never {
  throw new Error(`Unhandled Reader action: ${String(value)}`);
}

function canFilterReaderBody(reader: ReaderRuntime): boolean {
  return reader.tabID ? readerTabIsActive(reader) : !readerIsClosed(reader);
}

function readerBindingMode(
  mode: ReaderMode,
): Extract<BindingContext, 'reader-normal' | 'reader-select'> {
  return mode === 'normal' ? 'reader-normal' : 'reader-select';
}
function isNavigationOutcome(value: unknown): value is NavigationOutcome {
  if (!value || typeof value !== 'object' || !('kind' in value)) return false;
  const kind = Reflect.get(value, 'kind');
  return (
    kind === 'completed' ||
    kind === 'unchanged' ||
    kind === 'unavailable' ||
    kind === 'cancelled' ||
    kind === 'stale' ||
    kind === 'failed'
  );
}

const READER_INPUT_TIMERS: InputTimerHost = {
  setTimeout: (callback, delayMs) => setTimeout(callback, delayMs) as unknown as number,
  clearTimeout: (timer) => clearTimeout(timer),
};

export class ReaderSession {
  readonly #dependencies: ReaderSessionDependencies;
  readonly #scope = new CleanupScope();
  readonly #pendingTimers = new Set<ReaderTimer>();
  readonly #hostKeyBridge: ReaderHostKeyBridge;
  readonly #jumpHistoryBridge: ReaderJumpHistoryBridge;
  readonly #viewLifecycle: ReaderViewLifecycle;
  #navigationModule: ReaderNavigationModule | null = null;
  readonly #startNavigation: () => void;
  readonly #navigationHost: ReaderNavigationHost;
  readonly #workspace: ReaderWorkspaceModule | null;
  readonly #annotationNavigation = new ReaderAnnotationNavigationState();
  #tutorBindingCache: {
    readonly source: BindingSnapshot;
    readonly allowed: BindingSnapshot;
  } | null = null;
  readonly #modules: BuiltinModuleScope<'reader'>;
  readonly #library: ReaderLibraryModule | null;
  readonly #hints: ReaderHintsModule | null;
  readonly #annotations: ReaderAnnotationsModule | null;
  readonly #nativeInput: ReaderNativeInput;
  readonly #selection: ReaderSelectionModule | null;
  readonly #themeManagers = new Map<Window, ThemeManager>();
  #indicatorView: NativeReactView<ReaderStatusReactModel> | null = null;
  #indicatorModel: ReaderStatusReactModel | null = null;
  readonly #prefixGuide = new PrefixGuideRuntime(READER_INPUT_TIMERS);
  readonly input = new InputRuntime(READER_INPUT_TIMERS);
  #markJumpRevision = 0;
  #surfaceMode: ReaderMode = 'normal';
  #interactionRevision = 0;
  #selectionView: ReaderViewRuntime | null = null;
  #selectionWindow: PdfWindow | null = null;
  readonly state: ReaderSessionState;

  constructor(dependencies: ReaderSessionDependencies) {
    this.#dependencies = dependencies;
    const tutor = dependencies.tutor;
    this.state = {
      selectionParams: null,
      indicator: null,
      indicatorThemeCleanup: null,
    };
    this.#modules = dependencies.host.modules.createScope({
      kind: 'reader',
      identity: this,
      isCurrent: () => !this.#scope.disposed,
      mainOwner: () => (tutor ? null : (readerOwnerWindow(dependencies.reader) ?? null)),
      mainForContribution: (context, action) => {
        if (tutor) return null;
        return context === 'reader-normal' && action === 'mainAddByIdentifier'
          ? (readerMainWindow(dependencies.reader) ?? null)
          : (readerOwnerWindow(dependencies.reader) ?? null);
      },
    });
    try {
      this.#library = tutor
        ? null
        : this.#modules.activate('library', () =>
            createReaderLibraryModule(this.#modules.host, {
              status: (message) => this.showStatus(message),
              language: () => this.keyGuideLanguage(),
              logger: dependencies.host.logger,
            }),
          );
      this.#hints = tutor
        ? null
        : this.#modules.activate('reader-hints', () =>
            createReaderHintsModule(this.#modules.host, {
              reader: dependencies.reader,
              viewForWindow: (pdfWindow) => this.readerViewForWindow(pdfWindow),
              executeNavigation: (pdfWindow, intent, perform) =>
                this.executeReaderNavigation(pdfWindow, intent, perform),
              copyText: (text) => this.copyText(text),
              themeRoot: (root) => this.themeRoot(root),
              showStatus: (message, duration) => this.showStatus(message, duration),
              text: (key) => t(key, this.keyGuideLanguage()),
              debug: (message) => dependencies.host.logger.debug(message),
              diagnostic: (message) => dependencies.host.logger.diagnostic(message),
            }),
          );
      this.#nativeInput = new ReaderNativeInput((pdfWindow) => {
        this.setMode('normal');
        pdfWindow.focus();
      });
      this.#annotations = this.#modules.activate('reader-annotations', () =>
        createReaderAnnotationsModule(this.#modules.host, {
          reader: dependencies.reader,
          tutor,
          capturePresentation: (window) => this.invocationCurrent(window),
          captureView: (pdfWindow) => {
            const current = this.invocationCurrent(pdfWindow, null);
            const window = readerWindow(dependencies.reader);
            if (window && isDeadObject(window)) return () => false;
            const document = window?.document;
            return () =>
              current() &&
              readerWindow(dependencies.reader) === window &&
              (!window || (!isDeadObject(window) && window.document === document));
          },
          selectionParams: (window) =>
            this.#selectionWindow === window &&
            this.#selectionView === this.readerViewForWindow(window)
              ? this.state.selectionParams
              : null,
          itemForReader: () => this.itemForReader(dependencies.reader),
          selectedAnnotationKey: () =>
            this.#annotationNavigation.selectedAnnotationKey(dependencies.reader),
          rememberAnnotation: (key) => this.#annotationNavigation.rememberAnnotation(key),
          clearAnnotation: (key) => this.#annotationNavigation.clearAnnotation(key),
          clearNativeSelection: () => this.clearNativeSelection(),
          setModeNormal: () => this.setMode('normal'),
          defaultHighlightColor: () => this.defaultHighlightColor(),
          beginSelectionAction: (closePanel) => {
            this.#interactionRevision += 1;
            this.#markJumpRevision += 1;
            if (closePanel) this.#selection?.actions.close();
          },
          copyText: copyToClipboard,
          showStatus: (message, duration) => this.showStatus(message, duration),
          language: () => this.keyGuideLanguage(),
          debug: (message) => dependencies.host.logger.debug(message),
        }),
      );
      this.#hostKeyBridge = new ReaderHostKeyBridge({
        reader: dependencies.reader,
        nativeEditableFocused: () => this.nativeEditableFocused(),
        consumesKey: (key, pdfWindow) => this.readerConsumesKey(key, pdfWindow),
        debug: (message) => dependencies.host.logger.debug(message),
      });
      this.#jumpHistoryBridge = new ReaderJumpHistoryBridge({
        reader: dependencies.reader,
        host: dependencies.jumpHost,
        navigation: () =>
          tutor
            ? null
            : dependencies.host.main.navigationForReader(
                readerOwnerWindow(dependencies.reader) ?? null,
              ),
        debug: (message) => dependencies.host.logger.debug(message),
      });
      this.#navigationHost = new ReaderNavigationHost({
        reader: dependencies.reader,
        activePdfWindow: () => this.#viewLifecycle.activePdfWindow(),
        setActivePdfWindow: (pdfWindow) => this.#viewLifecycle.setActivePdfWindow(pdfWindow),
        syncViews: () => this.#viewLifecycle.sync(),
        scrollBoundary: (last, pdfWindow) => {
          this.scrollTo(
            pdfWindow,
            last
              ? Math.max(0, this.scrollContainer(pdfWindow).scrollHeight - this.viewport(pdfWindow))
              : 0,
          );
        },
        unavailable: (reason) =>
          this.showStatus(
            reason === 'zoom'
              ? 'Zoom unavailable'
              : reason === 'page'
                ? '✗ Page navigation not supported here'
                : 'No active search — press / to search',
            1500,
          ),
        debug: (message) => dependencies.host.logger.debug(message),
      });
      this.#workspace = tutor
        ? null
        : this.#modules.activate('workspace', () =>
            createReaderWorkspaceModule(this.#modules.host, {
              isViewCurrent: (window) => this.readerViewCurrent(window),
              toggleSplit: (type) => this.#navigationHost.toggleSplit(type),
              focusDirection: (direction) => this.#navigationHost.focusDirection(direction),
              canFocusDirection: (direction) => this.#navigationHost.canFocusDirection(direction),
            }),
          );
      const layout = new ReaderLocalLayout(dependencies.reader);
      this.#scope.add(() => layout.dispose());
      this.#startNavigation = () => {
        if (this.#modules.enabled('reader-navigation')) return;
        this.#navigationModule = this.#modules.activate('reader-navigation', () => {
          const module = createReaderNavigationModule(this.#modules.host, {
            reader: dependencies.reader,
            navigationHost: this.#navigationHost,
            layout,
            smooth: {
              preferences: dependencies.host.preferences,
              scrollBy: (pdfWindow, x, y) => this.scrollContainer(pdfWindow).scrollBy(x, y),
            },
            scrollTo: (window, top) => this.scrollTo(window, top),
            markViewCurrent: (window) => {
              const reader = dependencies.reader;
              const ownerWindow = readerOwnerWindow(reader);
              return (
                !!this.readerViewForWindow(window) &&
                (!reader.tabID ||
                  (!!ownerWindow && readerSelectedTabID(ownerWindow) === reader.tabID))
              );
            },
            marks: tutor
              ? null
              : {
                  capturePresentation: () => {
                    const window = this.#navigationHost.activePdfWindow();
                    return window ? this.invocationCurrent(window) : () => false;
                  },
                  preferences: dependencies.host.preferences,
                  itemForReader: (reader) => this.itemForReader(reader),
                  schedule: (delay, task) => this.schedule(delay, task),
                  showStatus: (message, duration) => this.showStatus(message, duration),
                  log: (message) => dependencies.host.logger.debug(message),
                  pageNavigationSupported: (_reader, pdfWindow) =>
                    this.#navigationHost.pageNavigationSupported(pdfWindow),
                  onJump: (pdfWindow, perform) => this.recordMarkJump(pdfWindow, perform),
                },
            beginCaptionJump: (window) => this.#beginCaptionJump(window),
            sidebar: {
              bindings: () =>
                this.#modules.enabled('reader-navigation')
                  ? this.availableBindings()
                  : dependencies.bindings(),
              language: () => this.keyGuideLanguage(),
              activePdfWindow: () => this.#navigationHost.activePdfWindow(),
              onAnnotation: (key) => this.#annotationNavigation.rememberAnnotation(key),
              onDocumentAction: (action, pdfWindow) => {
                if (
                  this.#scope.disposed ||
                  this.#nativeInput.ownsInput ||
                  this.nativeEditableFocused() ||
                  this.#surfaceMode !== 'normal' ||
                  !this.readerViewForWindow(pdfWindow) ||
                  this.#navigationHost.activePdfWindow() !== pdfWindow
                )
                  return false;
                this.executeAction(action, 0, pdfWindow);
                return true;
              },
              onInput: () => {
                this.#markJumpRevision += 1;
                this.#interactionRevision += 1;
                this.input.reset();
                this.#prefixGuide.clear();
                this.updateIndicator();
              },
              themeRoot: (root) => this.themeRoot(root),
              schedule: (delay, task) => this.schedule(delay, task),
              clearTimer: (timer) => this.clearTimer(timer),
              log: (message) => dependencies.host.logger.debug(message),
            },
            actions: {
              executeNavigation: (window, intent, perform, options) =>
                this.executeReaderNavigation(window, intent, perform, options),
              clearAnnotation: () => this.#annotationNavigation.clearAnnotation(),
              scrollStep: () => this.scrollStep(),
              viewport: (window) => this.viewport(window),
              scrollBy: (window, x, y, smooth) => this.scrollBy(window, x, y, smooth),
              scrollToPagePosition: (window, position) =>
                this.scrollToPagePosition(window, position),
              reader: dependencies.reader,
              itemForReader: () => this.itemForReader(dependencies.reader),
              selectedAnnotationKey: () =>
                this.#annotationNavigation.selectedAnnotationKey(dependencies.reader),
              filterColor: () => this.#annotations?.filterColor() ?? null,
              rememberAnnotation: (key) => this.#annotationNavigation.rememberAnnotation(key),
              invocationCurrent: (window) => this.invocationCurrent(window),
              showStatus: (message, duration) => this.showStatus(message, duration),
              debug: (message) => dependencies.host.logger.debug(message),
            },
            showStatus: (message, duration) => this.showStatus(message, duration),
            debug: (message) => dependencies.host.logger.debug(message),
          });
          module.marks?.load(dependencies.reader);
          module.sidebar.start();
          return module;
        });
      };
      this.#selection = this.#modules.activate('reader-selection', () =>
        createReaderSelectionModule(this.#modules.host, {
          reader: dependencies.reader,
          layout,
          activeWindow: () => this.#navigationHost.activePdfWindow(),
          isViewCurrent: (window) => this.readerViewCurrent(window),
          capturePresentation: (window) => this.invocationCurrent(window),
          captureView: (window) => this.invocationCurrent(window, null),
          mode: () => this.#surfaceMode,
          setMode: (mode) => this.setMode(mode),
          enabled: () => this.modeEnabled('visual'),
          invalidateNativeSelection: () => this.clearNativeSelection(),
          noteOwner: () => this.#dependencies.selection?.noteOwner(this),
          clearOwner: () => this.#dependencies.selection?.clearOwner(this),
          updateIndicator: () => this.updateIndicator(),
          scrollContainer: (window) => this.scrollContainer(window),
          scrollBy: (window, x, y) => this.scrollBy(window, x, y),
          copyText: (text) => this.copyText(text),
          themeRoot: (root) => this.themeRoot(root),
          language: () => this.keyGuideLanguage(),
          registeredActions: (context, isCurrent) =>
            this.#dependencies.selection?.registered(context, isCurrent) ?? [],
          contributedActions: (window, language) =>
            this.#annotations?.selectionActions(window, language) ?? [],
          showStatus: (message, duration) => this.showStatus(message, duration),
          debug: (message) => dependencies.host.logger.debug(message),
        }),
      );
      const onViewportChange = (pdfWindow: PdfWindow): void => {
        const selection = this.#selection;
        selection?.refreshLayout(pdfWindow);
        selection?.flash.onViewportChange(pdfWindow);
        this.#hints?.links.onViewportChange(pdfWindow);
        this.#hints?.copy.onViewportChange(pdfWindow);
      };
      this.#viewLifecycle = new ReaderViewLifecycle({
        reader: dependencies.reader,
        timerWindow: dependencies.firstPdfWindow,
        onKeyDown: (event, pdfWindow) => this.handleKeyDown(event, pdfWindow),
        onKeyUp: (event) => this.handleKeyUp(event),
        onPointerDown: (pdfWindow, event) => {
          this.#annotations?.cancelCommentFocus();
          const selection = this.#selection;
          if (
            event.button === 0 &&
            this.#surfaceMode === 'visual' &&
            readerSelectionIsFiltered(pdfWindow) &&
            !selection?.flash.ownsView(pdfWindow) &&
            !selection?.actions.ownsView(pdfWindow)
          )
            this.setMode('normal');
          this.#markJumpRevision += 1;
          this.#interactionRevision += 1;
          this.#hints?.copy.close();
          this.#hints?.links.cancelHints();
          this.input.reset();
          this.#prefixGuide.clear();
          this.updateIndicator();
          this.#navigationModule?.sidebar.deactivate();
        },
        onBlur: (pdfWindow, event) => {
          this.#annotations?.cancelCommentFocus(pdfWindow);
          this.#interactionRevision += 1;
          this.#navigationModule?.smooth.stop(true);
          if (this.#dependencies.tutor && this.input.keyBuffer.length) {
            this.input.reset();
            this.#prefixGuide.clear();
            this.updateIndicator();
          }
          this.#selection?.flash.onBlur(pdfWindow, event);
          if (this.#hints?.links.ownsView(pdfWindow)) this.#hints?.links.cancelHints();
          this.#hints?.copy.releaseView(pdfWindow);
        },
        onSelectionChange: (pdfWindow) => {
          this.#interactionRevision += 1;
          if (this.#selectionWindow === pdfWindow && pdfWindow.getSelection()?.isCollapsed)
            this.clearNativeSelection();
        },
        onScroll: (pdfWindow) => {
          onViewportChange(pdfWindow);
          if (this.#surfaceMode === 'visual') this.#selection?.range.refresh(pdfWindow, false);
        },
        onResize: onViewportChange,
        attachBodySelection: (pdfWindow, current) => {
          const release = leaseNativeBodySelection(
            dependencies.reader,
            pdfWindow,
            () => current() && canFilterReaderBody(dependencies.reader),
            (message) => dependencies.host.logger.debug(message),
          );
          this.#selection?.refreshLayout(pdfWindow);
          return () => {
            const failure = new CleanupFailure();
            failure.run(release);
            failure.run(() => this.#selection?.releaseView(pdfWindow));
            failure.rethrow();
          };
        },
        onTextLayerRendered: (pdfWindow) => this.#selection?.refreshLayout(pdfWindow),
        releaseView: (pdfWindow) => {
          this.#annotations?.cancelCommentFocus(pdfWindow);
          this.#interactionRevision += 1;
          if (this.#selectionWindow === pdfWindow) this.clearNativeSelection();
          const selection = this.#selection;
          const failure = new CleanupFailure();
          failure.run(() => selection?.releaseView(pdfWindow));
          failure.run(() => this.#hints?.links.releaseView(pdfWindow));
          failure.run(() => this.#hints?.copy.releaseView(pdfWindow));
          failure.run(() => selection?.actions.releaseView(pdfWindow));
          failure.run(() => this.releaseViewTheme(pdfWindow));
          failure.run(() => this.#jumpHistoryBridge.releaseWindow(pdfWindow));
          failure.rethrow();
        },
        syncHostBridge: () => {
          this.#hostKeyBridge.sync();
          this.#jumpHistoryBridge.sync();
        },
      });
      this.#scope.add(() => this.input.dispose());
      this.#scope.addTimeout(() => {
        const failure = new CleanupFailure();
        for (const timer of this.#pendingTimers) failure.run(() => this.clearTimer(timer));
        failure.rethrow();
      });
    } catch (error) {
      try {
        const failure = new CleanupFailure();
        failure.run(() => this.#scope.dispose());
        failure.run(() => this.#modules.dispose());
        failure.rethrow();
      } catch (cleanupError) {
        reportDiagnosticError(
          dependencies.host.logger,
          'Reader construction cleanup failed',
          cleanupError,
        );
      }
      throw error;
    }
  }

  get itemID(): number | undefined {
    return this.#dependencies.reader.itemID;
  }

  get reader(): ReaderRuntime {
    return this.#dependencies.reader;
  }
  /** Reader Surface mode is independent of feature input ownership. */
  get mode(): ReaderMode {
    return this.#surfaceMode;
  }

  get ownerWindow(): MainWindow | null {
    return readerOwnerWindow(this.#dependencies.reader) ?? null;
  }

  /** Routes one Reader effect through exact-view ownership and evidence-based completion. */
  private executeReaderNavigation(
    pdfWindow: PdfWindow,
    intent: NavigationIntent,
    perform: (navigation: ReaderNativeNavigation) => unknown,
    options: {
      readonly admission?: 'replace' | 'motion';
      readonly onUnavailable?: () => void;
    } = {},
  ): NavigationExecution | null {
    const reader = this.#dependencies.reader;
    const view = this.readerViewForWindow(pdfWindow);
    if (!view) {
      options.onUnavailable?.();
      return null;
    }

    const parentCurrent = intent.isCurrent;
    const tabID = reader.tabID;
    const ownerWindow = readerOwnerWindow(reader);
    const isCurrent = (): boolean => {
      try {
        return (
          !this.#scope.disposed &&
          this.readerViewForWindow(pdfWindow) === view &&
          (!tabID || !ownerWindow || readerSelectedTabID(ownerWindow) === tabID) &&
          (parentCurrent?.() ?? true)
        );
      } catch {
        return false;
      }
    };
    const admission = options.admission ?? 'replace';
    const capture = (): ReaderJumpLocation | null =>
      tabID ? this.#dependencies.jumpHost.captureReader(reader, tabID, view) : null;

    const port = this.#dependencies.tutor
      ? null
      : this.#dependencies.host.main.navigationForReader(ownerWindow ?? null);
    if (port) {
      const operation: NavigationOperation = {
        dispatch: 'inline',
        admission,
        capture,
        start: (attempt) => {
          if (!isCurrent() || !attempt.isCurrent())
            return { kind: 'immediate', outcome: { kind: 'stale' } };
          if (attempt.policy.kind === 'ignore' && admission === 'motion') {
            const outcome = this.#jumpHistoryBridge.runIgnoredMotion(view, attempt, perform);
            return { kind: 'immediate', outcome };
          }
          const attemptCurrent = (): boolean => isCurrent() && attempt.isCurrent();
          let navigation: ReaderOwnedNavigation | null = null;
          return {
            kind: 'deferred',
            settled: this.#jumpHistoryBridge.runOwned(
              view,
              attempt,
              (owned) => {
                navigation = owned;
                return perform(owned);
              },
              (value, completion) =>
                this.finishReaderNavigation(
                  value,
                  completion,
                  attempt.policy,
                  navigation,
                  attemptCurrent,
                ),
            ),
          };
        },
      };
      return port.execute(Object.freeze({ ...intent, isCurrent }), operation);
    }

    if (admission === 'motion') {
      const outcome = this.#jumpHistoryBridge.runIgnoredMotion(view, isCurrent, perform);
      return {
        isCurrent,
        pending: false,
        result: { ...outcome, recorded: false },
      };
    }
    let navigation: ReaderNativeNavigation | null = null;
    const settled = this.#jumpHistoryBridge.runDetached(
      view,
      isCurrent,
      (native) => {
        navigation = native;
        return perform(native);
      },
      (value, completion) =>
        this.finishReaderNavigation(value, completion, { kind: 'ignore' }, navigation, isCurrent),
    );
    return {
      isCurrent,
      pending: true,
      result: settled.then((outcome): NavigationResult => ({ ...outcome, recorded: false })),
    };
  }
  private finishReaderNavigation(
    value: unknown,
    completion: ReaderOwnedCompletion,
    policy: HistoryDecision,
    navigation: ReaderNativeNavigation | null,
    isCurrent: () => boolean,
  ): NavigationOutcome | Promise<NavigationOutcome> {
    if (!completion.current || !isCurrent() || !navigation || !navigation.isCurrent())
      return { kind: 'stale' };
    if (completion.error !== null && completion.error !== undefined)
      return { kind: 'failed', error: completion.error };
    const explicit = isNavigationOutcome(value) ? value : null;
    if (explicit && explicit.kind !== 'completed') return explicit;
    if (value === false) return { kind: 'unavailable' };

    if (completion.ambiguous) return { kind: 'stale' };
    if (explicit?.kind === 'completed')
      return policy.kind === 'record' && policy.evidence === 'native-hard'
        ? { ...explicit, evidence: 'settled-change' }
        : explicit;
    return navigation.waitForView().then((settled): NavigationOutcome => {
      if (!settled) return isCurrent() ? { kind: 'unchanged' } : { kind: 'stale' };
      if (!isCurrent() || !navigation.isCurrent()) return { kind: 'stale' };
      const moved = navigation.hasMoved();
      if (moved !== true) return { kind: moved === false ? 'unchanged' : 'unavailable' };
      if (policy.kind !== 'record') return { kind: 'completed', evidence: 'settled-change' };
      const destination = navigation.capture();
      if (!destination) return { kind: 'unavailable' };
      if (completion.source && sameNavigationLocation(completion.source, destination))
        return { kind: 'unchanged' };
      const evidence =
        policy.evidence === 'native-hard'
          ? completion.hardDestination &&
            sameNavigationLocation(completion.hardDestination, destination)
            ? 'native-hard'
            : 'settled-change'
          : policy.evidence;
      return { kind: 'completed', evidence, destination };
    });
  }

  /** Marks are a single managed-final excursion; every input retires their invocation guard. */
  private async recordMarkJump(
    pdfWindow: PdfWindow,
    perform: (isCurrent: () => boolean) => Promise<boolean>,
  ): Promise<boolean> {
    const revision = ++this.#markJumpRevision;
    const reader = this.#dependencies.reader;
    const view = this.readerViewForWindow(pdfWindow);
    const tabID = reader.tabID;
    const ownerWindow = readerOwnerWindow(reader);
    const isCurrent = (): boolean =>
      revision === this.#markJumpRevision &&
      !this.#scope.disposed &&
      !!view &&
      this.#navigationHost.activePdfWindow() === pdfWindow &&
      this.readerViewForWindow(pdfWindow) === view &&
      (!tabID || !ownerWindow || readerSelectedTabID(ownerWindow) === tabID);
    if (!isCurrent()) return false;
    const execution = this.executeReaderNavigation(
      pdfWindow,
      {
        kind: 'event',
        event: 'reader-mark.jump',
        surface: 'reader',
        isCurrent,
      },
      (navigation) => perform(() => isCurrent() && navigation.isCurrent()),
    );
    if (!execution) return false;
    const result = execution.pending ? await execution.result : execution.result;
    return result.kind === 'completed' && isCurrent();
  }

  get marks(): Readonly<Record<string, Mark>> {
    return this.#navigationModule?.marks?.values() ?? {};
  }

  start(): void {
    this.#dependencies.host.logger.debug(
      `injecting reader ${readerInstanceID(this.#dependencies.reader) ?? '?'}`,
    );
    this.state.indicator = this.createIndicator(
      readerWindow(this.#dependencies.reader)?.document ?? null,
    );
    if (this.state.indicator)
      this.state.indicatorThemeCleanup = this.themeRoot(this.state.indicator);
    this.#viewLifecycle.start();
    this.activateInteraction();
    this.installOuterReaderListeners();
    this.#startNavigation();
    if (
      this.#dependencies.tutor &&
      (!this.#selection || !this.#annotations || !this.#navigationModule)
    )
      throw new Error('Tutor Reader actions are not available');
    const reader = this.#dependencies.reader;
    const logger = this.#dependencies.host.logger;
    const outlineError = (error: unknown): void =>
      reportDiagnosticError(logger, 'Reader outline follow failed', error);
    try {
      this.#scope.add(mountReaderOutline(reader, outlineError));
    } catch (error) {
      outlineError(error);
    }
    if (this.#dependencies.tutor) return;
    try {
      this.#scope.add(
        mountReaderCommentLinks(reader, (uri) => openSafeURI(uri, readerMainWindow(reader))),
      );
    } catch (error) {
      reportDiagnosticError(logger, 'Reader comment links failed', error);
    }
  }

  /** Retires all owners once, preserving the first live cleanup failure for the caller. */
  dispose(): void {
    if (this.#scope.disposed) return;
    this.#interactionRevision += 1;
    // Reject reentrant input and queued work before any host cleanup can fail.
    this.#scope.dispose();
    const failure = new CleanupFailure();
    failure.run(() => this.clearNativeSelection());
    failure.run(() => this.#nativeInput.release());
    failure.run(() => this.#viewLifecycle.dispose());
    failure.run(() => this.#hostKeyBridge.dispose());
    failure.run(() => this.#jumpHistoryBridge.dispose());
    const indicatorView = this.#indicatorView;
    this.#indicatorView = null;
    this.#indicatorModel = null;
    failure.run(() => indicatorView?.dispose());
    const indicatorCleanup = this.state.indicatorThemeCleanup;
    this.state.indicatorThemeCleanup = null;
    failure.run(() => indicatorCleanup?.());
    for (const manager of this.#themeManagers.values()) failure.run(() => manager.dispose());
    this.#themeManagers.clear();
    const indicator = this.state.indicator;
    this.state.indicator = null;
    failure.run(() => {
      if (indicator && !isDeadObject(indicator)) indicator.remove();
    });
    failure.run(() => this.#modules.dispose());
    failure.run(() => this.#prefixGuide.dispose());
    failure.run(() => this.#dependencies.release());
    failure.rethrow();
  }

  acceptSelectionParams(params: AnnotationSelectionParams): void {
    if (this.#scope.disposed || this.#dependencies.tutor) return;
    this.#viewLifecycle.sync();
    const pdfWindow = this.#navigationHost.activePdfWindow();
    if (!pdfWindow) return;
    const view = this.readerViewForWindow(pdfWindow);
    if ((!this.#selection && !this.#annotations) || !view || !this.readerViewCurrent(pdfWindow))
      return;
    this.#interactionRevision += 1;
    this.#selectionView = view;
    this.#selectionWindow = pdfWindow;
    this.state.selectionParams = params;
    if (
      this.#selection &&
      this.mode === 'normal' &&
      this.modeEnabled('visual') &&
      !readerHasNativeBodyGesture(pdfWindow) &&
      !readerReadingMode(pdfWindow)
    )
      this.setMode('visual');
    if (this.#selection && this.mode === 'visual') this.#dependencies.selection?.noteOwner(this);
  }

  private clearNativeSelection(): void {
    this.state.selectionParams = null;
    this.#selectionView = null;
    this.#selectionWindow = null;
  }

  activateInteraction(): void {
    if (this.#scope.disposed) return;
    this.#viewLifecycle.setBodySelectionActive(canFilterReaderBody(this.#dependencies.reader));
  }

  deactivateInteraction(): void {
    this.#annotations?.cancelCommentFocus();
    this.#viewLifecycle.setBodySelectionActive(false);
    this.#markJumpRevision += 1;
    this.#interactionRevision += 1;
    this.#navigationModule?.sidebar.deactivate();
    this.#hints?.links.close();
    this.#hints?.copy.close();
    this.#nativeInput.release();
    this.setMode('normal');
  }

  nativeEditableFocused(): boolean {
    const active = readerWindow(this.#dependencies.reader)?.document.activeElement ?? null;
    return isEditableElement(active);
  }

  focusAndHandle(event: KeyboardEvent): void {
    if (this.#scope.disposed) return;
    const pdfWindow = this.#navigationHost.activePdfWindow();
    if (!pdfWindow) return;
    const sidebarTarget = readerSidebarContainsTarget(this.#dependencies.reader, event.target);
    if (!sidebarTarget) pdfWindow.focus();
    this.handleKeyDown(event, pdfWindow, sidebarTarget);
  }

  private installOuterReaderListeners(): void {
    const window = readerWindow(this.#dependencies.reader);
    const document = window?.document;
    if (!document) return;
    if (!this.#dependencies.tutor) {
      const { reader, host } = this.#dependencies;
      const flush = (exit: 'blur' | 'pagehide' | 'dispose') => {
        void flushReaderAnnotations(reader, exit).catch((error: unknown) =>
          reportDiagnosticError(host.logger, 'Could not submit pending Reader annotations', error),
        );
      };
      this.#scope.addEventListener(
        document,
        'focusout',
        (event) => {
          if (isEditableElement(asElement(event.target))) flush('blur');
        },
        true,
      );
      if (typeof window.addEventListener === 'function')
        this.#scope.addEventListener(window, 'pagehide', (event) => {
          if (event.target === document && !('persisted' in event && event.persisted))
            flush('pagehide');
        });
      this.#scope.add(() => flush('dispose'));
    }
    this.#scope.addEventListener(
      document,
      'focusin',
      () => {
        this.#interactionRevision += 1;
        this.#annotations?.cancelCommentFocus();
      },
      true,
    );
    if (this.#annotations && typeof window.addEventListener === 'function') {
      this.#scope.addEventListener(
        window,
        'pointerdown',
        () => {
          this.#interactionRevision += 1;
          this.#annotations?.cancelCommentFocus();
        },
        true,
      );
      this.#scope.addEventListener(window, 'blur', () => {
        this.#interactionRevision += 1;
        this.#annotations?.cancelCommentFocus();
      });
    }
    this.#scope.addEventListener(
      document,
      'keydown',
      ((event: Event) => {
        const keyEvent = asKeyboardEvent(event);
        if (!keyEvent) return;
        if (this.nativeEditableFocused() && !this.#nativeInput.ownsInput) {
          this.#annotations?.cancelCommentFocus();
          this.input.reset();
          this.#prefixGuide.clear();
          this.updateIndicator();
          return;
        }
        const pdfWindow = this.#navigationHost.activePdfWindow();
        if (pdfWindow) this.handleKeyDown(keyEvent, pdfWindow);
      }) as EventListener,
      true,
    );
    this.#scope.addEventListener(
      document,
      'keydown',
      ((event: Event) => {
        const keyEvent = asKeyboardEvent(event);
        if (!keyEvent || keyEvent.key !== 'Enter' || compositionOwnsKey(keyEvent, false)) return;
        const active = document.activeElement;
        if (!active || !readerFindInputFocused(document)) return;
        const pdfWindow = this.#navigationHost.activePdfWindow();
        if (!pdfWindow) return;
        const isCurrent = this.invocationCurrent(pdfWindow);
        this.schedule(150, () => {
          if (
            !isCurrent() ||
            isDeadObject(active) ||
            document.activeElement !== active ||
            !active.isConnected
          )
            return;
          if ('blur' in active && typeof active.blur === 'function') active.blur();
          if (isCurrent()) pdfWindow.focus();
        });
      }) as EventListener,
      true,
    );
  }

  /**
   * Releases Neo overlays and theme subscriptions owned by a PDF view that Zotero removed or
   * recreated, without affecting the reader chrome or surviving split view.
   */
  private releaseViewTheme(pdfWindow: PdfWindow): void {
    this.#interactionRevision += 1;
    const failure = new CleanupFailure();
    failure.run(() => this.#selection?.flash.releaseView(pdfWindow));
    failure.run(() => this.#navigationModule?.smooth.releaseView(pdfWindow));
    const manager = this.#themeManagers.get(pdfWindow);
    this.#themeManagers.delete(pdfWindow);
    failure.run(() => manager?.dispose());
    failure.rethrow();
  }

  private handleKeyUp(event: KeyboardEvent): void {
    this.#navigationModule?.smooth.handleKeyUp(event);
  }

  private handleKeyDown(
    event: KeyboardEvent,
    pdfWindow: PdfWindow,
    sidebarTarget = readerSidebarContainsTarget(this.#dependencies.reader, event.target),
  ): void {
    if (this.#scope.disposed) return;
    this.#annotations?.cancelCommentFocus();
    const sidebar = this.#navigationModule?.sidebar;
    if (!this.#nativeInput.ownsInput && sidebarTarget) {
      this.input.reset();
      this.#prefixGuide.clear();
      this.updateIndicator();
      sidebar?.handleKey(event);
      return;
    }
    sidebar?.deactivate();
    this.#navigationHost.activatePdfWindow(pdfWindow);
    this.#markJumpRevision += 1;
    // Palette-owned busy/IME keys do not retire the action whose result is still pending.
    const selection = this.#selection;
    const actions = selection?.actions;
    if (!this.#nativeInput.ownsInput && actions?.isOpen && actions.handleKey(event, pdfWindow))
      return;
    // Capture before retiring the invocation. A modifier alone is not yet the Back command.
    const captionJumpPending = this.#navigationModule?.captionJumpPending;
    const key = keyString(event);
    if (captionJumpPending && !key) return;
    this.#interactionRevision += 1;
    if (this.#nativeInput.handleKey(event, pdfWindow)) return;
    const flash = selection?.flash;
    if (flash?.isOpen && flash.handleKey(event, pdfWindow)) return;
    if (this.#hints?.links.hasHints && this.#hints?.links.handleKey(event, pdfWindow)) return;
    if (this.#hints?.copy.hasHints && this.#hints?.copy.handleKey(event, pdfWindow)) return;
    if (isEditableElement(asElement(event.target))) {
      this.input.reset();
      this.#prefixGuide.clear();
      this.updateIndicator();
      return;
    }
    if (compositionOwnsKey(event, false)) return;
    const mode = readerBindingMode(this.#surfaceMode);
    if (event.key.toLowerCase() === 'escape' && this.input.cancel(mode)) {
      event.preventDefault();
      event.stopImmediatePropagation();
      this.#prefixGuide.clear();
      this.updateIndicator();
      return;
    }
    if (event.key.toLowerCase() === 'backspace' && this.input.backspace(mode)) {
      event.preventDefault();
      event.stopImmediatePropagation();
      this.refreshKeyGuide();
      this.updateIndicator();
      if (this.input.keyBuffer.length && !this.waitingForTutorChoice()) {
        this.input.scheduleReset(KEY_GUIDE_CONFIG.idleTimeoutMs, () => {
          this.#prefixGuide.clear();
          this.updateIndicator();
        });
      }
      return;
    }
    if (!key) return;
    const bindings = this.inputBindings();
    if (this.handleMarkChord(event, key, pdfWindow, bindings)) return;
    if (this.#navigationModule?.smooth.isRepeat(event)) {
      this.input.replace(this.input.keyBuffer, this.input.countBuffer);
      event.preventDefault();
      event.stopImmediatePropagation();
      return;
    }
    const hadCount = this.input.countBuffer !== '';
    const decision = this.input.advance(mode, bindings, key, this.#surfaceMode === 'normal');
    if (decision.kind === 'pass') {
      this.refreshKeyGuide();
      this.updateIndicator();
      return;
    }
    if (decision.kind === 'execute') {
      this.#prefixGuide.clear();
      this.updateIndicator();
      if (!isReaderActionForMode(this.#surfaceMode, decision.action)) {
        event.preventDefault();
        event.stopImmediatePropagation();
        return;
      }
      const direction = focusDirectionForAction(decision.action);
      if (direction && !this.#dependencies.tutor) {
        if (this.#workspace?.focusDirection(direction, pdfWindow)) {
          event.preventDefault();
          event.stopImmediatePropagation();
        }
        return;
      }
      event.preventDefault();
      event.stopImmediatePropagation();
      if (captionJumpPending && decision.action === 'navigateBack') {
        this.showStatus(`→ ${t('reader.navigation.jumpCancelled', this.keyGuideLanguage())}`);
        return;
      }
      if (
        !hadCount &&
        (!this.#dependencies.tutor || isTutorAction(decision.action)) &&
        this.startSmoothHold(event, pdfWindow, decision.action)
      )
        return;
      this.executeAction(decision.action, decision.count, pdfWindow);
      return;
    }
    event.preventDefault();
    event.stopImmediatePropagation();
    this.refreshKeyGuide();
    this.updateIndicator();
    if (decision.kind === 'count') return;
    if (decision.timeoutAction === null && this.waitingForTutorChoice()) return;
    const current = this.invocationCurrent(pdfWindow);
    this.input.schedule(decision, keyGuideTimeout(decision), (resolved) => {
      if (this.#scope.disposed) return;
      this.#prefixGuide.clear();
      this.updateIndicator();
      if (resolved.kind === 'execute' && current())
        this.executeAction(resolved.action, resolved.count, pdfWindow);
    });
  }

  /** Retires prior presentation work before admitting a jump in the initiating PDF view. */
  #beginCaptionJump(window: PdfWindow): (() => boolean) | null {
    if (this.#scope.disposed || this.#nativeInput.ownsInput) return null;
    this.#annotations?.cancelCommentFocus();
    this.#interactionRevision += 1;
    return this.invocationCurrent(window);
  }

  private handleMarkChord(
    event: KeyboardEvent,
    key: KeyToken,
    pdfWindow: PdfWindow,
    bindings: BindingSnapshot,
  ): boolean {
    const navigation = this.#navigationModule;
    if (!navigation || this.#surfaceMode !== 'normal') return false;
    if (bindings.bindings['reader-normal:m'] || bindings.bindings['reader-normal:`']) return false;
    const { keyBuffer, countBuffer } = this.input;
    const single = keyBuffer.length === 1 ? keyBuffer[0] : undefined;
    const consume = (): void => {
      this.#prefixGuide.clear();
      event.preventDefault();
      event.stopImmediatePropagation();
    };
    if (
      this.#dependencies.tutor &&
      ((!keyBuffer.length && (key === 'm' || key === '`')) ||
        (single === 'd' && (key === 'm' || key === 'M')))
    ) {
      this.input.reset();
      consume();
      this.showTutorUnavailable();
      return true;
    }
    if (!keyBuffer.length && (key === 'm' || key === '`')) {
      this.input.replace([key], '');
      this.armMarkTimer();
      this.updateIndicator();
      consume();
      return true;
    }
    if (single === 'm' && /^[a-z0-9]$/.test(key)) {
      this.input.replace([], countBuffer);
      void navigation.setMark(pdfWindow, key);
      consume();
      return true;
    }
    if (single === '`' && /^[a-z0-9]$/.test(key)) {
      this.input.replace([], countBuffer);
      void navigation.jumpMark(pdfWindow, key);
      consume();
      return true;
    }
    if (single === 'd' && key === 'm') {
      this.input.replace([single, key], countBuffer);
      this.armMarkTimer();
      this.updateIndicator();
      consume();
      return true;
    }
    if (single === 'd' && key === 'M') {
      this.input.replace([], countBuffer);
      void navigation.clearMarks();
      consume();
      return true;
    }
    if (
      keyBuffer.length === 2 &&
      keyBuffer[0] === 'd' &&
      keyBuffer[1] === 'm' &&
      /^[a-z0-9]$/.test(key)
    ) {
      this.input.replace([], countBuffer);
      void navigation.deleteMark(key);
      consume();
      return true;
    }
    return false;
  }
  private armMarkTimer(): void {
    this.input.scheduleReset(1200, () => this.updateIndicator());
  }

  private readerConsumesKey(key: KeyToken, pdfWindow: PdfWindow | undefined): boolean {
    if (this.#nativeInput.ownsInput) return key === 'escape';
    const selection = this.#selection;
    const actions = selection?.actions;
    const flash = selection?.flash;
    if (actions?.isOpen && pdfWindow && actions.ownsView(pdfWindow)) return true;
    if (flash?.isOpen && pdfWindow && flash.ownsView(pdfWindow)) return true;
    if (this.#hints?.links.hasHints && pdfWindow && this.#hints?.links.ownsView(pdfWindow))
      return true;
    if (this.#hints?.copy.hasHints && pdfWindow && this.#hints?.copy.ownsView(pdfWindow))
      return true;
    const { keyBuffer, countBuffer } = this.input;
    if ((keyBuffer.length || countBuffer) && (key === 'escape' || key === 'backspace')) return true;
    if (
      (keyBuffer.length === 1 && (keyBuffer[0] === 'm' || keyBuffer[0] === '`')) ||
      (keyBuffer.length === 2 && keyBuffer[0] === 'd' && keyBuffer[1] === 'm')
    )
      return /^[a-z0-9]$/.test(key);
    const transition = advanceInput(
      {
        mode: readerBindingMode(this.#surfaceMode),
        keyBuffer,
        countBuffer,
        bindings: this.inputBindings(),
        allowCountPrefix: this.#surfaceMode === 'normal',
      },
      key,
    );
    if (transition.kind === 'pass') return false;
    if (transition.kind !== 'execute') return true;
    if (!isReaderActionForMode(this.#surfaceMode, transition.action)) return true;
    if (this.#dependencies.tutor && !isTutorAction(transition.action)) return true;
    const direction = focusDirectionForAction(transition.action);
    return direction ? (this.#workspace?.canFocusDirection(direction) ?? false) : true;
  }

  private executeAction(action: ActionId, count: number, pdfWindow: PdfWindow | null): void {
    if (this.#scope.disposed || this.#nativeInput.ownsInput) return;
    if (this.#dependencies.tutor && !isTutorAction(action)) {
      this.showTutorUnavailable();
      return;
    }
    this.#annotations?.cancelCommentFocus();
    // Drain a replaced view before a fresh action can acquire resources in its reused Window.
    this.#viewLifecycle.sync();
    if (!this.#modules.available(readerBindingMode(this.#surfaceMode), action)) return;
    if (!isReaderActionForMode(this.#surfaceMode, action)) {
      this.#dependencies.host.logger.debug(
        `ignored Reader action ${String(action)} in ${this.#surfaceMode} mode`,
      );
      return;
    }
    this.#interactionRevision += 1;
    this.#markJumpRevision += 1;
    this.executeReaderAction(action, count, pdfWindow);
  }

  private executeReaderAction(
    action: ReaderAction,
    count: number,
    pdfWindow: PdfWindow | null,
  ): void {
    if (action === 'openCommandPalette') {
      if (!pdfWindow || this.#scope.disposed) return;
      const ownerWindow = readerMainWindow(this.#dependencies.reader);
      if (!ownerWindow) return;
      const actionsTagsItemIDs = readerActionsTagsItemIDs(this.#dependencies.reader);
      const isActionsTagsCurrent = this.invocationCurrent(pdfWindow, null);
      this.#dependencies.host.main.openCommandPalette(ownerWindow, {
        mode: 'normal',
        bindingMode: 'reader-normal',
        actions: READER_NORMAL_ACTIONS.filter((action) =>
          this.#modules.available('reader-normal', action),
        ),
        bindings: this.availableBindings(),
        language: this.keyGuideLanguage(),
        actionsTagsTarget: {
          itemIDs: actionsTagsItemIDs,
          isCurrent: isActionsTagsCurrent,
        },
        execute: (nextAction, _count) => {
          if (this.#scope.disposed) return;
          const active = this.#navigationHost.activePdfWindow();
          if (!active || !this.readerViewForWindow(active)) return;
          this.executeAction(nextAction, 0, active);
        },
      });
      return;
    }
    if (!pdfWindow) return;
    if (isReaderNavigationAction(action)) {
      this.#navigationModule?.executeAction(action, pdfWindow, count);
      return;
    }
    if (isReaderSelectionAction(action)) {
      this.#selection?.executeAction(action, pdfWindow);
      return;
    }
    if (isReaderAnnotationAction(action)) {
      this.#annotations?.executeAction(action, pdfWindow);
      return;
    }
    if (isReaderWorkspaceAction(action)) {
      this.#workspace?.executeAction(action, pdfWindow);
      return;
    }
    const ownerWindow = readerOwnerWindow(this.#dependencies.reader) ?? null;
    const main = this.#dependencies.host.main;
    const number = Math.max(1, count || 1);
    switch (action) {
      case 'mainAddByIdentifier':
        main.openAddByIdentifier(readerMainWindow(this.#dependencies.reader) ?? null);
        return;
      case 'findAllItems':
        main.openAllItemsPicker(ownerWindow);
        return;
      case 'findCollectionItems':
        main.openCollectionItemsPicker(ownerWindow);
        return;
      case 'findNotes':
        main.openNotesPicker(ownerWindow);
        return;
      case 'managePlugins':
        main.openPluginManager(ownerWindow);
        return;
      case 'openZoteroBases': {
        const isCurrent = this.invocationCurrent(pdfWindow, null);
        main.openZoteroBasesFromReader(
          readerMainWindow(this.#dependencies.reader) ?? null,
          (message) => {
            if (isCurrent()) this.showStatus(message);
          },
        );
        return;
      }
      case 'openNeoSettings':
        main.openSettingsFromReader(ownerWindow);
        return;
      case 'openTutor':
        main.openTutorFromReader(readerMainWindow(this.#dependencies.reader) ?? null);
        return;
      case 'navigateBack':
        main.navigateBackFromReader(ownerWindow, number);
        return;
      case 'navigateForward':
        main.navigateForwardFromReader(ownerWindow, number);
        return;
      case 'showInLibrary':
        main.showReaderItemInLibrary(
          ownerWindow,
          READER_ITEM_TARGET.resolve(this.#dependencies.reader),
        );
        return;
      case 'switchTab':
        main.openTabPicker(ownerWindow);
        return;
      case 'closeCurrentTab':
        main.closeReaderTab(ownerWindow);
        return;
      case 'previousTab':
        main.cycleReaderTab(ownerWindow, -1);
        return;
      case 'nextTab':
        main.cycleReaderTab(ownerWindow, 1);
        return;
      default:
        break;
    }
    if (action === 'addTag' || action === 'removeTag') {
      this.#dependencies.host.main.openReaderTagPicker(
        readerOwnerWindow(this.#dependencies.reader) ?? null,
        READER_ITEM_TARGET.resolve(this.#dependencies.reader),
        action === 'addTag',
      );
      return;
    }
    if (action === 'addToCollection' || action === 'removeFromCollection') {
      const ownerWindow = readerOwnerWindow(this.#dependencies.reader) ?? null;
      this.#dependencies.host.main.openReaderCollectionPicker(
        ownerWindow,
        action === 'addToCollection',
        () => {
          const selectedID = ownerWindow ? readerSelectedTabID(ownerWindow) : undefined;
          if (
            this.#scope.disposed ||
            !selectedID ||
            readerByTabID(selectedID) !== this.#dependencies.reader
          )
            return READER_ITEM_TARGET.resolve(null);
          return READER_ITEM_TARGET.resolve(this.#dependencies.reader);
        },
      );
      return;
    }
    if (action === 'mainYankCitekey') {
      this.#library?.yankCitekeys(READER_ITEM_TARGET.resolve(this.#dependencies.reader));
      return;
    }
    switch (action) {
      case 'followLink':
      case 'copyTarget': {
        this.#hints?.copy.close();
        this.#hints?.links.close();
        const flash = this.#selection?.flash;
        if (flash?.isOpen) flash.cancel();
        this.#navigationModule?.smooth.stop(true);
        this.input.reset();
        this.#prefixGuide.clear();
        pdfWindow.focus();
        if (action === 'copyTarget') this.#hints?.copyTarget(pdfWindow);
        else this.#hints?.followLink(pdfWindow);
        break;
      }
      case 'recolorBlue': {
        const { reader } = this.#dependencies;
        if (
          this.#annotations &&
          (selectedAnnotationIDs(reader).length > 0 ||
            this.#annotationNavigation.selectedAnnotationKey(reader))
        ) {
          void this.#annotations.recolor(pdfWindow, COLORS.blue);
          break;
        }
        const scroll = (): boolean => this.scrollToPagePosition(pdfWindow, 'bottom');
        this.executeReaderNavigation(
          pdfWindow,
          { kind: 'action', action, surface: 'reader' },
          () => scroll(),
          { admission: 'motion', onUnavailable: scroll },
        );
        break;
      }
      case 'enterInsert':
        if (!this.#annotations?.openComment(pdfWindow)) this.enterNativeInput();
        break;
      default:
        return assertNever(action);
    }
  }

  private themeRoot(root: HTMLElement): () => void {
    const window = root.ownerDocument.defaultView;
    if (!window) return () => undefined;
    let manager = this.#themeManagers.get(window);
    if (!manager) {
      manager = new ThemeManager(
        readerWindow(this.#dependencies.reader) ?? window,
        this.#dependencies.host.preferences,
      );
      this.#themeManagers.set(window, manager);
    }
    return manager.add(root);
  }

  private createIndicator(document: Document | null): HTMLElement | null {
    if (!document) return null;
    const existing = document.getElementById('zotero-vim-mode-indicator');
    existing?.remove();
    const indicator = document.createElement('div');
    indicator.id = 'zotero-vim-mode-indicator';
    indicator.className = 'neo-appearance neo-statusbar';
    document.body?.appendChild(indicator);
    return indicator;
  }

  private setMode(mode: ReaderMode): void {
    this.#annotations?.cancelCommentFocus();
    this.#interactionRevision += 1;
    const previousMode = this.#surfaceMode;
    const selection = this.#selection;
    const flash = selection?.flash;
    if (flash?.isOpen) flash.cancel();
    if (this.#hints?.links.hasHints) this.#hints?.links.cancelHints();
    this.#hints?.copy.close();
    if (previousMode === 'visual' && mode !== 'visual') {
      selection?.actions.close();
      this.#dependencies.selection?.clearOwner(this);
    }
    if (mode !== 'normal') this.#navigationModule?.smooth.stop(true);
    this.#surfaceMode = mode;
    this.input.reset();
    this.#prefixGuide.clear();
    if (mode !== 'visual') this.clearNativeSelection();
    if (mode !== 'visual') selection?.range.leave();
    this.updateIndicator();
  }

  /** Let a learner read the displayed choices without a countdown. */
  private waitingForTutorChoice(): boolean {
    return (
      !!this.#dependencies.tutor &&
      isGuidePrefix(this.availableBindings(), readerBindingMode(this.mode), this.input.keyBuffer)
    );
  }

  private refreshKeyGuide(): void {
    this.#prefixGuide.refresh(() => {
      const config = keyGuideConfig(this.#dependencies.host.preferences);
      return {
        input: this.input,
        mode: readerBindingMode(this.mode),
        bindings: this.availableBindings(),
        enabled:
          (this.#dependencies.tutor !== undefined || config.enabled) &&
          !this.#nativeInput.ownsInput,
        language: this.keyGuideLanguage(),
        delayMs: config.delayMs,
        fontSizePx: config.fontSizePx,
        document: readerWindow(this.#dependencies.reader)?.document ?? null,
        theme: { add: (root) => this.themeRoot(root as HTMLElement) },
      };
    });
  }

  private keyGuideLanguage(): KeyGuideLanguage {
    return neoCommandLanguage(this.#dependencies.host.preferences, zoteroLocale());
  }

  private liveIndicatorRoot(document?: Document): HTMLElement | null {
    const root = this.state.indicator;
    if (!root || isDeadObject(root)) return null;
    const reader = this.#dependencies.reader;
    // A tab switch or the layout status timer can run before Zotero retires its Reader entry.
    if (readerIsClosed(reader)) return null;
    const window = readerWindow(reader);
    if (window && isDeadObject(window)) return null;
    if (document && window?.document !== document) return null;
    return root;
  }

  private updateIndicator(): void {
    const root = this.liveIndicatorRoot();
    if (!root) return;
    const pdfWindow = this.#navigationHost.activePdfWindow();
    if (this.#nativeInput.ownsInput) {
      const label = t('reader.mode.native', this.keyGuideLanguage());
      this.renderIndicator(root, { visible: true, text: `-- ${label} --`, kind: 'insert' });
      return;
    }
    const { keyBuffer, countBuffer } = this.input;
    if (this.mode === 'normal' && !keyBuffer.length && !countBuffer) {
      if (this.#indicatorModel)
        this.renderIndicator(root, { ...this.#indicatorModel, visible: false });
      return;
    }
    const pending = `${countBuffer}${keyBuffer.join('')}`;
    if (this.mode === 'visual') {
      const selected = annotationText(pdfWindow?.getSelection()?.toString() ?? '');
      const language = this.keyGuideLanguage();
      const label = t(
        pdfWindow && readerSelectionIsFiltered(pdfWindow)
          ? 'reader.selection.bodyMode'
          : 'reader.selection.mode',
        language,
      );
      const hints = [
        label,
        t('reader.selection.count', language).replace('{count}', String(selected.length)),
      ];
      const bindings = this.availableBindings();
      for (const [action, message] of [
        [
          'openSelectionActions',
          this.#annotations ? 'reader.selection.annotateHint' : 'reader.selection.actionsHint',
        ],
        ['copySelection', 'reader.selection.copyHint'],
        ['flashText', 'reader.selection.endpointHint'],
        ['exitMode', 'reader.selection.cancelHint'],
      ] as const) {
        if (!selected && (action === 'openSelectionActions' || action === 'copySelection'))
          continue;
        const keys = shortcutsForAction(bindings, 'reader-select', action);
        const key = keys.find((key) => key === '<Enter>' || key === '<Esc>') ?? keys[0];
        if (key)
          hints.push(
            t(message, language).replace('{key}', () =>
              key.replace(/^<(Enter|Esc|Return)>$/u, '$1'),
            ),
          );
      }
      this.renderIndicator(root, {
        visible: true,
        text: `${hints.join(' · ')}${pending ? `  ${pending}` : ''}`,
        kind: 'visual',
      });
      return;
    }
    this.renderIndicator(root, {
      visible: true,
      text: `-- ${this.mode.toUpperCase()} --${pending ? `  ${pending}` : ''}`,
      kind: 'normal',
    });
  }

  private showStatus(message: string, duration = 2000): void {
    const root = this.liveIndicatorRoot();
    if (!root) return;
    const model: ReaderStatusReactModel = {
      visible: true,
      text: message,
      kind: message.startsWith('✓')
        ? 'success'
        : message.startsWith('→') || message.startsWith('▶')
          ? 'info'
          : 'error',
    };
    this.renderIndicator(root, model);
    this.schedule(duration, () => {
      if (this.#indicatorModel === model) this.updateIndicator();
    });
  }

  private renderIndicator(root: HTMLElement, model: ReaderStatusReactModel): void {
    this.#indicatorModel = model;
    if (this.#indicatorView) {
      this.#indicatorView.update(model);
      return;
    }
    if (!model.visible) return;
    const document = root.ownerDocument;
    this.#indicatorView = mountNativeReactView({
      surface: 'reader-status',
      root,
      model,
      dispatch: () => {},
      isCurrent: () =>
        !this.#scope.disposed && this.liveIndicatorRoot(document) === root && root.isConnected,
      loadingText: '',
      errorText: '',
      onError: (error) =>
        this.#dependencies.host.logger.debug(`Reader status view failed: ${String(error)}`),
    });
  }

  private modeEnabled(mode: Exclude<ReaderMode, 'normal'>): boolean {
    return (
      this.#dependencies.tutor !== undefined ||
      readerModeEnabled(this.#dependencies.host.preferences, mode)
    );
  }

  private scrollStep(): number {
    return readerScrollStep(this.#dependencies.host.preferences);
  }

  private defaultHighlightColor(): AnnotationColor {
    return COLORS[readerDefaultHighlightColor(this.#dependencies.host.preferences)];
  }

  private scrollContainer(pdfWindow: PdfWindow): HTMLElement {
    return readerScrollContainer(pdfWindow);
  }

  private scrollBy(pdfWindow: PdfWindow, x: number, y: number, smooth = false): void {
    const container = this.scrollContainer(pdfWindow);
    if (smooth && smoothScrollConfig(this.#dependencies.host.preferences).mode !== 'step') {
      try {
        container.scrollBy(cloneInto({ left: x, top: y, behavior: 'smooth' as const }, pdfWindow));
        return;
      } catch {
        // Fall through to coordinate scrolling where a host view rejects options objects.
      }
    }
    container.scrollBy(x, y);
  }

  private scrollTo(pdfWindow: PdfWindow, top: number, smooth = false): boolean {
    const container = this.scrollContainer(pdfWindow);
    if (smooth && smoothScrollConfig(this.#dependencies.host.preferences).mode !== 'step') {
      try {
        container.scrollTo(cloneInto({ top, behavior: 'smooth' as const }, pdfWindow));
        return true;
      } catch {
        // Fall through to numeric scrollTo.
      }
    }
    container.scrollTo(0, top);
    return true;
  }

  private viewport(pdfWindow: PdfWindow): number {
    return this.scrollContainer(pdfWindow).clientHeight || 600;
  }

  private scrollToPagePosition(
    pdfWindow: PdfWindow,
    position: 'top' | 'center' | 'bottom',
  ): boolean {
    const top = readerPagePositionTop(pdfWindow, position);
    return top === null ? false : this.scrollTo(pdfWindow, top, true);
  }

  private readerViewForWindow(pdfWindow: PdfWindow): ReaderViewRuntime | null {
    return readerViewForWindow(this.#dependencies.reader, pdfWindow);
  }

  private readerViewCurrent(window: PdfWindow): boolean {
    if (this.#scope.disposed || this.#nativeInput.ownsInput) return false;
    const reader = this.#dependencies.reader;
    const view = this.readerViewForWindow(window);
    if (!view || isDeadObject(window) || isDeadObject(view)) return false;
    const ownerWindow = readerOwnerWindow(reader);
    return (
      readerViewIsLive(reader, view, window) &&
      this.#navigationHost.activePdfWindow() === window &&
      (!reader.tabID || !ownerWindow || readerSelectedTabID(ownerWindow) === reader.tabID)
    );
  }

  /** Continuous holds ignore input revisions but still retire with their exact view and owner. */
  private invocationCurrent(
    pdfWindow: PdfWindow,
    revision: number | null = this.#interactionRevision,
  ): () => boolean {
    const reader = this.#dependencies.reader;
    const view = this.readerViewForWindow(pdfWindow);
    const document = isDeadObject(pdfWindow) ? null : pdfWindow.document;
    const tabID = reader.tabID;
    const ownerWindow = readerOwnerWindow(reader);
    return () => {
      if (
        this.#scope.disposed ||
        (revision !== null && this.#interactionRevision !== revision) ||
        !view ||
        isDeadObject(pdfWindow) ||
        isDeadObject(view) ||
        !document ||
        isDeadObject(document) ||
        pdfWindow.document !== document
      )
        return false;
      return (
        readerViewIsLive(reader, view, pdfWindow) &&
        this.#navigationHost.activePdfWindow() === pdfWindow &&
        (!tabID || !ownerWindow || readerSelectedTabID(ownerWindow) === tabID)
      );
    };
  }

  selectionContext(): ReaderSelectionContext | null {
    return this.#dependencies.tutor ? null : (this.#selection?.context() ?? null);
  }

  private copyText(text: string): void {
    const language = this.keyGuideLanguage();
    try {
      copyToClipboard(text);
      this.showStatus(
        t('reader.clipboard.copied', language).replace('{count}', String(text.length)),
        1200,
      );
    } catch (error) {
      this.#dependencies.host.logger.debug(`copy failed: ${String(error)}`);
      this.showStatus(t('reader.clipboard.failed', language));
    }
  }

  private enterNativeInput(): void {
    this.setMode('normal');
    this.#nativeInput.enter();
    const navigation = this.#navigationModule;
    navigation?.sidebar.deactivate();
    navigation?.smooth.stop(true);
    this.updateIndicator();
  }

  private availableBindings(): BindingSnapshot {
    const bindings = this.#modules.filterBindings(this.#dependencies.bindings());
    if (!this.#dependencies.tutor) return bindings;
    const cached = this.#tutorBindingCache;
    if (cached?.source === bindings) return cached.allowed;
    const allowed = new BindingSnapshot(
      bindings.entries.filter(({ action }) => isTutorAction(action)),
    );
    this.#tutorBindingCache = { source: bindings, allowed };
    return allowed;
  }

  private inputBindings(): BindingSnapshot {
    // Recognize unavailable default chords for feedback, but never advertise them in the guide.
    return this.#dependencies.tutor ? this.#dependencies.bindings() : this.availableBindings();
  }

  private showTutorUnavailable(): void {
    this.showStatus(t('reader.tutor.unavailable', this.keyGuideLanguage()));
  }

  /**
   * Starts a smooth hold after resolving a scroll action. The physical key may be direct
   * (`j`/`k` or a custom remap) or the final key of a multi-key chord such as `zh`/`zl`.
   */
  private startSmoothHold(event: KeyboardEvent, pdfWindow: PdfWindow, action: ActionId): boolean {
    const navigation = this.#navigationModule;
    if (
      !navigation ||
      navigation.smooth.mode === 'step' ||
      this.#surfaceMode !== 'normal' ||
      event.ctrlKey ||
      event.metaKey ||
      event.altKey
    )
      return false;
    const spec = smoothScrollSpec(action);
    if (!spec) return false;
    navigation.startSmooth(pdfWindow, event.key, spec, this.invocationCurrent(pdfWindow, null));
    return true;
  }

  private itemForReader(reader: ReaderRuntime): ItemRuntime | null {
    if (this.#dependencies.tutor || reader.itemID === undefined) return null;
    return (zoteroItem(reader.itemID) as ItemRuntime | undefined) ?? null;
  }

  private schedule(delay: number, task: () => void): ReaderTimer {
    const timer = setTimeout(() => {
      if (!this.#pendingTimers.delete(timer) || this.#scope.disposed) return;
      task();
    }, delay);
    this.#pendingTimers.add(timer);
    if (this.#scope.disposed) this.clearTimer(timer);
    return timer;
  }

  private clearTimer(timer: ReaderTimer | null): void {
    if (timer !== null) this.#pendingTimers.delete(timer);
    clearTimeout(timer ?? undefined);
  }
}
