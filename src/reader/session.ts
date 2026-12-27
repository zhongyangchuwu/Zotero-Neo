import type {
  MainWindow,
  ReaderControllerDependencies,
  ReaderSelectionActionDefinition,
  ReaderSelectionContext,
} from '../core/contracts';
import type { EcosystemCommandContext, EcosystemCommands } from '../core/ecosystem-commands';
import type { ReaderJumpLocation } from '../core/navigation';
import { reportDiagnosticError } from '../core/logging';
import { sameNavigationLocation } from '../navigation/history';
import type {
  NavigationAttempt,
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
  readerVisualEnabled,
  readerScrollStep,
  scrollModeFromPreferences,
} from '../core/preferences';
import { copyToClipboard } from '../platform/clipboard';
import {
  acceptsDocumentKey,
  cloneInto,
  isDeadObject,
  listenToNativeEvent,
} from '../platform/cross-compartment';
import {
  asElement,
  asKeyboardEvent,
  isEditableElement,
  nativeCommandWidgetOwnsKey,
} from '../platform/dom';
import { mountNativeReactView } from '../platform/native-ui';
import { zoteroLocale } from '../platform/zotero-app';
import { zoteroItem } from '../platform/zotero-items';
import { compositionOwnsKey } from '../input/composition';
import { advanceInput } from '../input/engine';
import type { InputTimerHost } from '../input/runtime';
import type { KeyGuideLanguage } from '../core/key-guide';
import { keyString } from '../input/keys';
import { shortcutsForAction } from '../input/shortcut-catalog';
import type { BindingSnapshot, BindingContext, KeyToken } from '../core/binding-types';
import { t } from '../i18n';
import {
  ACTIONS_BY_CONTEXT,
  isContextAction,
  isReaderAction,
  isWindowCommand,
  focusDirectionForAction,
  type ActionId,
  unhandledAction,
} from '../core/actions';
import { GuidedInput, type PrefixGuideView } from '../ui/key-guide-runtime';
import { ThemeManager } from '../ui/theme';
import type { NativeReactView } from '../platform/native-ui-contracts';
import type { ReaderStatusReactModel } from './status-react-model';
import { ReaderAnnotationNavigationState } from './annotation-navigation-state';
import {
  createReaderNavigationModule,
  type ReaderNavigationModule,
} from '../modules/reader-navigation';
import { createReaderHintsModule, type ReaderHintsModule } from '../modules/reader-hints';
import { createReaderLibraryModule, type ReaderLibraryModule } from '../modules/library/reader';
import {
  createReaderSelectionModule,
  type ReaderSelectionModule,
} from '../modules/reader-selection';
import {
  createReaderAnnotationsModule,
  type ReaderAnnotationsModule,
} from '../modules/reader-annotations';
import { mountReaderOutline } from '../modules/reader-outline';
import {
  createReaderWorkspaceModule,
  type ReaderWorkspaceModule,
} from '../modules/workspace/reader';
import { ReaderNativeInput } from './native-input';
import { ReaderOverlayBroker, type ReaderOverlayPresentation } from './overlay-broker';
import { PaperWorkbench } from './paper-workbench';
import type { ReaderSidebarLifetime, ReaderSidebarSections } from './sidebar-sections';
import {
  leaseNativeBodySelection,
  normalizeAnnotationText,
  readerHasNativeBodyGesture,
  readerReadingMode,
  readerSelectionIsFiltered,
  readerTabIsActive,
  selectedAnnotationIDs,
} from '../toolkit/reader';
import {
  installReaderCommentLinks,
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
  readerWindow,
  readerIsClosed,
  readerByTabID,
  readerSelectedTabID,
  readerScrollContainer,
  readerPagePositionTop,
  readerFindInputFocused,
  flushReaderAnnotations,
  type ReaderNativeNavigation,
  type ReaderOwnedCompletion,
} from '../toolkit';
import { READER_ITEM_TARGET } from './item-target';
import { ReaderLocalLayout } from './local-layout';
import { smoothScrollSpec } from '../modules/reader-navigation/smooth-scroll';
import {
  COLORS,
  type ItemRuntime,
  type Mark,
  type PdfWindow,
  type ReaderMode,
  type ReaderRuntime,
  type ReaderSessionState,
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
    | {
        readonly selection?: SessionSelectionBridge;
        readonly overlays?: ReaderOverlayBroker;
        readonly sidebarSections?: ReaderSidebarSections;
        readonly commands?: EcosystemCommands;
        readonly tutor?: never;
      }
    | {
        readonly selection?: never;
        readonly overlays?: never;
        readonly sidebarSections?: never;
        readonly commands?: never;
        readonly tutor: { readonly save: TutorSave };
      }
  );

interface ReaderViewSlots {
  readonly scope: CleanupScope;
  readonly commandContext?: Omit<EcosystemCommandContext, 'count'>;
  overlay?: ReaderOverlayPresentation;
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
  readonly #ownerWindow: MainWindow | null;
  readonly #tabID: string | undefined;
  readonly #scope = new CleanupScope();
  readonly #pendingTimers = new Map<ReaderTimer, () => void>();
  readonly #hostKeyBridge: ReaderHostKeyBridge;
  readonly #jumpHistoryBridge: ReaderJumpHistoryBridge;
  readonly #viewLifecycle: ReaderViewLifecycle;
  readonly #paper?: PaperWorkbench;
  readonly #viewSlots = new Map<Window, ReaderViewSlots>();
  #sidebarSlots?: ReaderSidebarLifetime;
  #navigationModule: ReaderNavigationModule | null = null;
  readonly #startNavigation: () => void;
  readonly #navigationHost: ReaderNavigationHost;
  readonly #workspace: ReaderWorkspaceModule | null;
  readonly #annotationNavigation = new ReaderAnnotationNavigationState();
  readonly #modules: BuiltinModuleScope<'reader'>;
  readonly #library: ReaderLibraryModule | null;
  readonly #hints: ReaderHintsModule | null;
  readonly #annotations: ReaderAnnotationsModule | null;
  readonly #nativeInput: ReaderNativeInput;
  readonly #selection: ReaderSelectionModule | null;
  readonly #themes = new Map<Window, ThemeManager>();
  #indicatorView: NativeReactView<ReaderStatusReactModel> | null = null;
  #indicatorModel: ReaderStatusReactModel | null = null;
  readonly input = new GuidedInput(READER_INPUT_TIMERS);
  #markJumpRevision = 0;
  #surfaceMode: ReaderMode = 'normal';
  #interactionRevision = 0;
  readonly state: ReaderSessionState = { nativeSelection: null, indicator: null };

