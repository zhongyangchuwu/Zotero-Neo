import type {
  CommandPaletteContext,
  MainWindowControllerApi,
  MainWindowControllerDependencies,
  MainWindow,
} from '../core/contracts';
import { CleanupFailure, type Cleanup } from '../core/cleanup';
import { reportDiagnostic, reportDiagnosticError } from '../core/logging';
import type { NavigationIntent, NavigationPort, NavigationResult } from '../core/navigation';
import type { ItemTargetSet } from '../core/item-target';
import type { EcosystemPaletteCommand } from '../core/ecosystem-commands';
import type { EcosystemJumpRequest } from '../core/ecosystem-jump';
import { t, type TranslationKey } from '../i18n';
import {
  ACTIONS_BY_CONTEXT,
  isContextAction,
  isWindowCommand,
  type WindowCommand,
  focusDirectionForAction,
  isActionId,
  unhandledAction,
  type ActionId,
} from '../core/actions';
import {
  keyGuideConfig,
  LEADER_PREFERENCE_KEY,
  neoCommandLanguage,
  pickerMouseEnabled,
} from '../core/preferences';
import { bindingsFromPreferences, configuredLeader } from '../input/binding-preferences';
import type { BindingContext, BindingSnapshot } from '../core/binding-types';
import { compositionOwnsKey } from '../input/composition';
import type { KeyGuideLanguage } from '../core/key-guide';
import { keyString } from '../input/keys';
import { isDeadObject } from '../platform/cross-compartment';
import { asElement, isEditableElement, nativeCommandWidgetOwnsKey } from '../platform/dom';
import { runActionsTagsAction } from '../platform/actions-tags';
import { zoteroBasesApi, ZOTERO_BASES_PLUGIN_ID } from '../platform/zotero-bases';
import { focusMovedSynchronously } from '../platform/window-focus';
import { zoteroLocale } from '../platform/zotero-app';
import { zoteroItem } from '../platform/zotero-items';
import { resolveActiveSurface } from './active-surface';
import { MainWindowSession } from './session';
import { MainNavigation } from './navigation';
import { FuzzyPicker } from './picker';
import { createCommandsProvider } from './picker/providers/commands';
import { createTagModule } from '../modules/tags';
import { createWorksetsModule } from '../modules/worksets';
import { createLibraryModule } from '../modules/library';
import { createNotesModule } from '../modules/notes';
import { createNoteEditors } from '../modules/content-links/note-lifecycle';
import { createWorkspaceModule } from '../modules/workspace';
import type { PickerScope } from './picker/model';
import type { PickerOpenOptions } from './picker/types';
import {
  mainLibrarySelection,
  captureMainLibrary,
  mainNoteEditorWindows,
  mainReaderForTab,
  selectedMainTabID,
  selectedMainTabType,
  waitForMainLibrary,
  activateMainWindow,
  mainIdentifierLookupOwnsInput,
  mainQuickSearchOwnsInput,
  mainTagScope,
  currentMainItemCursorRef,
  mainItemCursorRow,
  mainSelectedItemRefs,
  mainTreeFocused,
  selectMainItemCursorAnchor,
  mainViewFilterState,
  applyMainQuickSearch,
  applyMainTagFilter,
  closeMainAdvancedSearch,
  mainPluginActive,
} from '../toolkit/main';
import { mainCursorItem, resolveMainEffectiveTargets } from './action-targets';
import { MAIN_ITEM_TARGET } from './main-item-target';
import { createExtensionsModule } from '../modules/extensions';
import { installItemDecoration } from './item-state-decoration';
import { MainNavigationExecutor } from './jump-history';
import { createCollectionsModule } from '../modules/collections';
import { installMainViewLifecycle } from './view-lifecycle';

type KeyboardEventWithHandled = KeyboardEvent & {
  _zvMainHandled?: boolean;
  _zvPickerHandled?: boolean;
};

interface Attachment {
  readonly window: MainWindow;
  readonly document: Document;
  session?: MainWindowSession;
}

class MainWindowController implements MainWindowControllerApi {
  readonly #dependencies: MainWindowControllerDependencies;
  readonly #sessions = new Map<Window, Attachment>();
  #stopping = false;
  readonly #navigation: MainNavigation;
  readonly #picker: FuzzyPicker;
  readonly #navigationExecutor: MainNavigationExecutor;

