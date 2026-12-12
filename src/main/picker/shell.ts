import { CleanupFailure } from '../../core/cleanup';

import type { Logger } from '../../core/logging';
import type { MainWindow } from '../../core/contracts';
import { PICKER_OVERLAY_STYLE } from '../../ui/react/shells/main';
import { asElement } from '../../platform/dom';
import { nativeFocusedWindow } from '../../platform/window-focus';
import {
  bindCompositionState,
  compositionOwnsKey,
  isCommittedInput,
} from '../../input/composition';
import type { MainWindowSession } from '../session';
import { MainNavigation } from '../navigation';
import type { PickerItem, PickerScope } from './model';
import type { PickerCloseReason, PickerOpenOptions, PickerPane, PickerProvider } from './types';
import { fuzzyMatchScore } from '../../ui/fuzzy';
import { itemRowCells, pickerTitleMatches } from './item-row';
import { mountNativeReactView } from '../../platform/native-ui';
import type { PickerReactCommand, PickerReactModel, PickerReactRow } from './react-model';
import { t, type AppLanguage } from '../../i18n';
import type { ActionId } from '../../core/actions';

import { DEFAULT_BINDING_SNAPSHOT } from '../../input/bindings';
import type { BindingContext, BindingSnapshot } from '../../core/binding-types';
import { LocalBindingRuntime } from '../../input/local-binding-runtime';
import { nativeTokenReservation, shortcutsForAction } from '../../input/shortcut-catalog';
import { keyString } from '../../input/keys';
import { PICKER_INPUT_ACTIONS, PICKER_LIST_ACTIONS } from './action-capabilities';
type HandledKey = KeyboardEvent & { _zvPickerHandled?: boolean };
const H = 'http://www.w3.org/1999/xhtml';

interface PickerFocusSnapshot {
  readonly window: Window | null;
  readonly document: Document;
  readonly element: Element | null;
  readonly outerElement: Element | null;
}

/** Read native focus without retaining a dead content-window wrapper. */
function capturePickerFocus(document: Document): PickerFocusSnapshot | null {
  try {
    const window = nativeFocusedWindow() ?? null;
    if (window?.closed) return null;
    const focusedDocument = window?.document ?? document;
    if (focusedDocument.defaultView === null || focusedDocument.defaultView?.closed) return null;
    return {
      window,
      document: focusedDocument,
      element: focusedDocument.activeElement,
      outerElement: document.activeElement,
    };
  } catch {
    // A content frame can retire between the native focus lookup and document access.
    return null;
  }
}

function samePickerFocus(
  before: PickerFocusSnapshot | null,
  after: PickerFocusSnapshot | null,
): boolean {
  return Boolean(
    before &&
      after &&
      before.window === after.window &&
      before.document === after.document &&
      before.element === after.element &&
      before.outerElement === after.outerElement,
  );
}

function pickerRowFromEvent(event: Event, results: HTMLElement): HTMLElement | null {
  const target = asElement(event.target);
  if (!target) return null;
  const directTarget = (target as HTMLElement).dataset?.zvPickerRow === '1';
  const row = directTarget ? target : target.closest?.('[data-zv-picker-row="1"]');
  if (!row || !Array.from(results.children).includes(row)) return null;
  return row as HTMLElement;
}

function pickerRowIndex(event: Event, results: HTMLElement): number | null {
  const row = pickerRowFromEvent(event, results);
  if (!row) return null;
  const index = Number.parseInt(row.dataset.zvPickerIndex ?? '', 10);
  return Number.isInteger(index) ? index : null;
}

function isPrimaryMouseEvent(event: Event): boolean {
  const button = (event as MouseEvent).button;
  return typeof button !== 'number' || button === 0;
}

export class FuzzyPicker {
  readonly #logger: Logger;
  readonly #navigation: MainNavigation;
  readonly #mouseEnabled: () => boolean;
  readonly #bindings: () => BindingSnapshot;
  readonly #isSessionCurrent: (session: MainWindowSession) => boolean;
  readonly #language: () => AppLanguage;
  readonly #inspectWorkset?: (session: MainWindowSession) => void;
  readonly #projectedRows = new WeakMap<PickerItem[], readonly PickerReactRow[]>();
  readonly #sessions = new WeakSet<MainWindowSession>();

  constructor(
    logger: Logger,
    navigation: MainNavigation,
    mouseEnabled: () => boolean = () => false,
    bindings: () => BindingSnapshot = () => DEFAULT_BINDING_SNAPSHOT,
    isSessionCurrent: (session: MainWindowSession) => boolean,
    language: () => AppLanguage = () => 'en',
    inspectWorkset?: (session: MainWindowSession) => void,
  ) {
    this.#logger = logger;
    this.#navigation = navigation;
    this.#mouseEnabled = mouseEnabled;
    this.#bindings = bindings;
    this.#isSessionCurrent = isSessionCurrent;
    this.#language = language;
    this.#inspectWorkset = inspectWorkset;
  }