  constructor(dependencies: ReaderSessionDependencies) {
    this.#dependencies = dependencies;
    const { reader, tutor, host } = dependencies;
    this.#ownerWindow = readerOwnerWindow(reader) ?? null;
    this.#tabID = reader.tabID;
    const { logger, preferences } = host;
    const overlayBroker =
      dependencies.overlays ??
      (!tutor && this.#ownerWindow && reader.itemID ? new ReaderOverlayBroker(logger) : undefined);
    const debug = (message: string) => logger.debug(message);
    const language = () => this.keyGuideLanguage();
    const showStatus = (message: string, duration?: number) => this.showStatus(message, duration);
    const themeRoot = (root: HTMLElement) => this.themeRoot(root);
    const copyText = (text: string, current?: () => boolean) => this.copyText(text, current);
    const isViewCurrent = (window: PdfWindow) => this.readerViewCurrent(window);
    const capturePresentation = (window: PdfWindow) => this.invocationCurrent(window);
    const captureView = (window: PdfWindow) => this.invocationCurrent(window, null);
    const itemForReader = () =>
      tutor || reader.itemID === undefined
        ? null
        : ((zoteroItem(reader.itemID) as ItemRuntime | undefined) ?? null);
    const selectedAnnotationKey = () => this.#annotationNavigation.selectedAnnotationKey(reader);
    const rememberAnnotation = (key: string | null) =>
      this.#annotationNavigation.rememberAnnotation(key);
    const schedule = (delay: number, task: () => void) => this.schedule(delay, task);
    this.#modules = host.modules.createScope({
      kind: 'reader',
      identity: this,
      isCurrent: () => this.isCurrent(),
      mainOwner: () => (tutor ? null : this.ownerWindow),
      accepts: tutor
        ? (context, action) => context !== 'reader-marks' && isTutorAction(action)
        : undefined,
    });
    try {
      const attachment = reader.itemID;
      if (!tutor && this.#ownerWindow && attachment) {
        this.#paper = new PaperWorkbench(
          this.#ownerWindow,
          attachment,
          () => zoteroItem(attachment)?.getDisplayTitle() || 'PDF',
          themeRoot,
          (message) => {
            logger.diagnostic(message);
            this.showStatus(message);
          },
          (window, owns) => {
            const overlay = this.#viewSlots.get(window)?.overlay;
            if (!overlay) throw new Error('Reader view retired');
            return overlay.registerFigures(owns);
          },
          (window, destinationTrail, show, isCurrent) => {
            this.executeReaderNavigation(
              window,
              {
                kind: 'event',
                event: 'reader-visual.jump',
                surface: 'reader',
                destinationTrail,
                isCurrent,
              },
              show,
            );
          },
        );
      }
      this.#library = tutor
        ? null
        : this.#modules.activate('library', (owner) =>
            createReaderLibraryModule(owner, {
              status: (message) => this.showStatus(message),
              language,
              logger,
            }),
          );
      this.#hints = tutor
        ? null
        : this.#modules.activate('reader-hints', (owner) =>
            createReaderHintsModule(owner, {
              reader,
              viewForWindow: (window) => this.#viewLifecycle.capture(window)?.view ?? null,
              executeNavigation: (pdfWindow, intent, perform) =>
                this.executeReaderNavigation(pdfWindow, intent, perform),
              copyText,
              themeRoot,
              showStatus,
              debug,
              text: (key) => t(key, language()),
              diagnostic: (message) => logger.diagnostic(message),
            }),
          );
      this.#nativeInput = new ReaderNativeInput((pdfWindow) => {
        this.setMode('normal');
        pdfWindow.focus();
      });
      this.#annotations = this.#modules.activate('reader-annotations', (owner) =>
        createReaderAnnotationsModule(owner, {
          reader,
          target: tutor ?? {
            selectionParams: (window) => {
              const selection = this.state.nativeSelection;
              return selection?.window === window && selection.current() ? selection.params : null;
            },
          },
          capturePresentation,
          captureView,
          selectedAnnotationKey,
          rememberAnnotation,
          clearAnnotation: (key) => this.#annotationNavigation.clearAnnotation(key),
          clearNativeSelection: () => this.clearNativeSelection(),
          setModeNormal: () => this.setMode('normal'),
          defaultHighlightColor: () => COLORS[readerDefaultHighlightColor(preferences)],
          beginSelectionAction: (closePanel) => {
            this.#interactionRevision += 1;
            this.#markJumpRevision += 1;
            if (closePanel) this.#selection?.actions.close();
          },
          copyText: copyToClipboard,
          showStatus,
          language,
          debug,
        }),
      );
      this.#hostKeyBridge = new ReaderHostKeyBridge({
        reader,
        isCurrent: () => this.isCurrent(),
        nativeEditableFocused: () => this.nativeEditableFocused(),
        consumesKey: (key, pdfWindow) => this.readerConsumesKey(key, pdfWindow),
        debug,
      });
      this.#jumpHistoryBridge = new ReaderJumpHistoryBridge({
        reader,
        host: dependencies.jumpHost,
        navigation: () =>
          tutor || !this.isCurrent() ? null : host.main.navigationForReader(this.ownerWindow),
        debug,
      });
      this.#navigationHost = new ReaderNavigationHost({
        reader,
        activePdfWindow: () => this.#viewLifecycle.activePdfWindow(),
        setActivePdfWindow: (pdfWindow) => this.#viewLifecycle.setActivePdfWindow(pdfWindow),
        syncViews: () => this.#viewLifecycle.sync(),
        scrollBoundary: (last, pdfWindow) => {
          const container = readerScrollContainer(pdfWindow);
          container.scrollTo(
            0,
            last ? Math.max(0, container.scrollHeight - (container.clientHeight || 600)) : 0,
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
        debug,
      });
      this.#workspace = tutor
        ? null
        : this.#modules.activate('workspace', (owner) =>
            createReaderWorkspaceModule(owner, {
              isViewCurrent,
              toggleSplit: (type) => this.#navigationHost.toggleSplit(type),
              focusDirection: (direction) => this.#navigationHost.focusDirection(direction),
              canFocusDirection: (direction) => this.#navigationHost.canFocusDirection(direction),
            }),
          );
      const layout = new ReaderLocalLayout(reader);
      this.#scope.add(() => layout.dispose());
      this.#startNavigation = () => {
        if (this.#modules.enabled('reader-navigation')) return;
        this.#navigationModule = this.#modules.activate('reader-navigation', (owner) => {
          const module = createReaderNavigationModule(owner, {
            reader,
            navigationHost: this.#navigationHost,
            layout,
            smooth: {
              preferences,
              scrollBy: (pdfWindow, x, y) => readerScrollContainer(pdfWindow).scrollBy(x, y),
            },
            scrollTo: (window, top) => this.scroll(window, 'scrollTo', 0, top),
            markViewCurrent: (window) =>
              !!this.#viewLifecycle.capture(window) && canFilterReaderBody(reader),
            marks: tutor
              ? null
              : {
                  capturePresentation: () => {
                    const window = this.#navigationHost.activePdfWindow();
                    return window ? this.invocationCurrent(window) : () => false;
                  },
                  preferences,
                  itemForReader,
                  schedule,
                  showStatus,
                  log: debug,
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
              language,
              activePdfWindow: () => this.#navigationHost.activePdfWindow(),
              onAnnotation: rememberAnnotation,
              onDocumentAction: (action, pdfWindow) => {
                if (
                  !isViewCurrent(pdfWindow) ||
                  this.nativeEditableFocused() ||
                  this.#surfaceMode !== 'normal'
                )
                  return false;
                this.executeAction(action, 0, pdfWindow);
                return true;
              },
              onInput: () => {
                this.#markJumpRevision += 1;
                this.#interactionRevision += 1;
                this.resetInput();
              },
              themeRoot,
              schedule,
              clearTimer: (timer) => this.clearTimer(timer),
              log: debug,
            },
            actions: {
              executeNavigation: (window, intent, perform, admission) =>
                this.executeReaderNavigation(window, intent, perform, admission),
              clearAnnotation: () => this.#annotationNavigation.clearAnnotation(),
              scrollStep: () => readerScrollStep(preferences),
              viewport: (window) => readerScrollContainer(window).clientHeight || 600,
              scrollBy: (window, x, y, smooth) => this.scroll(window, 'scrollBy', x, y, smooth),
              scrollToPagePosition: (window, position) =>
                this.scrollToPagePosition(window, position),
              reader,
              itemForReader,
              selectedAnnotationKey,
              filterColor: () => this.#annotations?.filterColor() ?? null,
              rememberAnnotation,
              invocationCurrent: capturePresentation,
              showStatus,
              debug,
            },
            showStatus,
            debug,
          });
          module.marks?.load(reader);
          module.sidebar.start();
          return module;
        });
      };
      this.#selection = this.#modules.activate('reader-selection', (owner) =>
        createReaderSelectionModule(owner, {
          reader,
          layout,
          activeWindow: () => this.#navigationHost.activePdfWindow(),
          isViewCurrent,
          capturePresentation,
          captureView,
          mode: () => this.#surfaceMode,
          setMode: (mode) => this.setMode(mode),
          enabled: () => this.visualEnabled(),
          invalidateNativeSelection: () => this.clearNativeSelection(),
          noteOwner: () => this.#dependencies.selection?.noteOwner(this),
          clearOwner: () => this.#dependencies.selection?.clearOwner(this),
          updateIndicator: () => this.updateIndicator(),
          scrollContainer: readerScrollContainer,
          scrollBy: (window, x, y) => this.scroll(window, 'scrollBy', x, y),
          copyText,
          themeRoot,
          language,
          registeredActions: (context, isCurrent) =>
            this.#dependencies.selection?.registered(context, isCurrent) ?? [],
          contributedActions: (window, language) =>
            this.#annotations?.selectionActions(window, language) ?? [],
          showStatus,
          debug,
        }),
      );
      const onViewportChange = (pdfWindow: PdfWindow): void => {
        const selection = this.#selection;
        selection?.refreshLayout(pdfWindow);
        selection?.flash.onViewportChange(pdfWindow);
        this.#hints?.targets.onViewportChange(pdfWindow);
      };
      this.#viewLifecycle = new ReaderViewLifecycle({
        reader,
        timerWindow: dependencies.firstPdfWindow,
        isCurrent: () => this.isCurrent(),
        onKeyDown: (event, pdfWindow) => this.handleKeyDown(event, pdfWindow),
        onKeyUp: (event) => this.handleKeyUp(event),
        onReady: (window) => {
          const view = this.#viewLifecycle.capture(window);
          if (!view || (!overlayBroker && !dependencies.commands)) return;
          const scope = new CleanupScope();
          const slots: ReaderViewSlots = {
            scope,
            commandContext: dependencies.commands ? { window, surface: 'reader' } : undefined,
          };
          this.#viewSlots.set(window, slots);
          if (overlayBroker) {
            const overlay = overlayBroker.attach(reader, window, view.current);
            slots.overlay = overlay;
            scope.add(() => overlay.dispose());
          }
          if (dependencies.commands && !scope.disposed)
            scope.add(
              dependencies.commands.attachOwnedSurface('reader', window, () =>
                view.current() &&
                canFilterReaderBody(reader) &&
                !this.#nativeInput.ownsInput &&
                !this.#selection?.actions.ownsView(window) &&
                !this.#selection?.flash.ownsView(window) &&
                !this.#hints?.targets.ownsView(window)
                  ? {
                      bindings: this.availableBindings(),
                      mode: readerBindingMode(this.mode),
                      prefix: this.input.keyBuffer,
                    }
                  : null,
              ),
            );
          if (!scope.disposed) this.#paper?.track(window);
        },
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
          this.#hints?.targets.close(undefined, 'interaction');
          this.resetInput();
          const commandContext = this.#viewSlots.get(pdfWindow)?.commandContext;
          if (commandContext) dependencies.commands?.resetSurface(commandContext);
          this.#navigationModule?.sidebar.deactivate();
        },
        onBlur: (pdfWindow, event) => {
          this.#annotations?.cancelCommentFocus(pdfWindow);
          this.#interactionRevision += 1;
          this.#navigationModule?.smooth.stop(true);
          if (this.#dependencies.tutor || event.target === pdfWindow) this.cancelPendingChord();
          this.#selection?.flash.onBlur(pdfWindow, event);
          this.#hints?.targets.close(pdfWindow, 'labels');
        },
        onSelectionChange: (pdfWindow) => {
          if (this.#annotations?.ownsPendingSelection(pdfWindow)) return;
          this.#interactionRevision += 1;
          if (
            this.state.nativeSelection?.window === pdfWindow &&
            pdfWindow.getSelection()?.isCollapsed
          )
            this.clearNativeSelection();
        },
        onScroll: (pdfWindow) => {
          onViewportChange(pdfWindow);
          if (this.#surfaceMode === 'visual') this.#selection?.range.refresh(pdfWindow, false);
        },
        onResize: onViewportChange,
        attachBodySelection: (pdfWindow, current) => {
          const release = leaseNativeBodySelection(
            reader,
            pdfWindow,
            () => current() && canFilterReaderBody(reader),
            debug,
          );
          this.#selection?.refreshLayout(pdfWindow);
          return () => {
            const failure = new CleanupFailure();
            failure.run(release);
            failure.run(() => this.#selection?.releaseView(pdfWindow));
            failure.rethrow();
          };
        },
        onTextLayerRendered: (pdfWindow) => {
          if (isViewCurrent(pdfWindow))
            this.#navigationModule?.sidebar.onTextLayerRendered(pdfWindow);
          this.#selection?.refreshLayout(pdfWindow);
        },
        releaseView: (pdfWindow) => {
          this.#annotations?.cancelCommentFocus(pdfWindow);
          this.#interactionRevision += 1;
          if (this.state.nativeSelection?.window === pdfWindow) this.clearNativeSelection();
          const selection = this.#selection;
          const failure = new CleanupFailure();
          failure.run(() => this.#paper?.release(pdfWindow));
          const slots = this.#viewSlots.get(pdfWindow);
          this.#viewSlots.delete(pdfWindow);
          slots?.scope.dispose(failure);
          failure.run(() => this.cancelPendingChord());
          failure.run(() => selection?.releaseView(pdfWindow));
          failure.run(() => this.#hints?.targets.close(pdfWindow));
          failure.run(() => selection?.actions.releaseView(pdfWindow));
          failure.run(() => selection?.flash.releaseView(pdfWindow));
          failure.run(() => this.#navigationModule?.smooth.releaseView(pdfWindow));
          const theme = this.#themes.get(pdfWindow);
          this.#themes.delete(pdfWindow);
          failure.run(() => theme?.dispose());
          failure.run(() => this.#jumpHistoryBridge.releaseWindow(pdfWindow));
          failure.rethrow();
        },
        syncHostBridge: () => {
          this.#hostKeyBridge.sync();
          this.#jumpHistoryBridge.sync();
          this.#paper?.sync(canFilterReaderBody(reader));
          this.#sidebarSlots?.sync();
        },
      });
      this.#scope.add(() => this.input.dispose());
      this.#scope.add(() => {
        const failure = new CleanupFailure();
        for (const timer of this.#pendingTimers.keys()) failure.run(() => this.clearTimer(timer));
        failure.rethrow();
      });
    } catch (error) {
      try {
        const failure = new CleanupFailure();
        this.#scope.dispose(failure);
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

  get reader(): ReaderRuntime {
    return this.#dependencies.reader;
  }
  /** Reader Surface mode is independent of feature input ownership. */
  get mode(): ReaderMode {
    return this.#surfaceMode;
  }

  get ownerWindow(): MainWindow | null {
    return this.#ownerWindow;
  }

  /** Moving a loaded tab preserves its Reader and documents, but invalidates this session. */
  isCurrent(): boolean {
    const { reader } = this;
    return (
      !this.#scope.disposed &&
      !isDeadObject(reader) &&
      !readerIsClosed(reader) &&
      (readerOwnerWindow(reader) ?? null) === this.#ownerWindow &&
      reader.tabID === this.#tabID
    );
  }

  /** Routes one Reader effect through exact-view ownership and evidence-based completion. */
  private executeReaderNavigation(
    pdfWindow: PdfWindow,
    intent: NavigationIntent,
    perform: (navigation: ReaderNativeNavigation) => unknown,
    admission: NavigationOperation['admission'] = 'replace',
  ): NavigationExecution | null {
    const { reader } = this;
    const presentation = this.#viewLifecycle.capture(pdfWindow);
    if (!presentation) return null;
    const { view } = presentation;
    const { tabID, itemID } = reader;
    const ownerWindow = this.ownerWindow;
    const isCurrent = (): boolean => {
      try {
        return (
          this.isCurrent() &&
          presentation.current() &&
          reader.itemID === itemID &&
          canFilterReaderBody(reader) &&
          (intent.isCurrent?.() ?? true)
        );
      } catch {
        return false;
      }
    };
    const capture = (): ReaderJumpLocation | null =>
      tabID ? this.#dependencies.jumpHost.captureReader(reader, tabID, view) : null;

    const port = this.#dependencies.tutor
      ? null
      : this.#dependencies.host.main.navigationForReader(ownerWindow);
    const start = (owner: NavigationAttempt | (() => boolean)) =>
      admission === 'motion' && (typeof owner === 'function' || owner.policy.kind === 'ignore')
        ? this.#jumpHistoryBridge.runIgnoredMotion(view, owner, perform)
        : this.#jumpHistoryBridge.runOwned(
            view,
            owner,
            perform,
            ReaderSession.finishReaderNavigation,
          );
    if (port)
      return port.execute(Object.freeze({ ...intent, isCurrent }), {
        dispatch: 'inline',
        admission,
        capture,
        start,
      });

    const unrecorded = (outcome: NavigationOutcome): NavigationResult => ({
      ...outcome,
      recorded: false,
    });
    const outcome = start(isCurrent);
    return {
      isCurrent,
      result: 'then' in outcome ? outcome.then(unrecorded) : unrecorded(outcome),
    };
  }
  private static finishReaderNavigation(
    value: unknown,
    completion: ReaderOwnedCompletion,
  ): NavigationOutcome | Promise<NavigationOutcome> {
    const { navigation } = completion;
    const { policy } = navigation;
    const explicit = isNavigationOutcome(value) ? value : null;
    if (explicit && explicit.kind !== 'completed') return explicit;
    if (value === false) return { kind: 'unavailable' };

    if (explicit?.kind === 'completed')
      return policy.kind === 'record' && policy.evidence === 'native-hard'
        ? { ...explicit, evidence: 'settled-change' }
        : explicit;
    return navigation.waitForView().then((settled): NavigationOutcome => {
      if (!navigation.isCurrent()) return { kind: 'stale' };
      if (!settled) return { kind: 'unchanged' };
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
    const current = this.invocationCurrent(pdfWindow, null);
    const isCurrent = () => revision === this.#markJumpRevision && current();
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
    const result = await execution.result;
    return result.kind === 'completed' && isCurrent();
  }

  get marks(): Readonly<Record<string, Mark>> {
    return this.#navigationModule?.marks?.values() ?? {};
  }

  start(): void {
    if (!this.isCurrent()) return;
    this.#dependencies.host.logger.debug(
      `injecting reader ${readerInstanceID(this.#dependencies.reader) ?? '?'}`,
    );
    const reader = this.reader;
    const indicator = this.createIndicator(readerWindow(reader)?.document ?? null);
    if (indicator) {
      if (this.#scope.disposed) return indicator.remove();
      this.state.indicator = indicator;
      this.#scope.add(this.themeRoot(indicator));
    }
    const sidebar = this.#dependencies.sidebarSections?.attach(reader, () => this.isCurrent());
    if (sidebar) {
      this.#sidebarSlots = sidebar;
      this.#scope.add(sidebar.dispose);
    }
    this.#viewLifecycle.start();
    this.activateInteraction();
    this.installOuterReaderListeners();
    this.#startNavigation();
    if (
      this.#dependencies.tutor &&
      (!this.#selection || !this.#annotations || !this.#navigationModule)
    )
      throw new Error('Tutor Reader actions are not available');
    if (this.#scope.disposed) return;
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
        installReaderCommentLinks(
          reader,
          (uri) => this.isCurrent() && openSafeURI(uri, this.ownerWindow),
        ),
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
    const failure = new CleanupFailure();
    this.#scope.dispose(failure);
    this.clearNativeSelection();
    failure.run(() => this.#nativeInput.release());
    failure.run(() => this.#viewLifecycle.dispose());
    failure.run(() => this.#hostKeyBridge.dispose());
    failure.run(() => this.#jumpHistoryBridge.dispose());
    for (const theme of this.#themes.values()) failure.run(() => theme.dispose());
    this.#themes.clear();
    const indicatorView = this.#indicatorView;
    this.#indicatorView = null;
    this.#indicatorModel = null;
    failure.run(() => indicatorView?.dispose());
    const indicator = this.state.indicator;
    this.state.indicator = null;
    failure.run(() => {
      if (indicator && !isDeadObject(indicator)) indicator.remove();
    });
    failure.run(() => this.#modules.dispose());
    failure.run(() => this.#dependencies.release());
    failure.rethrow();
  }

  acceptSelectionParams(params: AnnotationSelectionParams): void {
    if (!this.isCurrent() || this.#dependencies.tutor) return;
    this.#viewLifecycle.sync();
    const pdfWindow = this.#navigationHost.activePdfWindow();
    if (!pdfWindow) return;
    if ((!this.#selection && !this.#annotations) || !this.readerViewCurrent(pdfWindow)) return;
    this.#interactionRevision += 1;
    this.state.nativeSelection = {
      window: pdfWindow,
      current: this.invocationCurrent(pdfWindow, null),
      params,
    };
    if (
      this.#selection &&
      this.mode === 'normal' &&
      this.visualEnabled() &&
      !readerHasNativeBodyGesture(pdfWindow) &&
      !readerReadingMode(pdfWindow)
    )
      this.setMode('visual');
    if (this.#selection && this.mode === 'visual') this.#dependencies.selection?.noteOwner(this);
  }

  private clearNativeSelection(): void {
    this.state.nativeSelection = null;
  }

  activateInteraction(): void {
    if (!this.isCurrent()) return;
    this.#viewLifecycle.setBodySelectionActive(canFilterReaderBody(this.#dependencies.reader));
    this.#paper?.sync(canFilterReaderBody(this.reader));
  }

  async pinJumpLocation(
    location: ReaderJumpLocation,
    ownerCurrent: () => boolean,
  ): Promise<boolean> {
    const paper = this.#paper;
    if (!paper || !ownerCurrent() || !this.isCurrent() || !canFilterReaderBody(this.reader))
      return false;
    const window = this.#navigationHost.activePdfWindow();
    if (!window) return false;
    let view = this.#viewLifecycle.capture(window);
    if (!view) {
      this.#viewLifecycle.sync();
      view = this.#viewLifecycle.capture(window);
    }
    if (!view) return false;
    const { current: viewCurrent } = view;
    const current = () =>
      ownerCurrent() &&
      this.isCurrent() &&
      viewCurrent() &&
      canFilterReaderBody(this.reader) &&
      this.#navigationHost.activePdfWindow() === window;
    return current() && paper.pin(window, location, current);
  }

  deactivateInteraction(): void {
    if (!this.isCurrent()) return;
    this.#annotations?.cancelCommentFocus();
    this.#viewLifecycle.setBodySelectionActive(false);
    this.#paper?.sync(false);
    this.#markJumpRevision += 1;
    this.#interactionRevision += 1;
    this.#navigationModule?.sidebar.deactivate();
    this.#hints?.targets.close();
    this.#nativeInput.release();
    this.setMode('normal');
  }

  nativeEditableFocused(): boolean {
    const active = readerWindow(this.#dependencies.reader)?.document.activeElement ?? null;
    return isEditableElement(active);
  }

  focusAndHandle(event: KeyboardEvent): void {
    if (!this.isCurrent()) return;
    const pdfWindow = this.#navigationHost.activePdfWindow();
    if (!pdfWindow) return;
    // A host-forwarded key can reach a newly focused split before its first rescan.
    let target = this.#viewLifecycle.capture(pdfWindow);
    if (!target) {
      this.#viewLifecycle.sync();
      target = this.#viewLifecycle.capture(pdfWindow);
    }
    if (!target) return;
    const sidebarTarget = readerSidebarContainsTarget(this.#dependencies.reader, event.target);
    const source = asElement(event.target)?.ownerDocument;
    if (!sidebarTarget && source && source !== this.#ownerWindow?.document) {
      // A key captured in chrome on its way to the PDF must not move focus, or
      // consume a native shortcut when an override removed the Neo binding.
      const key = keyString(event);
      if (
        !acceptsDocumentKey(event, pdfWindow.document) ||
        !key ||
        !this.readerConsumesKey(key, pdfWindow)
      )
        return;
    } else if (!sidebarTarget) pdfWindow.focus();
    if (target.current() && this.#navigationHost.activePdfWindow() === pdfWindow)
      this.handleKeyDown(event, pdfWindow, sidebarTarget);
  }

  private installOuterReaderListeners(): void {
    const window = readerWindow(this.#dependencies.reader);
    const document = window?.document;
    if (!document) return;
    const listen = listenToNativeEvent.bind(null, this.#scope);
    if (!this.#dependencies.tutor) {
      const { reader, host } = this.#dependencies;
      const flush = (exit: 'blur' | 'pagehide' | 'dispose') => {
        void flushReaderAnnotations(reader, exit).catch((error: unknown) =>
          reportDiagnosticError(host.logger, 'Could not submit pending Reader annotations', error),
        );
      };
      listen(
        document,
        'focusout',
        (event) => {
          if (isEditableElement(asElement(event.target))) flush('blur');
        },
        true,
      );
      if (typeof window.addEventListener === 'function')
        listen(window, 'pagehide', (event) => {
          if (event.target !== document || ('persisted' in event && event.persisted)) return;
          // A closed tab's outer realm can die before the next outline poll or rescan.
          // Dispose while its listeners are callable; disposal also flushes annotations.
          if (readerIsClosed(reader)) this.dispose();
          else flush('pagehide');
        });
      this.#scope.add(() => flush('dispose'));
    }
    const interrupt = (): void => {
      if (!this.isCurrent()) return;
      this.#interactionRevision++;
      this.#annotations?.cancelCommentFocus();
    };
    listen(document, 'focusin', interrupt, true);
    if (this.#annotations && typeof window.addEventListener === 'function') {
      listen(window, 'pointerdown', interrupt, true);
      listen(window, 'blur', interrupt);
    }
    listen(
      document,
      'keydown',
      (event) => {
        const key = asKeyboardEvent(event);
        if (!key || !this.isCurrent() || readerWindow(this.reader)?.document !== document) return;
        const pdfWindow = this.#navigationHost.activePdfWindow();
        if (this.nativeEditableFocused() && !this.#nativeInput.ownsInput) {
          this.#annotations?.cancelCommentFocus();
          this.resetInput();
        } else if (pdfWindow) this.handleKeyDown(key, pdfWindow);
        if (!pdfWindow || key.key !== 'Enter' || compositionOwnsKey(key, false)) return;
        const active = document.activeElement;
        if (!active || !readerFindInputFocused(document)) return;
        const current = this.invocationCurrent(pdfWindow);
        this.schedule(150, () => {
          if (
            !current() ||
            isDeadObject(active) ||
            document.activeElement !== active ||
            !active.isConnected
          )
            return;
          if ('blur' in active && typeof active.blur === 'function') active.blur();
          if (current()) pdfWindow.focus();
        });
      },
      true,
    );
  }

  private handleKeyUp(event: KeyboardEvent): void {
    this.#navigationModule?.smooth.handleKeyUp(event);
  }

  private handleKeyDown(
    event: KeyboardEvent,
    pdfWindow: PdfWindow,
    sidebarTarget = readerSidebarContainsTarget(this.#dependencies.reader, event.target),
  ): void {
    if (!this.isCurrent()) return;
    const commands = this.#dependencies.commands;
    const commandContext = this.#viewSlots.get(pdfWindow)?.commandContext;
    const target = asElement(event.target);
    if (target?.closest?.('#neo-paper-workbench, .neo-reader-sections')) {
      if (commandContext) commands?.resetSurface(commandContext);
      return;
    }
    this.#annotations?.cancelCommentFocus();
    const sidebar = this.#navigationModule?.sidebar;
    if (!this.#nativeInput.ownsInput && sidebarTarget) {
      if (commandContext) commands?.resetSurface(commandContext);
      this.resetInput();
      sidebar?.handleKey(event);
      return;
    }
    sidebar?.deactivate();
    this.#navigationHost.activatePdfWindow(pdfWindow);
    this.#markJumpRevision += 1;
    // Palette-owned busy/IME keys do not retire the action whose result is still pending.
    const selection = this.#selection;
    const actions = selection?.actions;
    if (!this.#nativeInput.ownsInput && actions?.isOpen && actions.handleKey(event, pdfWindow)) {
      if (commandContext) commands?.resetSurface(commandContext);
      return;
    }
    // Capture before retiring the invocation. A modifier alone is not yet the Back command.
    const captionJumpPending = this.#navigationModule?.captionJumpPending;
    const key = keyString(event);
    if (captionJumpPending && !key) return;
    this.#interactionRevision += 1;
    if (this.#nativeInput.handleKey(event, pdfWindow)) {
      if (commandContext) commands?.resetSurface(commandContext);
      return;
    }
    const flash = selection?.flash;
    if (
      (flash?.isOpen && flash.handleKey(event, pdfWindow)) ||
      this.#hints?.targets.handleKey(event, pdfWindow)
    ) {
      if (commandContext) commands?.resetSurface(commandContext);
      return;
    }
    if (nativeCommandWidgetOwnsKey(target)) {
      if (commandContext) commands?.resetSurface(commandContext);
      return this.resetInput();
    }
    if (compositionOwnsKey(event, false)) {
      if (commandContext) commands?.resetSurface(commandContext);
      return;
    }
    if (!key) return;
    this.input.sync();
    const mode = readerBindingMode(this.#surfaceMode);
    const consume = () => {
      event.preventDefault();
      event.stopImmediatePropagation();
    };
    const bindings = this.inputBindings();
    const mark = this.markChord(key, bindings);
    const navigation = this.#navigationModule;
    if (mark && navigation) {
      if (commandContext) commands?.resetSurface(commandContext);
      consume();
      if (this.#dependencies.tutor) {
        this.input.reset();
        this.showTutorUnavailable();
      } else if (mark === 'prefix') {
        this.input.mark(key, this.invocationCurrent(pdfWindow, null), () => this.updateIndicator());
        this.updateIndicator();
      } else {
        this.input.reset();
        switch (mark) {
          case 'set':
            void navigation.setMark(pdfWindow, key);
            break;
          case 'jump':
            void navigation.jumpMark(pdfWindow, key);
            break;
          case 'delete':
            void navigation.deleteMark(key);
            break;
          case 'clear':
            void navigation.clearMarks();
            break;
        }
      }
      return;
    }
    if (this.#navigationModule?.smooth.isRepeat(event)) {
      if (commandContext) commands?.resetSurface(commandContext);
      this.input.replace(this.input.keyBuffer, this.input.countBuffer);
      consume();
      return;
    }
    const hadCount = this.input.countBuffer !== '';
    if (
      commandContext &&
      commands?.dispatchKey(
        event,
        commandContext,
        hadCount ? Number(this.input.countBuffer) : undefined,
      )
    ) {
      event.stopImmediatePropagation();
      this.resetInput();
      return;
    }
    const result = this.input.press(
      event,
      key,
      mode,
      bindings,
      () => {
        const revision = this.#interactionRevision;
        return {
          current: this.invocationCurrent(pdfWindow, null),
          view: () => this.guideView(),
          tutor: !!this.#dependencies.tutor,
          execute: (action, count) => {
            if (this.#interactionRevision === revision)
              this.executeAction(action, count, pdfWindow);
          },
        };
      },
      () => this.updateIndicator(),
    );
    this.updateIndicator();
    if (result === 'pass') return;
    if (
      result === 'consumed' ||
      !isContextAction(readerBindingMode(this.#surfaceMode), result.action)
    )
      return consume();
    const { action, count } = result;
    const direction = focusDirectionForAction(action);
    if (direction && !this.#dependencies.tutor) {
      if (this.#workspace?.focusDirection(direction, pdfWindow)) consume();
      return;
    }
    consume();
    if (captionJumpPending && action === 'navigateBack') {
      this.showStatus(`→ ${t('reader.navigation.jumpCancelled', this.keyGuideLanguage())}`);
      return;
    }
    if (
      !hadCount &&
      (!this.#dependencies.tutor || isTutorAction(action)) &&
      this.startSmoothHold(event, pdfWindow, action)
    )
      return;
    this.executeAction(action, count, pdfWindow);
  }

  /** Retires prior presentation work before admitting a jump in the initiating PDF view. */
  #beginCaptionJump(window: PdfWindow): (() => boolean) | null {
    if (!this.isCurrent() || this.#nativeInput.ownsInput) return null;
    this.#annotations?.cancelCommentFocus();
    this.#interactionRevision += 1;
    return this.invocationCurrent(window, null);
  }

  private cancelPendingChord(): void {
    if (!this.input.keyBuffer.length && !this.input.countBuffer) return;
    this.resetInput();
  }

  private resetInput(): void {
    this.input.reset();
    this.updateIndicator();
  }

  /** Host forwarding and dispatch must agree. A configured continuation wins even over dM. */
  private markChord(
    key: KeyToken,
    bindings: BindingSnapshot,
  ): 'prefix' | 'set' | 'jump' | 'delete' | 'clear' | undefined {
    if (!this.#navigationModule || this.#surfaceMode !== 'normal') return;
    const keys = this.input.keyBuffer;
    if (!keys.length && key !== 'm' && key !== '`' && key !== 'd') return;
    const node = bindings.node('reader-normal', keys);
    if (node?.action || node?.children?.[key]) return;
    if (!keys.length) return 'prefix';
    if (keys.length === 1 && keys[0] === 'd') {
      if (key === 'm') return 'prefix';
      if (key === 'M') return 'clear';
      return;
    }
    if (!/^[a-z0-9]$/.test(key)) return;
    if (keys.length === 1 && keys[0] === 'm') return 'set';
    if (keys.length === 1 && keys[0] === '`') return 'jump';
    if (keys.length === 2 && keys[0] === 'd' && keys[1] === 'm') return 'delete';
    return;
  }

  private readerConsumesKey(key: KeyToken, pdfWindow: PdfWindow | undefined): boolean {
    if (this.#nativeInput.ownsInput) return key === 'escape';
    const selection = this.#selection;
    const actions = selection?.actions;
    const flash = selection?.flash;
    if (actions?.isOpen && pdfWindow && actions.ownsView(pdfWindow)) return true;
    if (flash?.isOpen && pdfWindow && flash.ownsView(pdfWindow)) return true;
    if (pdfWindow && this.#hints?.targets.ownsView(pdfWindow)) return true;
    this.input.sync();
    const { keyBuffer, countBuffer } = this.input;
    if ((keyBuffer.length || countBuffer) && (key === 'escape' || key === 'backspace')) return true;
    const bindings = this.inputBindings();
    if (this.markChord(key, bindings)) return true;
    const transition = advanceInput(
      {
        mode: readerBindingMode(this.#surfaceMode),
        keyBuffer,
        countBuffer,
        bindings,
        allowCountPrefix: this.#surfaceMode === 'normal',
      },
      key,
    );
    if (transition.kind === 'pass') return false;
    if (transition.kind !== 'execute') return true;
    if (!isContextAction(readerBindingMode(this.#surfaceMode), transition.action)) return true;
    if (this.#dependencies.tutor && !isTutorAction(transition.action)) return true;
    const direction = focusDirectionForAction(transition.action);
    return direction ? (this.#workspace?.canFocusDirection(direction) ?? false) : true;
  }

  private executeAction(action: ActionId, count: number, pdfWindow: PdfWindow | null): void {
    if (!this.isCurrent() || this.#nativeInput.ownsInput) return;
    if (this.#dependencies.tutor && !isTutorAction(action)) {
      this.showTutorUnavailable();
      return;
    }
    this.#annotations?.cancelCommentFocus();
    // Drain a replaced view before a fresh action can acquire resources in its reused Window.
    this.#viewLifecycle.sync();
    const mode = readerBindingMode(this.#surfaceMode);
    if (!this.#modules.available(mode, action)) return;
    this.#interactionRevision += 1;
    this.#markJumpRevision += 1;
    if (action === 'openCommandPalette') {
      const ownerWindow = this.ownerWindow;
      if (!pdfWindow || !ownerWindow) return;
      const isCurrent = this.invocationCurrent(pdfWindow, null);
      this.#dependencies.host.main.openCommandPalette(ownerWindow, {
        mode: 'normal',
        bindingMode: 'reader-normal',
        actions: ACTIONS_BY_CONTEXT['reader-normal'].filter((action) =>
          this.#modules.available('reader-normal', action),
        ),
        bindings: this.availableBindings(),
        language: this.keyGuideLanguage(),
        commandWindow: pdfWindow,
        isCurrent,
        actionsTagsTarget: {
          itemIDs: readerActionsTagsItemIDs(this.reader),
          isCurrent,
        },
        execute: (nextAction) => {
          if (isCurrent()) this.executeAction(nextAction, 0, pdfWindow);
        },
      });
      return;
    }
    if (!pdfWindow) return;
    if (isReaderAction(mode, action, 'reader-navigation')) {
      this.#navigationModule?.executeAction(action, pdfWindow, count);
      return;
    }
    if (isReaderAction(mode, action, 'reader-selection')) {
      this.#selection?.executeAction(action, pdfWindow);
      return;
    }
    if (isReaderAction(mode, action, 'reader-annotations')) {
      this.#annotations?.executeAction(action, pdfWindow);
      return;
    }
    if (isReaderAction(mode, action, 'workspace')) {
      this.#workspace?.executeAction(action, pdfWindow);
      return;
    }
    const {
      reader,
      host: { main },
    } = this.#dependencies;
    const ownerWindow = this.ownerWindow;
    if (isWindowCommand(action))
      return main.windowCommand(ownerWindow, action, Math.max(1, count || 1));
    switch (action) {
      case 'findNotes':
        return main.openNotesPicker(ownerWindow, reader.itemID);
      case 'openZoteroBases': {
        const isCurrent = this.invocationCurrent(pdfWindow, null);
        main.openZoteroBasesFromReader(ownerWindow, (message) => {
          if (isCurrent()) this.showStatus(message);
        });
        return;
      }
      case 'showInLibrary':
        return main.showReaderItemInLibrary(ownerWindow, READER_ITEM_TARGET.resolve(reader));
      case 'addTag':
      case 'removeTag':
        return main.openReaderTagPicker(
          ownerWindow,
          READER_ITEM_TARGET.resolve(reader),
          action === 'addTag',
        );
      case 'mainYankCitekey':
        this.#library?.yankCitekeys(READER_ITEM_TARGET.resolve(reader));
        return;
      case 'addToCollection':
      case 'removeFromCollection': {
        const current = this.invocationCurrent(pdfWindow, null);
        return main.openReaderCollectionPicker(ownerWindow, action === 'addToCollection', () => {
          const selectedID = ownerWindow && readerSelectedTabID(ownerWindow);
          return READER_ITEM_TARGET.resolve(
            selectedID && current() && readerByTabID(selectedID) === reader ? reader : null,
          );
        });
      }
      case 'followLink':
      case 'copyTarget': {
        this.#hints?.targets.close();
        const flash = this.#selection?.flash;
        if (flash?.isOpen) flash.cancel();
        this.#navigationModule?.smooth.stop(true);
        this.input.reset();
        pdfWindow.focus();
        this.#hints?.[action](pdfWindow);
        break;
      }
      case 'recolorBlue': {
        if (
          this.#annotations &&
          (selectedAnnotationIDs(reader).length > 0 ||
            this.#annotationNavigation.selectedAnnotationKey(reader))
        ) {
          void this.#annotations.recolor(pdfWindow, COLORS.blue);
          break;
        }
        this.executeReaderNavigation(
          pdfWindow,
          { kind: 'action', action, surface: 'reader' },
          () => this.scrollToPagePosition(pdfWindow, 'bottom'),
          'motion',
        );
        break;
      }
      case 'enterInsert':
        if (!this.#annotations?.openComment(pdfWindow)) this.enterNativeInput();
        break;
      default:
        return unhandledAction(action);
    }
  }

  private themeRoot(root: HTMLElement): () => void {
    // Split roots share the outer palette, but each view must retire its subscriptions on detach.
    const owner = root.ownerDocument.defaultView;
    if (!owner || this.#scope.disposed) return () => undefined;
    let theme = this.#themes.get(owner);
    if (!theme) {
      theme = new ThemeManager(
        readerWindow(this.reader) ?? owner,
        this.#dependencies.host.preferences,
      );
      if (this.#scope.disposed) theme.dispose();
      else this.#themes.set(owner, theme);
    }
    return theme.add(root);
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
    this.#hints?.targets.close(undefined, 'labels');
    if (previousMode === 'visual' && mode !== 'visual') {
      selection?.actions.close();
      this.#dependencies.selection?.clearOwner(this);
    }
    if (mode !== 'normal') this.#navigationModule?.smooth.stop(true);
    this.#surfaceMode = mode;
    if (mode !== 'visual') {
      this.clearNativeSelection();
      selection?.range.leave();
    }
    const commands = this.#dependencies.commands;
    if (commands) {
      for (const { commandContext } of this.#viewSlots.values())
        if (commandContext) commands.resetSurface(commandContext);
    }
    this.resetInput();
  }

  private guideView(): PrefixGuideView {
    const config = keyGuideConfig(this.#dependencies.host.preferences);
    return {
      ...config,
      input: this.input,
      mode: readerBindingMode(this.mode),
      bindings: this.availableBindings(),
      enabled:
        (this.#dependencies.tutor !== undefined || config.enabled) && !this.#nativeInput.ownsInput,
      language: this.keyGuideLanguage(),
      document: readerWindow(this.reader)?.document ?? null,
      theme: { add: (root) => this.themeRoot(root as HTMLElement) },
    };
  }

  private keyGuideLanguage(): KeyGuideLanguage {
    return neoCommandLanguage(this.#dependencies.host.preferences, zoteroLocale());
  }

  private liveIndicatorRoot(document?: Document): HTMLElement | null {
    const root = this.state.indicator;
    if (!root || isDeadObject(root)) return null;
    if (!this.isCurrent()) return null;
    const { reader } = this;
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
    if (this.#selection?.actions.isOpen) {
      if (this.#indicatorModel)
        this.renderIndicator(root, { ...this.#indicatorModel, visible: false });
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
      const selected = normalizeAnnotationText(pdfWindow?.getSelection()?.toString() ?? '');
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

  private visualEnabled(): boolean {
    return (
      this.#dependencies.tutor !== undefined ||
      readerVisualEnabled(this.#dependencies.host.preferences)
    );
  }

  /** A single Gecko option-object boundary for absolute and relative scrolling. */
  private scroll(
    window: PdfWindow,
    operation: 'scrollBy' | 'scrollTo',
    x: number,
    y: number,
    smooth = false,
  ): boolean {
    const container = readerScrollContainer(window);
    if (smooth && scrollModeFromPreferences(this.#dependencies.host.preferences) !== 'step') {
      const offsets = operation === 'scrollBy' ? { left: x, top: y } : { top: y };
      try {
        container[operation](cloneInto({ ...offsets, behavior: 'smooth' as const }, window));
        return true;
      } catch {
        // Some native views support only coordinates.
      }
    }
    container[operation](x, y);
    return true;
  }

  private scrollToPagePosition(
    pdfWindow: PdfWindow,
    position: 'top' | 'center' | 'bottom',
  ): boolean {
    const top = readerPagePositionTop(pdfWindow, position);
    return top !== null && this.scroll(pdfWindow, 'scrollTo', 0, top, true);
  }

  private readerViewCurrent(window: PdfWindow): boolean {
    return (
      this.isCurrent() &&
      !this.#nativeInput.ownsInput &&
      !!this.#viewLifecycle.capture(window) &&
      this.#navigationHost.activePdfWindow() === window &&
      canFilterReaderBody(this.reader)
    );
  }

  /** Continuous holds ignore input revisions but still retire with their exact view and owner. */
  private invocationCurrent(
    pdfWindow: PdfWindow,
    revision: number | null = this.#interactionRevision,
  ): () => boolean {
    const { reader } = this;
    const { itemID } = reader;
    const chrome = readerWindow(reader);
    if (chrome && isDeadObject(chrome)) return () => false;
    const document = chrome?.document;
    const presentation = this.#viewLifecycle.capture(pdfWindow);
    return () =>
      this.isCurrent() &&
      (revision === null || this.#interactionRevision === revision) &&
      !!presentation &&
      presentation.current() &&
      this.#navigationHost.activePdfWindow() === pdfWindow &&
      readerWindow(reader) === chrome &&
      (!chrome || (!isDeadObject(chrome) && chrome.document === document)) &&
      reader.itemID === itemID &&
      canFilterReaderBody(reader);
  }

  selectionContext(): ReaderSelectionContext | null {
    return this.#dependencies.tutor || !this.isCurrent()
      ? null
      : (this.#selection?.context() ?? null);
  }

  private copyText(text: string, current?: () => boolean): boolean {
    const language = this.keyGuideLanguage();
    try {
      copyToClipboard(text);
      if (!current || current())
        this.showStatus(
          t('reader.clipboard.copied', language).replace('{count}', String(text.length)),
          1200,
        );
      return true;
    } catch (error) {
      this.#dependencies.host.logger.debug(`copy failed: ${String(error)}`);
      if (!current || current()) this.showStatus(t('reader.clipboard.failed', language));
      return false;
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
    return this.#modules.filterBindings(this.#dependencies.bindings());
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
      this.#surfaceMode !== 'normal' ||
      event.ctrlKey ||
      event.metaKey ||
      event.altKey
    )
      return false;
    const spec = smoothScrollSpec(action);
    if (!spec || navigation.smooth.mode === 'step') return false;
    navigation.startSmooth(pdfWindow, event.key, spec, this.invocationCurrent(pdfWindow, null));
    return true;
  }

  private schedule(delay: number, task: () => void): ReaderTimer {
    const deliver = () => {
      if (this.#pendingTimers.get(timer) !== deliver || this.#scope.disposed) return;
      this.#pendingTimers.delete(timer);
      task();
    };
    const timer = setTimeout(deliver, delay);
    if (this.#scope.disposed) clearTimeout(timer);
    else this.#pendingTimers.set(timer, deliver);
    return timer;
  }

  private clearTimer(timer: ReaderTimer | null): void {
    if (timer !== null && this.#pendingTimers.delete(timer)) clearTimeout(timer);
  }
}