  constructor(dependencies: MainWindowControllerDependencies) {
    this.#dependencies = dependencies;
    this.#navigation = new MainNavigation(dependencies.logger, (window) => {
      if (this.session(window)) this.rescan(window);
    });
    this.#navigationExecutor = new MainNavigationExecutor(
      dependencies.logger,
      this.#navigation,
      {
        state: mainViewFilterState,
        applyQuickSearch: applyMainQuickSearch,
        applyTagFilter: applyMainTagFilter,
        closeAdvancedSearch: closeMainAdvancedSearch,
      },
      dependencies.reader,
      (window, session) => this.session(window) === session,
      (session) =>
        session.jumpTrail.open ||
        session.picker.open ||
        (session.modules?.worksets?.isPanelOpen ?? false),
    );
    this.#picker = new FuzzyPicker(
      dependencies.logger,
      this.#navigation,
      () => pickerMouseEnabled(dependencies.preferences),
      () => this.bindings(),
      (session) => this.session(session.window) === session,
      () => this.keyGuideLanguage(),
      (session) => session.modules?.worksets?.manageSelection(),
    );
  }

  private attachModules(
    window: MainWindow,
    session: MainWindowSession,
    isCurrent: () => boolean,
  ): void {
    const scope = this.#dependencies.modules.createScope({
      kind: 'main',
      identity: window,
      isCurrent,
    });
    const { logger, preferences } = this.#dependencies;
    const language = () => this.keyGuideLanguage();
    const status = (message: string, ms?: number) => this.#navigation.status(session, message, ms);
    const themeRoot = (root: HTMLElement) => session.theme.add(root);
    session.cleanup.add(() => scope.dispose());
    const choose = (kind: PickerScope, options: PickerOpenOptions): Cleanup | null => {
      const picker = session.picker;
      if (picker.open || !scope.isCurrent()) return null;
      void this.#picker.open(window, session, kind, options);
      if (session.picker !== picker || !picker.open) return null;
      return () => {
        if (session.picker === picker) this.#picker.close(session);
      };
    };
    const select = (
      itemID: number,
      intent: NavigationIntent,
      afterSelection?: () => void | Promise<void>,
    ) => {
      const pane = mainLibrarySelection(window);
      if (!pane) return null;
      return this.#navigationExecutor.execute(
        window,
        session,
        intent,
        this.#navigationExecutor.librarySelection(itemID, pane, { afterSelection }),
      );
    };
    const tags = scope.activate('tags', (owner) =>
      createTagModule(owner, {
        logger,
        preferences,
        status,
        readFilter: () => [...mainViewFilterState(window).tags],
        captureScopeTags: () => mainTagScope(window).getTags,
        applyFilter: (tags) => applyMainTagFilter(window, tags),
        choose: (options) => choose('tags', options),
      }),
    );
    const extensions = scope.activate('extensions', (owner) =>
      createExtensionsModule(owner, {
        window,
        logger,
        bindings: () => this.bindings(),
        themeRoot,
        language,
      }),
    );
    const collections = scope.activate('collections', (owner) =>
      createCollectionsModule(owner, {
        window,
        logger,
        language,
        status,
        captureCurrent: () => {
          const { picker } = session;
          const { open } = picker;
          const current = captureMainLibrary(window);
          return () =>
            scope.isCurrent() && current() && session.picker === picker && picker.open === open;
        },
        choose: (source, confirm, options) => {
          const { picker } = session;
          const isCurrent = () =>
            scope.isCurrent() && picker.ownsView?.() === true && session.picker === picker;
          const confirmMany = options?.confirmMany;
          return choose('collections', {
            source,
            layout: options?.layout,
            multiSelect: options?.multiSelect,
            confirmMany: confirmMany
              ? (candidates) => confirmMany(candidates, isCurrent, picker.committedQuery)
              : undefined,
            confirm: (candidate) => confirm(candidate, isCurrent, picker.committedQuery),
          });
        },
        navigate: async (collectionID) => {
          const execution = this.#navigationExecutor.execute(
            window,
            session,
            { kind: 'action', action: 'findCollections', surface: 'main' },
            this.#navigationExecutor.collectionSelection(window, session, collectionID),
          );
          const result = await execution.result;
          if (result.kind === 'failed') throw result.error;
          if (result.kind !== 'completed' && result.kind !== 'unchanged')
            throw new Error('Collection navigation is no longer available');
        },
      }),
    );
    const worksets = scope.activate('worksets', (owner) =>
      createWorksetsModule(owner, {
        window,
        logger,
        language,
        appearance: session.interactionAppearance,
        themeRoot,
        refreshItemDecorations: () => session.itemDecoration?.refresh(),
        prepareSelectionPanel: () => {
          this.#navigation.panel(window, session);
        },
        revealItem: (itemID, isCurrent) =>
          select(itemID, {
            kind: 'event',
            event: 'main-selection-panel.reveal',
            surface: 'main',
            isCurrent,
          }),
      }),
    );
    const library = scope.activate('library', (owner) =>
      createLibraryModule(owner, {
        window,
        logger,
        status,
        language,
        panel: () => this.#navigation.panel(window, session),
        focusPanel: (panel) => this.#navigation.focusPanel(window, session, panel),
        themeRoot,
        leaveVisual: () => {
          if (worksets?.isVisual) worksets?.cancel();
        },
        prepareQuickSearch: () => session.focusOwnership.markQuickSearchIntent(),
        prepareIdentifierLookup: () => {
          this.#picker.close(session);
          if (worksets?.isVisual) worksets?.cancel();
          session.input.reset();
        },
        choose,
        selectItem: async (itemID, intent) => {
          const execution = select(itemID, intent);
          if (!execution) throw new Error('Library item selection is unavailable');
          return execution.result;
        },
        executeNavigation: (intent, operation) =>
          this.#navigationExecutor.execute(window, session, intent, operation),
        scopeActivation: () => this.#navigationExecutor.scopeActivation(window, session),
      }),
    );
    const notes = scope.activate('notes', (owner) =>
      createNotesModule(owner, {
        window,
        logger,
        language,
        choose: (options) => choose('notes', options),
        selectNote: async (itemID, surface, isCurrent, afterSelection) => {
          const intent = { kind: 'action', action: 'findNotes', surface, isCurrent } as const;
          const selection = select(itemID, intent, afterSelection);
          if (selection) return selection.result;
          // Detached Reader/Note windows still own native note tabs. Opening a
          // note does not require creating a Library tab or borrowing another window.
          const tabID = selectedMainTabID(window);
          return this.#navigationExecutor.execute(window, session, intent, {
            dispatch: 'serial-navigation',
            start: async (attempt) => {
              if (!attempt.isCurrent() || selectedMainTabID(window) !== tabID)
                return { kind: 'stale' };
              await afterSelection();
              return attempt.isCurrent()
                ? { kind: 'completed', evidence: 'settled-change' }
                : { kind: 'stale' };
            },
          }).result;
        },
      }),
    );
    const workspace = scope.activate('workspace', (owner) =>
      createWorkspaceModule(owner, {
        window,
        logger,
        language,
        status,
        choose: (options) => choose('tabs', options),
        selectTab: (id) => this.#navigation.selectTab(window, id),
        cycleTab: (direction) => this.#navigation.cycleTab(window, direction),
        closeTab: () => this.#navigation.closePDF(window),
        navigate: (action, surface, move, isCurrent) =>
          this.executeImmediateNavigation(
            window,
            session,
            { kind: 'action', action, surface, isCurrent },
            move,
          ),
        selectInLibrary: (itemID, isCurrent) => {
          const execution = select(itemID, {
            kind: 'action',
            action: 'showInLibrary',
            surface: 'reader',
            isCurrent,
          });
          if (!execution) return null;
          return Promise.resolve(execution.result);
        },
      }),
    );
    if (scope.isCurrent())
      session.modules = {
        scope,
        tags,
        extensions,
        collections,
        worksets,
        library,
        notes,
        workspace,
      };
  }

  private cancelMainCurrentTarget(window: MainWindow, session: MainWindowSession): void {
    const worksets = session.modules?.worksets;
    if (worksets?.isVisual) {
      worksets?.cancel();
      return;
    }
    if (mainSelectedItemRefs(window).length <= 1) return;
    const row = mainItemCursorRow(window);
    if (row !== undefined && selectMainItemCursorAnchor(window, row))
      session.itemDecoration?.refresh();
  }

  private session(window: MainWindow): MainWindowSession | undefined {
    const entry = this.#sessions.get(this.#dependencies.identity(window));
    if (
      !entry ||
      !entry.session ||
      entry.session.cleanup.disposed ||
      isDeadObject(entry.window) ||
      entry.window.closed ||
      entry.window.document !== entry.document
    )
      return;
    return entry.session;
  }

  firstWindow(): MainWindow | undefined {
    for (const { window } of this.#sessions.values()) if (this.session(window)) return window;
  }

  syncLibrary(window: MainWindow): void {
    this.session(window)?.syncLibrary?.();
  }

  addWindow(window: MainWindow): void {
    if (this.#stopping || window.closed) return;
    const { identity, preferences, modules, logger } = this.#dependencies;
    const key = identity(window);
    const previous = this.#sessions.get(key);
    if (previous) {
      if (
        !isDeadObject(previous.document) &&
        identity(previous.document) === identity(window.document)
      )
        return this.syncLibrary(window);
      this.removeSession(key, previous);
      if (this.#sessions.has(key) || window.closed) return;
    }
    // Reserve before subscriptions, DOM insertion or logging can re-enter attachment.
    const entry: Attachment = { window, document: window.document };
    this.#sessions.set(key, entry);
    try {
      const session = new MainWindowSession(
        window,
        preferences,
        modules,
        this.#dependencies.mayClaimInitialLibraryFocus(),
      );
      if (this.#sessions.get(key) !== entry) return session.dispose();
      entry.session = session;
      const isCurrent = (): boolean => this.session(window) === session;
      if (!isCurrent()) return this.removeSession(key, entry);
      const addListener = session.cleanup.addEventListener.bind(session.cleanup);
      const editors = createNoteEditors(
        window,
        (event) => {
          if (isCurrent()) this.handleNativeNoteFocusKey(event, window, session);
        },
        (error) => reportDiagnosticError(logger, 'Note editor failed', error),
      );
      session.cleanup.add(() => editors.dispose());
      this.attachModules(window, session, isCurrent);
      if (!isCurrent()) return;
      const decoration = installItemDecoration(
        window,
        () => session.modules?.worksets?.marks ?? null,
        session.interactionAppearance,
        isCurrent,
      );
      if (!isCurrent()) {
        decoration.dispose();
        return;
      }
      session.itemDecoration = decoration;
      let ownsView: (() => boolean) | undefined;
      let releaseView: Cleanup | undefined;
      session.cleanup.add(() => releaseView?.());
      session.syncLibrary = () => {
        if (!isCurrent() || ownsView?.()) return;
        const previous = releaseView;
        releaseView = undefined;
        const current = (ownsView = captureMainLibrary(window));
        if (previous) {
          previous();
          if (!isCurrent() || ownsView !== current) return;
          this.#picker.close(session);
          session.jumpTrail.close();
          session.modules?.library?.closeLocalFind();
          this.deactivateMainSurface(session);
        }
        if (!isCurrent() || !current() || ownsView !== current) return;
        session.focusOwnership.start();
        const row = mainItemCursorRow(window);
        if (
          row !== undefined &&
          currentMainItemCursorRef(window) &&
          !mainSelectedItemRefs(window).length &&
          isCurrent() &&
          current()
        )
          selectMainItemCursorAnchor(window, row);
        if (!isCurrent() || !current() || ownsView !== current) return;
        const release = installMainViewLifecycle(window, this.#dependencies.logger, () => {
          if (!isCurrent() || ownsView !== current || !current()) return;
          session.modules?.worksets?.refresh();
          session.itemDecoration?.refresh();
        });
        if (!isCurrent() || ownsView !== current) release();
        else releaseView = release;
      };
      session.syncLibrary();
      if (!isCurrent()) return;
      this.#dependencies.logger.debug(`main window attached sessions=${this.#sessions.size}`);
      if (!isCurrent()) return;
      this.#dependencies.logger.diagnostic(`main window attached sessions=${this.#sessions.size}`);
      if (!isCurrent()) return;
      let readerScanFailed = false;
      const scan = (): void => {
        if (!isCurrent()) return;
        session.syncLibrary?.();
        if (!isCurrent()) return;
        try {
          this.rescan(window);
          if (readerScanFailed) {
            reportDiagnostic(
              this.#dependencies.logger,
              'Reader rescan recovered during Main window scan',
            );
            readerScanFailed = false;
          }
        } catch (error) {
          if (!readerScanFailed)
            reportDiagnosticError(
              this.#dependencies.logger,
              'Reader rescan failed during Main window scan',
              error,
            );
          readerScanFailed = true;
        }
        if (!isCurrent()) return;
        editors.sync(mainNoteEditorWindows(window));
        if (!isCurrent()) return;
        this.syncSurfaceActivation(window, session);
      };
      scan();
      if (!isCurrent()) return;
      const interval = window.setInterval(scan, 1000);
      session.cleanup.add(() => window.clearInterval(interval));
      if (!isCurrent()) return;
      for (let count = 1; count <= 4; count += 1) {
        const timer = window.setTimeout(scan, count * 250);
        session.cleanup.add(() => window.clearTimeout(timer));
        if (!isCurrent()) return;
      }
      const keydown: EventListener = (event) => {
        session.syncLibrary?.();
        this.onKeyDown(event as KeyboardEventWithHandled, window, session, editors);
      };
      const overlayKeydown: EventListener = (event) => {
        if (!isCurrent() || mainIdentifierLookupOwnsInput(window)) return;
        session.jumpTrail.sync();
        if (session.jumpTrail.open) session.jumpTrail.onKeyDown(event as KeyboardEvent);
        else if (session.picker.open)
          this.#picker.onKeyDown(event as KeyboardEventWithHandled, window, session);
      };
      addListener(window.document, 'keydown', keydown, true);
      if (!isCurrent()) return;
      addListener(window, 'keydown', overlayKeydown, true);
      if (!isCurrent()) return;
      // Native tab-content emits this after ZoteroPane follows the selected tab.
      // Capture it even when no focus event accompanies the tab selection.
      addListener(
        window.document,
        'tab-selection-change',
        (event) => {
          if (!(event as CustomEvent<{ selected: boolean }>).detail?.selected) return;
          session.syncLibrary?.();
          if (isCurrent()) this.syncSurfaceActivation(window, session);
        },
        true,
      );
      if (!isCurrent()) return;
      addListener(window.document, 'focusin', (event) => {
        session.syncLibrary?.();
        if (!isCurrent()) return;
        this.#navigation.observeFocus(window, session);
        if (session.settings.contains(event.target)) session.input.reset();
        this.syncSurfaceActivation(window, session);
      });
      if (!isCurrent()) return;
      session.cleanup.add(preferences.observe(LEADER_PREFERENCE_KEY, () => session.input.reset()));
      const commands = this.#dependencies.commands;
      if (commands && isCurrent())
        session.cleanup.add(
          commands.attachOwnedSurface('main', window, () => {
            if (!isCurrent() || resolveActiveSurface(window).kind !== 'main') return null;
            const tabType = selectedMainTabType(window);
            if (tabType && !tabType.startsWith('library')) return null;
            return {
              bindings: this.sessionBindings(session),
              mode: this.bindingMode(session),
              prefix: session.input.keyBuffer,
            };
          }),
        );
    } catch (error) {
      try {
        this.removeSession(key, entry);
      } catch (cleanupError) {
        reportDiagnosticError(
          this.#dependencies.logger,
          'Main attachment cleanup failed',
          cleanupError,
        );
      }
      throw error;
    }
  }

  removeWindow(window: MainWindow): void {
    const key = this.#dependencies.identity(window);
    const entry = this.#sessions.get(key);
    if (entry) this.removeSession(key, entry);
  }

  private removeSession(key: Window, entry: Attachment): void {
    if (this.#sessions.get(key) !== entry) return;
    this.#sessions.delete(key);
    const { session } = entry;
    if (!session) return;
    const modules = session.modules;
    session.modules = undefined;
    session.syncLibrary = undefined;
    const decoration = session.itemDecoration;
    session.itemDecoration = null;
    const failure = new CleanupFailure();
    failure.run(() =>
      this.#dependencies.logger.debug(`main window detached sessions=${this.#sessions.size}`),
    );
    failure.run(() =>
      this.#dependencies.logger.diagnostic(`main window detached sessions=${this.#sessions.size}`),
    );
    if (modules) failure.run(() => modules.scope.dispose());
    failure.run(() => decoration?.dispose());
    // A disposer can mount another session on the same native rows.
    failure.run(() => this.#sessions.get(key)?.session?.itemDecoration?.refresh());
    failure.run(() => session.dispose());
    failure.rethrow();
  }

  shutdown(): void {
    if (this.#stopping) return;
    this.#stopping = true;
    const failure = new CleanupFailure();
    for (const [key, entry] of this.#sessions) failure.run(() => this.removeSession(key, entry));
    this.#stopping = false;
    failure.rethrow();
  }

  openSettings(owner?: Window | null, focusTransfer = false): boolean {
    const target = owner ?? (this.#sessions.size === 1 ? this.firstWindow() : undefined);
    const resolved = target && this.session(target);
    if (!resolved || resolved.window.closed) return false;
    const window = resolved.window;
    this.#picker.close(resolved);
    resolved.jumpTrail.close(true);
    resolved.modules?.extensions?.close();
    resolved.modules?.worksets?.closePanel();
    resolved.modules?.library?.closeLocalFind();
    resolved.input.reset();
    this.#dependencies.commands?.resetSurface({ window, surface: 'main' });
    try {
      window.focus();
      if (this.session(window) !== resolved) return false;
      resolved.settings.openWorkspace(focusTransfer);
      return true;
    } catch (error) {
      this.#dependencies.logger.debug(`Settings open failed: ${String(error)}`);
      resolved.settings.close();
      return false;
    }
  }

  private deactivateMainSurface(session: MainWindowSession): void {
    if (session.modules?.worksets?.isVisual) session.modules?.worksets?.leave();
    this.resetMainInput(session);
  }

  private resetMainInput(session: MainWindowSession): void {
    session.input.reset();
    this.#dependencies.commands?.resetSurface({ window: session.window, surface: 'main' });
  }

  private syncSurfaceActivation(window: MainWindow, session: MainWindowSession): void {
    session.jumpTrail.sync();
    const active = resolveActiveSurface(window);
    if (active.kind !== 'main') this.deactivateMainSurface(session);
    session.modules?.worksets?.setStatusVisible(active.kind === 'main');
    this.#dependencies.reader.deactivateInactive(
      window,
      active.kind === 'reader' ? active.tabID : null,
    );
  }

  private executeImmediateNavigation(
    window: MainWindow,
    session: MainWindowSession,
    intent: NavigationIntent,
    move: () => boolean,
  ): void {
    this.#navigationExecutor.execute(window, session, intent, {
      dispatch: 'inline',
      start: (attempt) => {
        if (!move()) return { kind: 'unchanged' };
        const tabID = selectedMainTabID(window);
        if (tabID && selectedMainTabType(window) === 'library-loading') {
          // Keep tab movement immediate, but record its destination only once
          // the newly selected Library has restored its native state.
          return waitForMainLibrary(window, tabID).then((ready) =>
            ready && attempt.isCurrent() && selectedMainTabID(window) === tabID
              ? ({ kind: 'completed', evidence: 'settled-change' } as const)
              : ({ kind: 'stale' } as const),
          );
        }
        return { kind: 'completed', evidence: 'settled-change' };
      },
    });
  }
  private readerSession(owner: MainWindow | null): MainWindowSession | undefined {
    const session = owner && !isDeadObject(owner) ? this.session(owner) : undefined;
    if (!session)
      this.#dependencies.logger.debug('ignored Reader operation: no attached owner window');
    return session;
  }

  windowCommand(owner: MainWindow | null, command: WindowCommand, count: number): void {
    const session = this.readerSession(owner);
    if (session) this.runWindowCommand(session, 'reader', command, count);
  }

  private runWindowCommand(
    session: MainWindowSession,
    source: 'main' | 'reader',
    command: WindowCommand,
    count: number,
  ): void {
    const { window, modules } = session;
    switch (command) {
      case 'mainAddByIdentifier':
        modules?.library?.addByIdentifier();
        break;
      case 'findAllItems':
      case 'findCollectionItems':
        modules?.library?.findItems(command === 'findAllItems' ? 'all' : 'collection', source);
        break;
      case 'managePlugins':
        modules?.extensions?.open();
        break;
      case 'switchTab':
        modules?.workspace?.switchTab(source);
        break;
      case 'closeCurrentTab':
        modules?.workspace?.closeTab();
        break;
      case 'nextTab':
      case 'previousTab':
        modules?.workspace?.cycleTab(command === 'previousTab' ? -1 : 1, source);
        break;
      case 'navigateBack':
      case 'navigateForward':
        if (source === 'main' && modules?.worksets?.isVisual) modules.worksets.cancel();
        this.#navigationExecutor.traverse(window, session, command, count);
        break;
      case 'jump-trail.open':
        this.openJumpTrail(session);
        break;
      case 'openNeoSettings':
        this.openSettings(window);
        break;
      case 'openTutor':
        this.#dependencies.openTutor(window);
        break;
      default:
        return unhandledAction(command);
    }
  }

  private openJumpTrail(session: MainWindowSession): void {
    const { window, modules } = session;
    session.jumpTrail.sync();
    if (
      this.session(window) !== session ||
      session.jumpTrail.open ||
      session.settings.open ||
      session.picker.open ||
      modules?.library?.isLocalFindOpen ||
      modules?.worksets?.isPanelOpen ||
      modules?.extensions?.isOpen ||
      mainIdentifierLookupOwnsInput(window)
    )
      return;
    this.resetMainInput(session);
    const tabID = selectedMainTabID(window);
    const isCurrent = () => this.session(window) === session && selectedMainTabID(window) === tabID;
    // The PDF can already show the target page while the previous cursor still owns the stack.
    const pending = session.navigationCoordinator?.pending;
    if (pending) {
      session.jumpTrail.defer(pending, isCurrent, () => this.openJumpTrail(session));
      return;
    }
    const snapshot = this.#navigationExecutor.trail(window, session);
    const { reader, logger } = this.#dependencies;
    const pin = selectedMainTabType(window)?.startsWith('reader')
      ? reader.pinJumpLocation?.bind(reader, window)
      : undefined;
    session.jumpTrail.show(window, session.theme, {
      snapshot,
      logger,
      language: this.keyGuideLanguage(),
      isCurrent,
      jump: (index) => this.#navigationExecutor.jumpTo(window, session, snapshot, index),
      pin,
    });
  }

  openNotesPicker(owner: MainWindow | null, itemID: number | undefined): void {
    this.readerSession(owner)?.modules?.notes?.findNotes(
      itemID ? (zoteroItem(itemID) ?? null) : null,
      'reader',
    );
  }

  openZoteroBasesFromReader(
    ownerWindow: MainWindow | null,
    showStatus: (message: string) => void,
  ): void {
    const session = this.readerSession(ownerWindow);
    if (session) this.launchZoteroBases(session.window, session, showStatus);
  }

  async navigateEcosystem(
    request: EcosystemJumpRequest,
    label?: string,
  ): Promise<NavigationResult> {
    if (request.signal?.aborted) return { kind: 'cancelled', recorded: false };
    const session = this.session(request.sourceWindow);
    if (!session) return { kind: 'unavailable', recorded: false };
    return this.#navigationExecutor.navigate(session.window, session, request, label);
  }

  handleTabHistoryKey(
    window: Window,
    event: KeyboardEvent,
    tabType: 'neo-visuals' | 'zoterobases',
  ): boolean {
    const session = this.session(window);
    if (
      !session ||
      selectedMainTabType(window) !== tabType ||
      event.defaultPrevented ||
      compositionOwnsKey(event, false) ||
      nativeCommandWidgetOwnsKey(asElement(event.target)) ||
      nativeCommandWidgetOwnsKey(window.document.activeElement)
    )
      return false;
    const key = keyString(event);
    if (!key) return false;
    const node = this.sessionBindings(session).node('main-normal', [key]);
    if (
      !node?.children &&
      (node?.action === 'navigateBack' ||
        node?.action === 'navigateForward' ||
        node?.action === 'jump-trail.open')
    ) {
      event.preventDefault();
      event.stopPropagation();
      this.runWindowCommand(session, 'main', node.action, 0);
      return true;
    }
    return false;
  }

  private launchZoteroBases(
    window: MainWindow,
    session: MainWindowSession,
    showStatus: (message: string) => void,
  ): void {
    const isCurrent = () => this.session(window) === session;
    const open = async (): Promise<TranslationKey | undefined> => {
      try {
        const active = await mainPluginActive(ZOTERO_BASES_PLUGIN_ID);
        if (!isCurrent()) return;
        if (active === null) return 'status.zoteroBasesInstall';
        if (!active) return 'status.zoteroBasesEnable';

        const api = zoteroBasesApi();
        if (!api) return 'status.zoteroBasesUpdate';
        await api.open({ window });
      } catch (error) {
        reportDiagnosticError(this.#dependencies.logger, 'Could not open Zotero Bases', error);
        return 'status.zoteroBasesOpenFailed';
      }
    };
    void open()
      .then((notice) => {
        if (notice && isCurrent())
          showStatus(
            t(notice, this.keyGuideLanguage()).replace('<Space>', () =>
              configuredLeader(this.#dependencies.preferences),
            ),
          );
      })
      .catch((error: unknown) =>
        reportDiagnosticError(this.#dependencies.logger, 'Zotero Bases status failed', error),
      );
  }

  navigationForReader(ownerWindow: MainWindow | null): NavigationPort | null {
    const session = this.readerSession(ownerWindow);
    return session ? this.#navigationExecutor.port(session.window, session) : null;
  }

  showReaderItemInLibrary(ownerWindow: MainWindow | null, targets: ItemTargetSet<'reader'>): void {
    this.readerSession(ownerWindow)?.modules?.workspace?.showInLibrary(targets);
  }

  openReaderTagPicker(
    ownerWindow: MainWindow | null,
    targets: ItemTargetSet<'reader'>,
    present: boolean,
  ): void {
    const tags = this.readerSession(ownerWindow)?.modules?.tags;
    if (present) tags?.add(targets);
    else tags?.remove(targets);
  }

  openReaderCollectionPicker(
    ownerWindow: MainWindow | null,
    present: boolean,
    resolveTargets: () => ItemTargetSet<'reader'>,
  ): void {
    const collections = this.readerSession(ownerWindow)?.modules?.collections;
    if (!collections) return;
    const request = { source: 'reader', label: 'context item', resolveTargets } as const;
    if (present) collections.add(request);
    else collections.remove(request);
  }

  openCommandPalette(owner: MainWindow, context: CommandPaletteContext): void {
    const session = this.session(owner);
    if (!session) {
      this.#dependencies.logger.debug('ignored command palette: owner window detached');
      return;
    }
    const { window } = session;
    session.jumpTrail.close(true);
    activateMainWindow(window);
    const execute = context.execute;
    const commandContext = {
      window: context.commandWindow ?? window,
      surface: context.mode === 'normal' ? 'reader' : 'main',
      count: 0,
    };
    const registry = this.#dependencies.commands;
    let commands: readonly EcosystemPaletteCommand[] = [];
    const ownerContext: CommandPaletteContext = {
      ...context,
      actions:
        context.mode === 'normal'
          ? context.actions
          : context.actions.filter(
              (action) => session.modules?.scope.available(context.bindingMode, action) === true,
            ),
      execute: (action, count) => {
        if (this.session(window) !== session) {
          this.#dependencies.logger.debug('ignored command palette action: owner window detached');
          return;
        }
        if (
          context.mode !== 'normal' &&
          !session.modules?.scope.available(context.bindingMode, action)
        )
          return;
        execute(action, count);
      },
    };
    void this.#picker.open(window, session, 'commands', {
      source: createCommandsProvider(ownerContext, () => {
        commands = registry?.paletteCommands(commandContext) ?? [];
        return commands;
      }),
      observeSource: registry?.onHandoverChange,
      layout: { panes: 1, compact: false },
      closeBeforeConfirm: true,
      confirm: (item) => {
        if (item.kind === 'ecosystem-command') {
          if (this.session(window) === session && (context.isCurrent?.() ?? true))
            commands.find((command) => command.id === item.id)?.run();
          return;
        }
        if (item.kind === 'actions-tags' && typeof item.id === 'string') {
          const target = ownerContext.actionsTagsTarget;
          if (
            !target ||
            !item.id.startsWith('actions-tags:') ||
            this.session(window) !== session ||
            !target.isCurrent()
          )
            return;
          void runActionsTagsAction(item.id.slice('actions-tags:'.length), target.itemIDs)
            .then((executed) => {
              if (!executed && this.session(window) === session)
                this.#navigation.status(session, 'Actions & Tags action is no longer available');
            })
            .catch((error: unknown) => {
              reportDiagnosticError(
                this.#dependencies.logger,
                'Actions & Tags action failed',
                error,
              );
              if (this.session(window) === session)
                this.#navigation.status(session, 'Actions & Tags action failed');
            });
          return;
        }
        if (isActionId(item.id) && item.id !== 'openCommandPalette')
          ownerContext.execute(item.id, 0);
      },
    });
  }

  private bindings() {
    return bindingsFromPreferences(this.#dependencies.preferences);
  }

  private sessionBindings(session: MainWindowSession): BindingSnapshot {
    const bindings = this.bindings();
    return session.modules?.scope.filterBindings(bindings) ?? bindings;
  }

  private bindingMode(
    session: MainWindowSession,
  ): Extract<BindingContext, 'main-normal' | 'main-select'> {
    return session.modules?.worksets?.isVisual ? 'main-select' : 'main-normal';
  }
  private rescan = (window: MainWindow): void => this.#dependencies.reader.rescan(window);

  private onKeyDown(
    event: KeyboardEventWithHandled,
    window: MainWindow,
    session: MainWindowSession,
    editors: ReturnType<typeof createNoteEditors>,
  ): void {
    if (this.session(window) !== session) return;
    if (event.defaultPrevented || mainIdentifierLookupOwnsInput(window)) {
      this.resetMainInput(session);
      return;
    }
    if (event._zvMainHandled) return;
    event._zvMainHandled = true;
    session.jumpTrail.sync();
    if (session.jumpTrail.open) {
      session.jumpTrail.onKeyDown(event);
      return;
    }
    if (session.settings.open) {
      this.resetMainInput(session);
      // The owned modal handles Tab, Escape and recording in its actual DOM realm.
      if (session.settings.contains(event.target)) return;
      if (compositionOwnsKey(event, false)) {
        event.stopPropagation();
        return;
      }
      event.preventDefault();
      event.stopImmediatePropagation?.();
      event.stopPropagation();
      if (event.key === 'Escape') session.settings.close();
      return;
    }
    if (session.modules?.library?.isLocalFindOpen) {
      session.modules?.library?.handleLocalFindKey(event);
      return;
    }
    if (session.modules?.worksets?.isPanelOpen) {
      session.modules?.worksets?.handlePanelKey(event);
      return;
    }
    if (session.modules?.extensions?.isOpen) {
      session.modules?.extensions?.handleKey(event);
      return;
    }
    if (session.picker.open) {
      this.#picker.onKeyDown(event, window, session);
      return;
    }
    const target = asElement(event.target);
    if (target?.closest?.('#zotero-neo-invitation')) {
      session.input.reset();
      return;
    }
    const targetWindow = target?.ownerDocument?.defaultView;
    if (targetWindow && editors.owns(targetWindow, target?.ownerDocument)) return;
    const active = window.document.activeElement;
    const activeFrame =
      active?.localName === 'iframe' || active?.localName === 'browser'
        ? (active as HTMLIFrameElement).contentWindow
        : null;
    const activeSurface = resolveActiveSurface(window);
    // A third-party tab is not the library. Its input and Escape belong to
    // that tab, even if the library tree is still mounted behind it.
    const tabType = selectedMainTabType(window);
    if (activeSurface.kind === 'main' && tabType && !tabType.startsWith('library')) {
      this.resetMainInput(session);
      return;
    }
    if ((activeFrame && editors.owns(activeFrame)) || activeSurface.kind === 'note') {
      // Leave the note in charge of editing, including Escape. The iframe
      // listener handles commands dispatched inside that separate document.
      if (!targetWindow || targetWindow === window)
        this.handleNativeNoteFocusKey(event, window, session);
      return;
    }
    // Embedded Reader events still reach their view listener. Blurring its Flash input here
    // would cancel the interaction before the Reader can handle Escape or composition.
    if (
      active?.localName === 'browser' &&
      target?.ownerDocument &&
      target.ownerDocument !== window.document
    ) {
      // Zotero handles Alt+Up/Down in its PDF capture listener, before _onKeyDown.
      // Give the active pane's actual bindings first refusal, not a second page turn.
      if (
        activeSurface.kind === 'reader' &&
        event.altKey &&
        (event.key === 'ArrowUp' || event.key === 'ArrowDown') &&
        !compositionOwnsKey(event, false) &&
        !nativeCommandWidgetOwnsKey(target)
      )
        this.#dependencies.reader.forwardKey(event, window);
      return;
    }
    // The native query textbox owns Escape as well as typing and completion.
    if (mainQuickSearchOwnsInput(window)) {
      session.input.reset();
      return;
    }
    const editable = isEditableElement(active) ? active : isEditableElement(target) ? target : null;
    if (editable) {
      session.input.reset();
      if (event.key === 'Escape' && !compositionOwnsKey(event, false)) {
        event.preventDefault();
        event.stopPropagation();
        (editable as HTMLElement).blur();
      }
      return;
    }
    if (active?.localName === 'browser' || activeSurface.kind === 'reader') {
      this.#dependencies.reader.forwardKey(event, window);
      return;
    }
    if (compositionOwnsKey(event, false)) {
      this.#dependencies.commands?.resetSurface({ window, surface: 'main' });
      return;
    }
    if (nativeCommandWidgetOwnsKey(target) || nativeCommandWidgetOwnsKey(active)) {
      this.resetMainInput(session);
      return;
    }
    if (session.modules?.worksets?.isVisual && !mainTreeFocused(window, 'items')) {
      this.deactivateMainSurface(session);
      return;
    }
    const key = keyString(event);
    if (!key) return;
    const mode = this.bindingMode(session);
    const { input } = session;
    input.sync();
    const count = input.countBuffer ? Number.parseInt(input.countBuffer, 10) : 0;
    if (this.#dependencies.commands?.dispatchKey(event, { window, surface: 'main' }, count)) {
      input.reset();
      return;
    }
    const result = input.press(event, key, mode, this.sessionBindings(session), (ambiguous) => {
      const current = captureMainLibrary(window);
      const focus = window.document.activeElement;
      const target = ambiguous ? this.captureCommandTarget(session) : null;
      return {
        current: () =>
          this.session(window) === session &&
          current() &&
          window.document.activeElement === focus &&
          this.bindingMode(session) === mode &&
          resolveActiveSurface(window).kind === 'main',
        view: () => ({
          input,
          mode,
          bindings: this.sessionBindings(session),
          ...keyGuideConfig(this.#dependencies.preferences),
          language: this.keyGuideLanguage(),
          document: window.document,
          theme: session.theme,
        }),
        execute: (action, count) => {
          if (target?.() && isContextAction(mode, action))
            this.execute(action, window, session, count);
        },
      };
    });
    if (result === 'pass') return;
    if (result !== 'consumed') {
      const { action, count } = result;
      if (
        action === 'mainCancelTarget' &&
        event.key.toLowerCase() === 'escape' &&
        (!mainTreeFocused(window, 'items') ||
          !(session.modules?.worksets?.isVisual || mainSelectedItemRefs(window).length > 1))
      )
        return;
      if (
        (action === 'mainEnterSelect' || action === 'mainToggleSelection') &&
        !mainTreeFocused(window, 'items')
      )
        return;
      const direction = focusDirectionForAction(action);
      if (direction && !this.#navigation.focusDirection(window, session, direction)) return;
      event.preventDefault();
      event.stopPropagation();
      if (!direction && isContextAction(mode, action))
        this.execute(action, window, session, count, event.repeat);
      return;
    }
    event.preventDefault();
    event.stopPropagation();
  }

  // A short binding may resolve hundreds of milliseconds after the keydown. A
  // missing selection event must not let that command acquire a different item.
  private captureCommandTarget({ window, modules }: MainWindowSession) {
    const worksets = modules?.worksets;
    const selected = worksets?.selection.values();
    const native = mainSelectedItemRefs(window);
    const cursor = currentMainItemCursorRef(window);
    return () => {
      const now = currentMainItemCursorRef(window);
      if (cursor?.itemID !== now?.itemID || cursor?.libraryID !== now?.libraryID) return false;
      const refs = mainSelectedItemRefs(window);
      if (
        refs.length !== native.length ||
        refs.some(
          (ref, i) => ref.itemID !== native[i].itemID || ref.libraryID !== native[i].libraryID,
        )
      )
        return false;
      const items = worksets?.selection.values();
      return items?.length === selected?.length && !items?.some((ref, i) => selected?.[i] !== ref);
    };
  }

  private keyGuideLanguage(): KeyGuideLanguage {
    return neoCommandLanguage(this.#dependencies.preferences, zoteroLocale());
  }

  /** The only Neo key handling allowed in a native Note editor. */
  private handleNativeNoteFocusKey(
    event: KeyboardEvent,
    window: MainWindow,
    session: MainWindowSession,
  ): void {
    if (
      event.defaultPrevented ||
      !event.ctrlKey ||
      event.metaKey ||
      event.altKey ||
      event.shiftKey ||
      !/^[hjkl]$/.test(event.key) ||
      compositionOwnsKey(event, false)
    )
      return;

    const tabID = selectedMainTabID(window);
    const reader = tabID ? mainReaderForTab(tabID) : null;
    const mode = reader ? 'reader-normal' : 'main-normal';
    const direction = focusDirectionForAction(this.bindings().bindings[`${mode}:<C-${event.key}>`]);
    if (!direction) return;

    // Only synchronous focus movement can claim this native key event.
    const moved = focusMovedSynchronously(window, () => {
      if (direction === 'left' && reader?.focus) {
        try {
          void Promise.resolve(reader.focus()).catch((error) => {
            this.#dependencies.logger.debug(`focus reader error: ${String(error)}`);
          });
        } catch (error) {
          this.#dependencies.logger.debug(`focus reader error: ${String(error)}`);
        }
      } else {
        this.#navigation.focusDirection(window, session, direction);
      }
    });
    if (!moved) return;
    event.preventDefault();
    event.stopPropagation();
  }

  private execute(
    action: ActionId,
    window: MainWindow,
    session: MainWindowSession,
    count: number,
    shouldDebounce = false,
  ): void {
    const mode = this.bindingMode(session);
    const modules = session.modules;
    if (!modules?.scope.available(mode, action)) {
      this.#dependencies.logger.debug(`ignored Main action: ${String(action)}`);
      return;
    }
    const { library, worksets, collections, tags } = modules;
    if (isWindowCommand(action)) return this.runWindowCommand(session, 'main', action, count);
    if (action !== 'mainTrashItems' && isContextAction('main-select', action)) {
      worksets?.executeVisual(action, count, shouldDebounce);
      return;
    }
    switch (action) {
      case 'openCommandPalette': {
        const targets = resolveMainEffectiveTargets(
          window,
          worksets?.selection ?? null,
          worksets?.effectiveVisualTarget,
        );
        this.openCommandPalette(window, {
          mode: 'main',
          bindingMode: mode,
          actions: ACTIONS_BY_CONTEXT[mode],
          bindings: this.sessionBindings(session),
          isCurrent: () => this.session(window) === session,
          language: this.keyGuideLanguage(),
          actionsTagsTarget: targets.missing
            ? undefined
            : {
                itemIDs: targets.items.map((item) => item.id),
                isCurrent: () => this.session(window) === session,
              },
          execute: (nextAction, nextCount) => {
            if (this.session(window) === session)
              this.execute(nextAction, window, session, nextCount);
          },
        });
        break;
      }
      case 'openSettingsSnapshots':
        this.openSettings(window, true);
        break;
      case 'findCollections':
        collections?.find();
        break;
      case 'addItemsToCurrentCollection':
        collections?.addItems();
        break;
      case 'moveCollection':
        collections?.move();
        break;
      case 'createCollection':
        collections?.create();
        break;
      case 'renameCollection':
        collections?.rename();
        break;
      case 'deleteCollection':
        collections?.removeCollection();
        break;
      case 'findNotes':
        modules.notes?.findNotes(mainCursorItem(window) ?? null, 'main');
        break;
      case 'openZoteroBases':
        this.launchZoteroBases(window, session, (message) =>
          this.#navigation.status(session, message),
        );
        break;
      case 'manageSelection':
        worksets?.manageSelection();
        break;
      case 'mainTrashItems': {
        library?.trash({
          selection: worksets?.selection ?? null,
          currentTarget: worksets?.effectiveVisualTarget,
          afterTrash: worksets?.captureVisualCancel(),
        });
        break;
      }
      case 'mainFocusTree':
      case 'mainFocusLeft':
        this.#navigation.focusPanel(window, session, 'collections');
        break;
      case 'mainFocusItems':
      case 'mainFocusRight':
        this.#navigation.focusPanel(window, session, 'items');
        break;
      case 'focusReaderSplitLeft':
      case 'focusReaderSplitDown':
      case 'focusReaderSplitUp':
      case 'focusReaderSplitRight':
        this.#navigation.focusDirection(window, session, focusDirectionForAction(action)!);
        break;
      case 'addTag':
      case 'removeTag':
      case 'mainYankCitekey': {
        const targets = MAIN_ITEM_TARGET.resolve(
          window,
          worksets?.selection ?? null,
          worksets?.effectiveVisualTarget,
        );
        if (worksets?.isVisual) worksets.cancel();
        if (action === 'addTag') tags?.add(targets);
        else if (action === 'removeTag') tags?.remove(targets);
        else library?.yankCitekeys(targets);
        break;
      }
      case 'mainOpenPDF':
        library?.openItem(mainCursorItem(window) ?? null);
        break;
      case 'mainActivate':
        library?.activate(mainCursorItem(window) ?? null);
        break;
      case 'toggleTagFilter':
        tags?.toggleFilter();
        break;
      case 'clearTagFilters':
        tags?.clearFilters();
        break;
      case 'addToCollection':
      case 'removeFromCollection':
      case 'moveToCollection': {
        const currentTarget = worksets?.isVisual ? worksets.currentTarget() : undefined;
        if (worksets?.isVisual) worksets.cancel();
        const resolveTargets = () =>
          MAIN_ITEM_TARGET.resolve(window, worksets?.selection ?? null, currentTarget);
        const request = {
          source: 'main',
          label: worksets?.selection.size ? 'Selection' : 'context item',
          resolveTargets,
        } as const;
        if (action === 'moveToCollection') collections?.moveItems(request);
        else if (action === 'addToCollection') collections?.add(request);
        else collections?.remove(request);
        break;
      }
      case 'mainToggleSelection':
        worksets?.toggleCurrentTarget(shouldDebounce);
        break;
      case 'mainClearSelection':
        worksets?.clearSelection();
        break;
      case 'mainCancelTarget':
        this.cancelMainCurrentTarget(window, session);
        break;
      case 'mainEnterSelect':
        worksets?.enter();
        break;
      default:
        library?.dispatch(action, count, shouldDebounce);
    }
  }
}

export function createMainWindowController(
  dependencies: MainWindowControllerDependencies,
): MainWindowControllerApi {
  return new MainWindowController(dependencies);
}