  async open(
    window: MainWindow,
    session: MainWindowSession,
    scope: PickerScope,
    options: PickerOpenOptions,
  ): Promise<void> {
    if (session.picker.open || !this.#isSessionCurrent(session)) return;
    this.#navigation.panel(window, session);
    const generation = ++session.picker.generation;
    if (!this.#sessions.has(session)) {
      this.#sessions.add(session);
      session.cleanup.add(() => this.close(session));
    }
    let orphanOverlay: HTMLElement | null = null;
    let orphanThemeCleanup: (() => void) | null = null;
    try {
      this.trace(`picker open scope=${scope}`);
      const provider = options.source;
      const panes = options.layout?.panes ?? 2;
      const initialPane = provider.initialFocusPane ?? 'search';
      const openPane = panes === 1 && initialPane === 'preview' ? 'search' : initialPane;
      session.picker.panes = panes;
      session.picker.marked = options.multiSelect ? new Map() : null;
      session.picker.provider = provider;
      session.picker.confirm = options.confirm ?? null;
      session.picker.confirmMany = options.confirmMany ?? null;
      session.picker.closeBeforeConfirm = options.closeBeforeConfirm ?? false;
      session.picker.onClose = options.onClose ?? null;
      session.picker.queue = Promise.resolve();
      const doc = window.document;
      const initialFocus = capturePickerFocus(doc);
      const previousElement = initialFocus?.element ?? doc.activeElement;
      const focusedWindow = initialFocus?.window ?? null;
      const create = (tag: string): HTMLElement => doc.createElementNS(H, tag);
      const overlay = create('div');
      overlay.id = 'zv-picker-overlay';
      overlay.className = 'picker-backdrop';
      orphanOverlay = overlay;
      overlay.style.cssText = PICKER_OVERLAY_STYLE;
      const modal = create('div');
      modal.className = 'picker-root neo-appearance';
      modal.dataset.pickerPanes = String(panes);
      if (options.layout?.compact ?? panes === 1) modal.dataset.pickerCompact = 'true';
      overlay.append(modal);
      (doc.body ?? doc.documentElement).append(overlay);
      const backdropCleanup = session.theme.add(overlay);
      orphanThemeCleanup = backdropCleanup;
      const modalCleanup = session.theme.add(modal, () => {
        // The new geometry can move the same selected row out of the viewport.
        modal.querySelector('.picker-row[selected]')?.scrollIntoView({ block: 'nearest' });
      });
      const themeCleanup = () => {
        try {
          modalCleanup();
        } finally {
          backdropCleanup();
        }
      };
      orphanThemeCleanup = themeCleanup;
      Object.assign(session.picker, {
        open: true,
        scope,
        overlay,
        composition: { active: false },
        committedQuery: '',
        confirming: false,
        status: '',
        loadingText: provider.loadingText || this.text('loading'),
        loadError: '',
        selected: 0,
        pendingSelectionID: undefined,
        filtered: [],
        items: [],
        focusPane: openPane,
        previousElement,
        previousWindow: focusedWindow,
        themeCleanup,
      });
      orphanOverlay = null;
      orphanThemeCleanup = null;
      const view = mountNativeReactView<PickerReactModel, PickerReactCommand>({
        surface: 'picker',
        root: modal,
        model: this.viewModel(session),
        dispatch: () => {
          if (
            !this.isCurrent(session, generation) ||
            !this.#mouseEnabled() ||
            !session.picker.provider?.target?.workset ||
            session.picker.confirming ||
            session.picker.composition.active
          )
            return;
          this.close(session, 'cancel');
          if (session.picker.generation === generation + 1 && this.#isSessionCurrent(session))
            this.#inspectWorkset?.(session);
        },
        isCurrent: () => this.isCurrent(session, generation),
        loadingText: provider.loadingText || this.text('loading'),
        errorText: this.text('openFailed'),
        onError: (error) => this.failure('picker React view', error),
      });
      session.picker.view = view;
      await view.ready;
      if (!this.isCurrent(session, generation)) return;
      const input = view.getElement('query') as HTMLInputElement | null;
      const results = view.getElement('results');
      const preview = panes === 2 ? view.getElement('preview') : null;
      const sourceButton = view.getElement('source') as HTMLButtonElement | null;
      if (!input || !results || (panes === 2 && !preview) || !sourceButton)
        throw new Error('Picker view is missing required parts');
      Object.assign(session.picker, { input, results, preview, sourceButton });
      session.picker.localBindings = new LocalBindingRuntime({
        bindings: this.#bindings,
        execute: (action, event) =>
          this.isCurrent(session, generation) && this.execute(action, event, session),
        schedule: (callback, delay) => window.setTimeout(callback, delay),
        clearTimer: (timer) => window.clearTimeout(timer),
      });
      this.trace(`picker mounted scope=${scope}`);
      this.refreshSource(session);
      const compositionCleanup = bindCompositionState(input, session.picker.composition);
      const localBindings = session.picker.localBindings;
      const deactivate = (): void => localBindings?.deactivate();
      const compositionStart = (): void => {
        localBindings?.deactivate();
        this.refreshSource(session);
      };
      const compositionEnd = (): void => this.refreshSource(session);
      input.addEventListener('compositionstart', compositionStart);
      input.addEventListener('compositionend', compositionEnd);
      overlay.addEventListener('focusout', deactivate);
      const inputHandler = (event: Event): void => {
        if (!this.isCurrent(session, generation)) return;
        if (!isCommittedInput(event, session.picker.composition.active)) return;
        if (input.value === session.picker.committedQuery) return;
        session.picker.committedQuery = input.value;
        this.filter(session, input.value);
      };
      input.addEventListener('input', inputHandler);
      const focusSearch = (): void => {
        if (this.isCurrent(session, generation)) this.markFocus(session, 'search');
      };
      const focusList = (): void => {
        if (this.isCurrent(session, generation)) this.markFocus(session, 'list');
      };
      const focusPreview = (): void => {
        if (this.isCurrent(session, generation)) this.markFocus(session, 'preview');
      };
      input.addEventListener('focus', focusSearch);
      input.addEventListener('click', focusSearch);
      results.addEventListener('focus', focusList);
      preview?.addEventListener('focus', focusPreview);
      const pointerRowHandler = (event: Event): void => {
        if (!this.isCurrent(session, generation)) return;
        if (!this.#mouseEnabled() || !isPrimaryMouseEvent(event)) return;
        const index = pickerRowIndex(event, results);
        if (index === null || index < 0 || index >= session.picker.filtered.length) return;
        session.picker.localBindings?.deactivate();
        event.preventDefault();
        event.stopPropagation();
        if (asElement(event.target)?.closest?.('.picker-check')) {
          this.toggleMark(session, index);
          return;
        }
        this.focusPane(session, 'list');
        this.selectRow(session, index);
      };
      const doubleClickRowHandler = (event: Event): void => {
        if (!this.isCurrent(session, generation)) return;
        if (!this.#mouseEnabled() || !isPrimaryMouseEvent(event)) return;
        const index = pickerRowIndex(event, results);
        const item = index === null ? undefined : session.picker.filtered[index];
        if (index === null || !item) return;
        if (asElement(event.target)?.closest?.('.picker-check')) return;
        session.picker.localBindings?.deactivate();
        // Selection previews may change while a previously admitted operation is pending.
        event.preventDefault();
        event.stopPropagation();
        this.focusPane(session, 'list');
        this.selectRow(session, index);
        this.admitConfirmation(session, (event as MouseEvent).shiftKey ?? false);
      };
      results.addEventListener('click', pointerRowHandler);
      results.addEventListener('dblclick', doubleClickRowHandler);
      const sourceHandler = (event: Event): void => {
        if (!this.isCurrent(session, generation)) return;
        // Native button keyboard activation has detail=0; pointer activation obeys mouse policy.
        if ((event as MouseEvent).detail !== 0 && !this.#mouseEnabled()) return;
        if (!isPrimaryMouseEvent(event)) return;
        event.stopPropagation();
        this.switchSource(session);
      };
      sourceButton?.addEventListener('click', sourceHandler);
      const backdropHandler = (event: Event): void => {
        if (this.isCurrent(session, generation) && event.target === overlay) this.cancel(session);
      };
      overlay.addEventListener('mousedown', backdropHandler);
      session.picker.inputCleanup = () => {
        compositionCleanup();
        input.removeEventListener('compositionstart', compositionStart);
        input.removeEventListener('compositionend', compositionEnd);
        overlay.removeEventListener('focusout', deactivate);
        input.removeEventListener('input', inputHandler);
        input.removeEventListener('focus', focusSearch);
        input.removeEventListener('click', focusSearch);
        results.removeEventListener('focus', focusList);
        preview?.removeEventListener('focus', focusPreview);
        results.removeEventListener('click', pointerRowHandler);
        results.removeEventListener('dblclick', doubleClickRowHandler);
        sourceButton?.removeEventListener('click', sourceHandler);
        overlay.removeEventListener('mousedown', backdropHandler);
      };
      const sourceRevision = ++session.picker.sourceRevision;
      window.setTimeout(() => {
        if (
          !this.isCurrent(session, generation) ||
          !samePickerFocus(initialFocus, capturePickerFocus(doc))
        )
          return;
        this.focusPane(session, openPane);
      }, 30);
      await this.loadSource(session, provider, generation, sourceRevision);
    } catch (error) {
      this.failure(`picker open scope=${scope}`, error);
      const ownsOpening = session.picker.generation === generation;
      if (!ownsOpening) {
        const cleanup = new CleanupFailure();
        cleanup.run(() => orphanOverlay?.remove());
        cleanup.run(() => orphanThemeCleanup?.());
        this.reportCleanupFailure('picker stale opening cleanup', cleanup);
        return;
      }
      if (session.picker.open) {
        this.close(session);
      } else {
        const { localBindings, inputCleanup, themeCleanup, overlay, onClose } = session.picker;
        this.retire(session, generation + 1);
        const cleanup = new CleanupFailure();
        cleanup.run(() => localBindings?.deactivate());
        cleanup.run(() => inputCleanup?.());
        cleanup.run(() => themeCleanup?.());
        cleanup.run(() => orphanOverlay?.remove());
        cleanup.run(() => orphanThemeCleanup?.());
        cleanup.run(() => overlay?.remove());
        cleanup.run(() => onClose?.('retire'));
        this.reportCleanupFailure('picker opening cleanup', cleanup);
      }
      if (
        this.#isSessionCurrent(session) &&
        session.picker.generation === generation + 1 &&
        !session.picker.open
      ) {
        this.#navigation.status(session, `✗ ${this.text('openFailed')}`);
      }
    }
  }
  close(session: MainWindowSession, reason: PickerCloseReason = 'retire'): void {
    const picker = session.picker;
    if (!picker.open) return;
    const {
      scope,
      generation,
      overlay,
      previousElement,
      previousWindow,
      localBindings,
      inputCleanup,
      view,
      themeCleanup,
      onClose,
    } = picker;
    const activeElement = overlay?.ownerDocument.activeElement;
    let focusOwner = activeElement;
    while (focusOwner && focusOwner !== overlay) focusOwner = focusOwner.parentElement;
    const restoreFocus =
      reason !== 'confirm' ||
      !activeElement ||
      activeElement === overlay?.ownerDocument.body ||
      activeElement === overlay?.ownerDocument.documentElement ||
      focusOwner === overlay;
    const retiredGeneration = generation + 1;
    this.retire(session, retiredGeneration);

    const cleanup = new CleanupFailure();
    cleanup.run(() => localBindings?.deactivate());
    cleanup.run(() => inputCleanup?.());
    cleanup.run(() => view?.dispose());
    cleanup.run(() => themeCleanup?.());
    cleanup.run(() => overlay?.remove());
    let focusBeforeClose: PickerFocusSnapshot | null = null;
    cleanup.run(() => {
      if (overlay) focusBeforeClose = capturePickerFocus(overlay.ownerDocument);
    });
    cleanup.run(() => onClose?.(reason));
    cleanup.run(() => {
      const currentElement = overlay?.ownerDocument.activeElement;
      const currentFocus = overlay ? capturePickerFocus(overlay.ownerDocument) : null;
      const closeHandedOffFocus =
        onClose &&
        focusBeforeClose &&
        currentFocus &&
        !samePickerFocus(focusBeforeClose, currentFocus) &&
        (currentFocus.window !== focusBeforeClose.window ||
          currentFocus.document !== focusBeforeClose.document ||
          (currentFocus.element &&
            currentFocus.element !== currentFocus.document.body &&
            currentFocus.element !== currentFocus.document.documentElement));
      const focusedWindow = nativeFocusedWindow();
      const destinationWindowFocused =
        reason === 'confirm' &&
        focusedWindow &&
        !focusedWindow.closed &&
        focusedWindow.document &&
        focusedWindow.document !== overlay?.ownerDocument;
      const destinationFocused =
        reason === 'confirm' &&
        currentElement !== activeElement &&
        currentElement &&
        currentElement !== overlay?.ownerDocument.body &&
        currentElement !== overlay?.ownerDocument.documentElement;
      if (
        !restoreFocus ||
        closeHandedOffFocus ||
        destinationFocused ||
        destinationWindowFocused ||
        picker.generation !== retiredGeneration ||
        picker.open ||
        !this.#isSessionCurrent(session)
      )
        return;
      const previousDocument = previousElement?.ownerDocument ?? previousWindow?.document;
      if (
        previousWindow?.closed ||
        previousDocument?.defaultView === null ||
        previousDocument?.defaultView?.closed ||
        (previousWindow?.document &&
          previousDocument &&
          previousWindow.document !== previousDocument) ||
        (previousElement && !previousElement.isConnected)
      )
        return;
      if (previousElement?.isConnected) {
        previousWindow?.focus();
        (previousElement as HTMLElement).focus();
      } else previousWindow?.focus();
    });
    cleanup.run(() => this.trace(`picker close scope=${scope}`));
    this.reportCleanupFailure('picker close cleanup', cleanup);
  }

  onKeyDown(event: HandledKey, window: MainWindow, session: MainWindowSession): void {
    if (event._zvPickerHandled || !this.#isSessionCurrent(session) || !session.picker.open) return;
    const picker = session.picker;
    let target = asElement(event.target);
    while (
      target &&
      target !== picker.input &&
      target !== picker.results &&
      target !== picker.preview &&
      target !== picker.sourceButton
    )
      target = target.parentElement;
    if (!target) {
      picker.localBindings?.deactivate();
      return;
    }
    event._zvPickerHandled = true;
    if (
      compositionOwnsKey(event, picker.composition.active) ||
      event.getModifierState?.('AltGraph')
    ) {
      picker.localBindings?.deactivate();
      event.stopPropagation();
      return;
    }
    const sourceButtonFocused = target === picker.sourceButton;
    if (
      sourceButtonFocused &&
      (event.key === 'Enter' || event.key === 'Return' || event.key === ' ' || event.key === 'Tab')
    ) {
      picker.localBindings?.deactivate();
      return;
    }
    if (picker.marked && event.key === 'Tab' && !event.ctrlKey && !event.altKey && !event.metaKey) {
      picker.localBindings?.deactivate();
      event.preventDefault();
      event.stopImmediatePropagation?.();
      event.stopPropagation();
      if (!event.repeat) this.toggleMark(session, picker.selected, event.shiftKey ? -1 : 1);
      return;
    }
    const context = target === picker.input || sourceButtonFocused ? 'picker-input' : 'picker-list';
    const key = keyString(event);
    if (key && nativeTokenReservation(context, key)) {
      picker.localBindings?.deactivate();
      event.stopPropagation();
      return;
    }
    if (!sourceButtonFocused)
      this.markFocus(
        session,
        target === picker.input ? 'search' : target === picker.results ? 'list' : 'preview',
      );
    if (picker.localBindings?.handle(event, context, key)) {
      event.preventDefault();
      event.stopImmediatePropagation?.();
    }
    event.stopPropagation();
    void window;
  }

  private execute(action: ActionId, event: KeyboardEvent, session: MainWindowSession): boolean {
    const picker = session.picker;
    const actions: readonly ActionId[] =
      picker.focusPane === 'search' ? PICKER_INPUT_ACTIONS : PICKER_LIST_ACTIONS;
    if (!actions.includes(action)) return false;
    switch (action) {
      case 'uiNext':
        this.moveSelection(session, 1);
        break;
      case 'uiPrevious':
        this.moveSelection(session, -1);
        break;
      case 'uiFirst':
        this.selectRow(session, 0);
        break;
      case 'uiLast':
        this.selectRow(session, picker.filtered.length - 1);
        break;
      case 'uiConfirm':
        if (event.repeat) break;
        this.admitConfirmation(session, event.shiftKey);
        break;
      case 'uiCancel':
        this.cancel(session);
        break;
      case 'uiSearch':
        this.focusPane(session, 'search');
        picker.input?.select();
        break;
      case 'uiFocusList':
        this.focusPane(session, 'list');
        break;
      case 'uiPreviewDown':
      case 'uiPreviewUp': {
        const amount = Math.max(120, Math.floor((picker.preview?.clientHeight || 480) / 2));
        picker.preview?.scrollBy({ top: action === 'uiPreviewDown' ? amount : -amount });
        break;
      }
      case 'uiNextPane':
      case 'uiPreviousPane': {
        const panes: readonly PickerPane[] =
          picker.panes === 1 ? ['search', 'list'] : ['search', 'list', 'preview'];
        const offset = action === 'uiNextPane' ? 1 : panes.length - 1;
        this.focusPane(session, panes[(panes.indexOf(picker.focusPane) + offset) % panes.length]!);
        break;
      }
      default:
        return false;
    }
    return true;
  }

  private filter(
    session: MainWindowSession,
    query: string,
    selectedID = session.picker.pendingSelectionID ??
      session.picker.filtered[session.picker.selected]?.id,
  ): void {
    const startedAt = Date.now();
    const provider = session.picker.provider;
    if (provider?.query) {
      void this.loadSource(
        session,
        provider,
        session.picker.generation,
        session.picker.sourceRevision,
        selectedID,
      );
      return;
    }
    if (provider?.filterItems) {
      const filtered = provider.filterItems(session.picker.items, query).slice(0, 100);
      this.replaceResults(session, filtered, selectedID);
      this.traceSlowFilter(session, query, filtered.length, startedAt);
      return;
    }
    const needle = query.trim();
    let matches = session.picker.items.length;
    let filtered: PickerItem[];
    if (!needle) {
      filtered = session.picker.items.slice(0, 100);
    } else {
      const ranked: Array<{ item: PickerItem; score: number }> = [];
      const lowerNeedle = needle.toLowerCase();
      matches = 0;
      for (const item of session.picker.items) {
        let score = fuzzyMatchScore(item.search, needle);
        if (item.searchAliases) {
          for (const alias of item.searchAliases) {
            // Intent terms are literal matches; don't create new fuzzy subsequences.
            if (!alias.includes(lowerNeedle)) continue;
            const aliasScore = fuzzyMatchScore(alias, needle);
            if (aliasScore !== null && (score === null || aliasScore > score)) score = aliasScore;
          }
        }
        if (score === null) continue;
        matches += 1;
        if (ranked.length === 100 && score <= ranked[99]!.score) continue;
        let start = 0;
        let end = ranked.length;
        while (start < end) {
          const middle = (start + end) >>> 1;
          if (score > ranked[middle]!.score) end = middle;
          else start = middle + 1;
        }
        // Insert after equal scores to preserve source order, including at the result cap.
        ranked.splice(start, 0, { item, score });
        if (ranked.length > 100) ranked.pop();
      }
      filtered = ranked.map(({ item }) => item);
    }
    this.replaceResults(session, filtered, selectedID);
    this.traceSlowFilter(session, query, matches, startedAt);
  }

  private replaceResults(
    session: MainWindowSession,
    filtered: PickerItem[],
    selectedID = session.picker.filtered[session.picker.selected]?.id,
  ): void {
    session.picker.filtered = filtered;
    session.picker.selected = Math.max(
      0,
      filtered.findIndex((item) => item.id === selectedID),
    );
    this.render(session);
  }

  private moveSelection(session: MainWindowSession, direction: -1 | 1): void {
    const selected = session.picker.selected;
    const max = Math.max(0, session.picker.filtered.length - 1);
    this.selectRow(session, Math.max(0, Math.min(max, selected + direction)));
    if (session.picker.selected === selected)
      session.picker.results?.children[selected]?.scrollIntoView({ block: 'nearest' });
  }

  private selectRow(session: MainWindowSession, index: number): void {
    if (session.picker.loadingText || session.picker.loadError) return;
    if (index < 0 || index >= session.picker.filtered.length) return;
    if (index === session.picker.selected) return;
    session.picker.selected = index;
    this.render(session);
  }

  /** Mark candidates by source identity without coupling them to the current filter or cursor. */
  private toggleMark(session: MainWindowSession, index: number, direction?: -1 | 1): void {
    const picker = session.picker;
    if (!picker.marked || picker.confirming || picker.loadingText || picker.loadError) return;
    const item = picker.filtered[index];
    if (!item) return;
    if (item.selectable !== false && !picker.marked.delete(item.id)) {
      picker.marked.set(item.id, item);
    }
    if (direction) {
      const selected = picker.selected;
      this.moveSelection(session, direction);
      if (picker.selected === selected) this.render(session);
    } else this.render(session);
  }

  /** Format and highlight once per result set, not once per cursor movement. */
  private projectRows(session: MainWindowSession): readonly PickerReactRow[] {
    const { filtered, committedQuery, provider } = session.picker;
    const cached = this.#projectedRows.get(filtered);
    if (cached) return cached;
    const query = committedQuery.trim();
    const untitled = this.text('untitled');
    const rows = filtered.map((row, index): PickerReactRow => {
      const columns = row.columns?.map((column) => {
        if (column.role !== 'primary' || column.matches) return column;
        const matches = pickerTitleMatches(column.text, query);
        return matches ? { ...column, matches } : column;
      });
      const cells = !columns && row.bibliography ? itemRowCells(row, query, untitled) : undefined;
      const previous = filtered[index - 1];
      return {
        text: columns
          ? row.title
          : (cells?.title ?? (provider?.rowText(row, index) || row.title || untitled)),
        cells,
        columns,
        icon: row.icon,
        kind: row.kind === 'action' ? 'action' : 'item',
        selectable: row.selectable,
        boundary: Boolean(row.group && previous?.group && row.group !== previous.group),
      };
    });
    this.#projectedRows.set(filtered, rows);
    return rows;
  }

  private viewModel(session: MainWindowSession): PickerReactModel {
    const picker = session.picker;
    const provider = picker.provider;
    const item = picker.filtered[picker.selected];
    const preview = picker.panes === 2 && item ? provider?.preview(item) : undefined;
    const searching = picker.focusPane === 'search';
    const sourceHelp = searching ? provider?.help?.query : provider?.help?.list;
    const shortcuts = this.shortcutReference(
      searching ? 'picker-input' : 'picker-list',
      picker.panes,
      picker.marked !== null,
      provider?.confirmLabel,
    );
    const marked: number[] = [];
    if (picker.marked?.size) {
      const marks = picker.marked;
      picker.filtered.forEach((row, index) => {
        if (marks.has(row.id)) marked.push(index);
      });
    }
    const count = picker.loadingText
      ? picker.loadingText
      : picker.loadError
        ? '—'
        : (provider?.countText?.(picker.filtered.length, picker.items.length) ??
          `${picker.filtered.length}/${picker.items.length}`);
    const workset = provider?.target?.workset;
    const mouseEnabled = this.#mouseEnabled();
    return {
      panes: picker.panes,
      multiSelect: picker.marked !== null,
      marked,
      title: provider?.title ?? '',
      target: provider?.target,
      inspectLabel:
        workset && mouseEnabled && this.#inspectWorkset ? this.text('inspectWorkset') : undefined,
      worksetHint: workset ? this.worksetHint() : undefined,
      placeholder: provider?.placeholder ?? '',
      sourceLabel: provider?.alternateSource?.label ?? null,
      sourceDisabled: picker.confirming || picker.composition.active,
      count: picker.marked?.size ? `${this.markedCount(picker.marked.size)} · ${count}` : count,
      rows: picker.loadError ? [] : this.projectRows(session),
      selected: picker.selected,
      empty:
        picker.loadingText ||
        picker.loadError ||
        provider?.emptyText?.(picker.committedQuery.trim()) ||
        this.text('empty'),
      loading: Boolean(picker.loadingText),
      previewTitle: item
        ? (preview?.title ?? item.title) || this.text('untitled')
        : this.text('preview'),
      previewBody: item ? (preview?.body ?? item.title) : this.text('noSelection'),
      previewMeta: preview?.meta,
      previewCitekey: item?.bibliography ? item.citekey : undefined,
      previewSections: preview?.sections,
      shortcutHelp: sourceHelp ? `${shortcuts} · ${sourceHelp}` : shortcuts,
      status: picker.status,
      focusPane: picker.focusPane,
      mouseEnabled,
    };
  }

  private render(session: MainWindowSession): void {
    session.picker.view?.update(this.viewModel(session));
    session.picker.results?.children[session.picker.selected]?.scrollIntoView({ block: 'nearest' });
  }

  private admitConfirmation(session: MainWindowSession, openInWindow: boolean): void {
    const picker = session.picker;
    if (picker.confirming || picker.composition.active || picker.loadingText || picker.loadError)
      return;
    const many = picker.marked?.size ? Array.from(picker.marked.values()) : undefined;
    const candidate = picker.filtered[picker.selected];
    const provider = picker.provider;
    if ((!candidate && !many) || !provider) return;
    // Admission is synchronous: later previews and repeated activation cannot change the targets.
    const itemID = candidate?.id;
    const itemTitle = many
      ? this.markedCount(many.length)
      : candidate?.title || this.text('untitled');
    const generation = picker.generation;
    const sourceRevision = picker.sourceRevision;
    const queryRevision = picker.queryRevision;
    const confirm = picker.confirm;
    const confirmMany = picker.confirmMany;
    const closeBeforeConfirm = picker.closeBeforeConfirm;
    const scope = picker.scope;
    picker.confirming = true;
    this.refreshSource(session);
    this.setOperationStatus(session, this.text('confirming').replace('{title}', itemTitle));
    picker.queue = picker.queue
      .catch(() => undefined)
      .then(async () => {
        if (!this.isCurrentSource(session, generation, sourceRevision, provider)) {
          this.trace(`picker action discarded action=select result generation=${generation}`);
          return;
        }
        if (picker.queryRevision !== queryRevision || picker.loadingText || picker.loadError) {
          this.setOperationStatus(session, this.text('resultUnavailable'));
          return;
        }
        const item = many
          ? undefined
          : picker.filtered.find((candidate) => candidate.id === itemID);
        if (!many && !item) {
          this.setOperationStatus(session, this.text('resultUnavailable'));
          return;
        }
        this.trace('picker action start action=select result');
        if (item) {
          const refinement = provider.refineQuery?.(item);
          if (refinement !== undefined && refinement !== null) {
            const input = picker.input;
            if (!input) return;
            input.value = refinement;
            picker.committedQuery = refinement;
            picker.selected = 0;
            this.filter(session, refinement);
            this.focusPane(session, 'search');
            input.select();
            this.setOperationStatus(session, '');
            return;
          }
        }
        const run = many
          ? confirmMany && (() => confirmMany(many, openInWindow))
          : item && confirm && (() => confirm(item, openInWindow));
        if (!run) {
          this.setOperationStatus(session, '');
          return;
        }
        if (closeBeforeConfirm) this.close(session, 'confirm');
        const continuation = await run();
        if (closeBeforeConfirm || !this.isCurrent(session, generation)) return;
        if (continuation?.keepOpen) {
          if (continuation.source) {
            picker.provider = continuation.source;
            picker.marked?.clear();
            picker.sourceRevision += 1;
          }
          if (continuation.multiSelect !== undefined) {
            picker.marked = continuation.multiSelect ? (picker.marked ?? new Map()) : null;
          }
          if (continuation.query !== undefined && picker.input) {
            picker.input.value = continuation.query;
            picker.committedQuery = continuation.query;
            picker.selected = 0;
          }
          if (continuation.source || continuation.query !== undefined) {
            picker.items = [];
            picker.filtered = [];
            picker.selected = 0;
            picker.pendingSelectionID = undefined;
            picker.loadingText = picker.provider?.loadingText || this.text('loading');
          }
          this.refreshSource(session);
          this.setOperationStatus(session, continuation.message ?? '');
          let focusOwner = picker.overlay?.ownerDocument.activeElement;
          while (focusOwner && focusOwner !== picker.overlay) focusOwner = focusOwner.parentElement;
          if (
            (continuation.source || continuation.query !== undefined) &&
            focusOwner === picker.overlay
          )
            this.focusPane(session, 'search');
          // The mutation is complete. A supersedable display refresh must not own admission.
          void this.loadSource(session, picker.provider!, generation, picker.sourceRevision);
        } else {
          this.close(session, 'confirm');
        }
      })
      .catch((error) => {
        this.failure(`picker confirm scope=${scope}`, error);
        const message = this.text('confirmFailed').replace('{title}', itemTitle);
        if (this.isCurrentSource(session, generation, sourceRevision, provider))
          this.setOperationStatus(session, message);
        else if (closeBeforeConfirm && !picker.open && picker.generation === generation + 1)
          this.#navigation.status(session, `✗ ${message}`);
      })
      .finally(() => {
        if (!this.isCurrent(session, generation)) return;
        picker.confirming = false;
        this.refreshSource(session);
      });
  }

  private cancel(session: MainWindowSession): void {
    if (session.picker.confirming) return;
    this.close(session, 'cancel');
  }

  private setOperationStatus(session: MainWindowSession, message: string): void {
    session.picker.status = message;
    this.render(session);
  }

  private refreshSource(session: MainWindowSession): void {
    this.render(session);
  }

  private switchSource(session: MainWindowSession): void {
    const picker = session.picker;
    if (picker.confirming || picker.composition.active) return;
    const alternate = picker.provider?.alternateSource;
    if (!alternate) return;
    try {
      const selectedID = picker.pendingSelectionID ?? picker.filtered[picker.selected]?.id;
      const provider = alternate.provider();
      picker.localBindings?.deactivate();
      picker.provider = provider;
      picker.marked?.clear();
      const sourceRevision = ++picker.sourceRevision;
      picker.items = [];
      picker.filtered = [];
      picker.selected = 0;
      picker.status = '';
      void this.loadSource(session, provider, picker.generation, sourceRevision, selectedID);
    } catch (error) {
      this.failure(`picker switch source scope=${picker.scope}`, error);
      this.setOperationStatus(session, this.text('switchFailed'));
    }
  }

  private async loadSource(
    session: MainWindowSession,
    provider: PickerProvider,
    generation: number,
    sourceRevision: number,
    selectedID = session.picker.pendingSelectionID ??
      session.picker.filtered[session.picker.selected]?.id,
  ): Promise<void> {
    const scope = session.picker.scope;
    const loadStartedAt = Date.now();
    const queryRevision = ++session.picker.queryRevision;
    const query = session.picker.committedQuery;
    session.picker.pendingSelectionID = selectedID;
    if (session.picker.loadError) session.picker.status = '';
    session.picker.loadError = '';
    // Keep the previous identity/preview while loading, but never admit an outdated result.
    session.picker.loadingText = provider.loadingText || this.text('loading');
    this.render(session);
    try {
      const items = await (provider.query ? provider.query(query) : provider.load());
      if (
        queryRevision !== session.picker.queryRevision ||
        !this.isCurrentSource(session, generation, sourceRevision, provider)
      ) {
        this.trace(`picker load discarded scope=${scope} generation=${generation}`);
        return;
      }
      session.picker.loadingText = '';
      session.picker.items = items;
      if (session.picker.marked?.size) {
        const marked = session.picker.marked;
        const loaded = provider.query ? undefined : new Set<PickerItem['id']>();
        for (const item of items) {
          if (!marked.has(item.id)) continue;
          if (item.selectable === false) marked.delete(item.id);
          else {
            marked.set(item.id, item);
            loaded?.add(item.id);
          }
        }
        // Only a complete provider load can tell that a marked candidate no longer exists.
        if (loaded && loaded.size !== marked.size) {
          for (const id of marked.keys()) {
            if (!loaded.has(id)) marked.delete(id);
          }
        }
      }
      if (provider.query) {
        this.replaceResults(session, items.slice(0, 100), selectedID);
      } else {
        this.filter(session, session.picker.committedQuery, selectedID);
      }
      session.picker.pendingSelectionID = undefined;
      this.trace(
        `picker loaded scope=${scope} items=${items.length} duration=${Date.now() - loadStartedAt}ms`,
      );
    } catch (error) {
      if (
        queryRevision !== session.picker.queryRevision ||
        !this.isCurrentSource(session, generation, sourceRevision, provider)
      ) {
        this.trace(`picker load failure discarded scope=${scope} generation=${generation}`);
        return;
      }
      this.failure(`picker load scope=${scope}`, error);
      session.picker.loadingText = '';
      session.picker.loadError = this.text('unavailable');
      this.setOperationStatus(session, this.text('loadFailed'));
    }
  }

  private isCurrentSource(
    session: MainWindowSession,
    generation: number,
    sourceRevision: number,
    provider: PickerProvider,
  ): boolean {
    return (
      this.isCurrent(session, generation) &&
      session.picker.sourceRevision === sourceRevision &&
      session.picker.provider === provider
    );
  }

  private traceSlowFilter(
    session: MainWindowSession,
    query: string,
    matches: number,
    startedAt: number,
  ): void {
    const duration = Date.now() - startedAt;
    if (duration >= 50)
      this.trace(
        `picker filter scope=${session.picker.scope} queryLength=${query.trim().length} matches=${matches} duration=${duration}ms`,
      );
  }

  private focusPane(session: MainWindowSession, pane: PickerPane): boolean {
    const target =
      pane === 'search'
        ? session.picker.input
        : pane === 'list'
          ? session.picker.results
          : session.picker.preview;
    if (!target) return false;
    target.focus();
    this.markFocus(session, pane);
    return true;
  }

  private markFocus(session: MainWindowSession, pane: PickerPane): void {
    if (session.picker.focusPane === pane) return;
    session.picker.localBindings?.deactivate();
    session.picker.focusPane = pane;
    this.render(session);
  }

  private trace(message: string): void {
    this.#logger.debug(message);
    this.#logger.diagnostic(message);
  }

  private failure(context: string, error: unknown): void {
    const record =
      error && typeof error === 'object'
        ? (error as {
            readonly name?: unknown;
            readonly message?: unknown;
            readonly stack?: unknown;
          })
        : null;
    const summary = record?.message
      ? `${typeof record.name === 'string' ? `${record.name}: ` : ''}${String(record.message)}`
      : String(error);
    const stack =
      typeof record?.stack === 'string'
        ? record.stack
            .split(/\s*\n\s*/)
            .slice(1, 7)
            .join(' <- ')
        : '';
    this.trace(`${context} FAILED: ${summary}${stack ? ` | ${stack}` : ''}`);
  }

  private isCurrent(session: MainWindowSession, generation: number): boolean {
    return (
      this.#isSessionCurrent(session) &&
      session.picker.open &&
      session.picker.generation === generation
    );
  }

  private retire(session: MainWindowSession, generation: number): void {
    const picker = session.picker;
    picker.generation = generation;
    picker.open = false;
    picker.view = null;
    picker.status = '';
    picker.loadingText = '';
    picker.loadError = '';
    picker.overlay = null;
    picker.input = null;
    picker.composition.active = false;
    picker.committedQuery = '';
    picker.confirming = false;
    picker.sourceButton = null;
    picker.results = null;
    picker.preview = null;
    picker.items = [];
    picker.filtered = [];
    picker.selected = 0;
    picker.panes = 2;
    picker.marked = null;
    picker.pendingSelectionID = undefined;
    picker.provider = null;
    picker.confirm = null;
    picker.confirmMany = null;
    picker.closeBeforeConfirm = false;
    picker.onClose = null;
    picker.queue = Promise.resolve();
    picker.inputCleanup = null;
    picker.localBindings = null;
    picker.previousElement = null;
    picker.previousWindow = null;
    picker.themeCleanup = null;
  }

  private reportCleanupFailure(context: string, cleanup: CleanupFailure): void {
    try {
      cleanup.rethrow();
    } catch (error) {
      this.failure(context, error);
    }
  }

  private text(key: string): string {
    return t(`picker.${key}`, this.#language());
  }

  private markedCount(count: number): string {
    return this.text('markedCount').replace('{count}', String(count));
  }

  private worksetHint(): string {
    const bindings = this.#bindings();
    const inspect = shortcutsForAction(bindings, 'main-normal', 'manageSelection')[0];
    const clear = shortcutsForAction(bindings, 'main-normal', 'mainClearSelection')[0];
    const keys = [
      inspect && `${inspect} ${this.text('inspect')}`,
      clear && `${clear} ${this.text('clearWorkset')}`,
    ].filter(Boolean);
    return keys.length
      ? `${this.text('afterCancel')} ${keys.join(' · ')}`
      : this.text('findWorkset');
  }

  private shortcutReference(
    context: BindingContext,
    panes: 1 | 2,
    multiSelect: boolean,
    confirmLabel?: string,
  ): string {
    const bindings = this.#bindings();
    const key = (action: ActionId, preferred: string): string => {
      const sequence =
        bindings.bindings[`${context}:${preferred}`] === action
          ? preferred
          : shortcutsForAction(bindings, context, action)[0];
      if (sequence === '<Down>') return '↓';
      if (sequence === '<Up>') return '↑';
      if (sequence === '<Enter>') return 'Enter';
      if (sequence === '<Esc>') return 'Esc';
      return sequence ?? '';
    };
    const previous = key('uiPrevious', '<Up>');
    const next = key('uiNext', '<Down>');
    const move =
      previous === '↑' && next === '↓' ? '↑↓' : [previous, next].filter(Boolean).join('/');
    const confirm = key('uiConfirm', '<Enter>');
    const close = key('uiCancel', '<Esc>');
    return [
      move && `${move} ${this.text('shortcutMove')}`,
      multiSelect && `Tab ${this.text('shortcutMultiSelect')}`,
      confirm && `${confirm} ${confirmLabel ?? this.text('shortcutConfirm')}`,
      !multiSelect && panes === 2 && `Tab ${this.text('shortcutFocus')}`,
      close && `${close} ${this.text('shortcutClose')}`,
    ]
      .filter(Boolean)
      .join(' · ');
  }
}
