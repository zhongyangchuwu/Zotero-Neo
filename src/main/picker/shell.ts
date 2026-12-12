import { CleanupFailure } from '../../core/cleanup';
import { reportDiagnosticError, type Logger } from '../../core/logging';
import type { MainWindow } from '../../core/contracts';
import { captureMainLibrary, mainTreeFocused } from '../../toolkit/main';
import { PickerRuntime, type PickerFocus } from './runtime';
import { PICKER_OVERLAY_STYLE } from '../../ui/react/shells/main';
import { asElement } from '../../platform/dom';
import { nativeFocusedWindow } from '../../platform/window-focus';
import { compositionOwnsKey, isCommittedInput } from '../../input/composition';
import type { MainWindowSession } from '../session';
import { MainNavigation } from '../navigation';
import type { PickerItem, PickerScope } from './model';
import type { PickerCloseReason, PickerContinuation, PickerOpenOptions, PickerPane } from './types';
import { fuzzyMatchScore } from '../../ui/fuzzy';
import { itemRowCells, pickerTitleMatches } from './item-row';
import { mountNativeReactView } from '../../platform/native-ui';
import type { PickerReactCommand, PickerReactModel, PickerReactRow } from './react-model';
import { t, type AppLanguage } from '../../i18n';
import { isContextAction, unhandledAction, type ActionId } from '../../core/actions';

import { DEFAULT_BINDING_SNAPSHOT } from '../../input/bindings';
import type { BindingContext, BindingSnapshot } from '../../core/binding-types';
import { LocalBindingRuntime } from '../../input/local-binding-runtime';
import { nativeTokenReservation, shortcutsForAction } from '../../input/shortcut-catalog';
import { keyString } from '../../input/keys';
type HandledKey = KeyboardEvent & { _zvPickerHandled?: boolean };
const H = 'http://www.w3.org/1999/xhtml';
const PANE_PARTS = { search: 'input', list: 'results', preview: 'preview' } as const;
const PANES: readonly PickerPane[] = ['search', 'list', 'preview'];

/** Read native focus without retaining a dead content-window wrapper. */
function capturePickerFocus(document: Document): PickerFocus | null {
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

function samePickerFocus(before: PickerFocus, after: PickerFocus): boolean {
  return (
    before.window === after.window &&
    before.document === after.document &&
    before.element === after.element &&
    before.outerElement === after.outerElement
  );
}

function hasFocusTarget({ element, document }: PickerFocus): boolean {
  return !!element && element !== document.body && element !== document.documentElement;
}

function pickerRowIndex(target: Element | null, results: HTMLElement): number {
  const row = target?.closest?.<HTMLElement>('[data-zv-picker-row="1"]');
  return row?.parentElement === results ? Number(row.dataset.zvPickerIndex ?? NaN) : NaN;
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
    const { picker } = session;
    if (picker.open || !this.#isSessionCurrent(session)) return;
    // Reserve ownership before entering host code, including focus, theme and mount callbacks.
    picker.options = options;
    picker.scope = scope;
    const current = (picker.isCurrent = () =>
      picker.open &&
      this.#isSessionCurrent(session) &&
      picker.ownsView?.() === true &&
      session.picker === picker);
    const { cleanup } = picker;
    try {
      if (!this.#sessions.has(session)) {
        this.#sessions.add(session);
        session.cleanup.add(() => this.close(session));
      }
      if (!picker.open) return;
      const ownsView = captureMainLibrary(window);
      if (!picker.open) return;
      picker.ownsView = ownsView;
      const panel = this.#navigation.panel(window, session);
      this.trace(`picker open scope=${scope}`);
      if (!current()) return;
      const provider = options.source;
      const panes = picker.panes;
      const initialPane = provider.initialFocusPane ?? 'search';
      const openPane = panes === 1 && initialPane === 'preview' ? 'search' : initialPane;
      picker.marked = options.multiSelect ? new Map() : null;
      picker.provider = provider;
      picker.focusPane = openPane;
      const doc = window.document;
      const origin = capturePickerFocus(doc);
      if (!current()) return;
      picker.origin = origin;
      const create = (tag: string): HTMLElement => doc.createElementNS(H, tag);
      const overlay = create('div');
      overlay.id = 'zv-picker-overlay';
      overlay.className = 'picker-backdrop';
      picker.overlay = overlay;
      overlay.style.cssText = PICKER_OVERLAY_STYLE;
      const modal = create('div');
      modal.className = 'picker-root neo-appearance';
      modal.dataset.pickerPanes = String(panes);
      if (options.layout?.compact ?? panes === 1) modal.dataset.pickerCompact = 'true';
      overlay.append(modal);
      try {
        (doc.body ?? doc.documentElement).append(overlay);
      } finally {
        cleanup.add(() => overlay.remove());
      }
      if (!current()) return;
      cleanup.add(session.theme.add(overlay));
      if (!current()) return;
      cleanup.add(
        session.theme.add(modal, () => {
          // The new geometry can move the same selected row out of the viewport.
          modal.querySelector('.picker-row[selected]')?.scrollIntoView({ block: 'nearest' });
        }),
      );
      if (!current()) return;
      const view = mountNativeReactView<PickerReactModel, PickerReactCommand>({
        surface: 'picker',
        root: modal,
        model: this.#viewModel(picker),
        dispatch: () => {
          if (
            !current() ||
            !this.#mouseEnabled() ||
            !picker.provider?.target?.workset ||
            picker.confirming ||
            picker.composing
          )
            return;
          if (this.close(session, 'cancel')) this.#inspectWorkset?.(session);
        },
        isCurrent: current,
        loadingText: provider.loadingText || this.text('loading'),
        errorText: this.text('openFailed'),
        onError: (error) => this.failure('picker React view', error),
      });
      cleanup.add(() => view.dispose());
      if (current()) picker.view = view;
      await view.ready;
      if (!current()) return;
      const input = view.getElement('query') as HTMLInputElement | null;
      const results = view.getElement('results');
      const preview = panes === 2 ? view.getElement('preview') : null;
      const sourceButton = view.getElement('source') as HTMLButtonElement | null;
      if (!input || !results || (panes === 2 && !preview) || !sourceButton)
        throw new Error('Picker view is missing required parts');
      if (!current()) return;
      Object.assign(picker, { input, results, preview, sourceButton });
      const bindings = new LocalBindingRuntime({
        bindings: this.#bindings,
        execute: (action, event) => current() && this.execute(action, event, session, picker),
        schedule: (callback, delay) => window.setTimeout(callback, delay),
        clearTimer: (timer) => window.clearTimeout(timer),
      });
      picker.localBindings = bindings;
      cleanup.add(() => bindings.deactivate());
      const listen = (target: EventTarget, type: string, handle: (event: Event) => void) => {
        cleanup.addEventListener(target, type, (event) => {
          if (current()) handle(event);
        });
      };
      const compose = (active: boolean) => {
        picker.composing = active;
        if (active) bindings.deactivate();
        picker.render(this.#viewModel);
      };
      listen(input, 'compositionstart', () => compose(true));
      listen(input, 'compositionend', () => compose(false));
      listen(overlay, 'focusout', () => bindings.deactivate());
      listen(input, 'input', (event) => {
        if (!isCommittedInput(event, picker.composing) || input.value === picker.committedQuery)
          return;
        this.applyQuery(picker, input.value);
      });
      const search = () => this.markFocus(picker, 'search');
      listen(input, 'focus', search);
      listen(input, 'click', search);
      listen(results, 'focus', () => this.markFocus(picker, 'list'));
      if (preview) listen(preview, 'focus', () => this.markFocus(picker, 'preview'));
      const pointer = (event: Event, confirm: boolean) => {
        if (!this.#mouseEnabled() || !isPrimaryMouseEvent(event)) return;
        const target = asElement(event.target);
        const index = pickerRowIndex(target, results);
        const item = picker.filtered[index];
        if (!item) return;
        const mark = target?.closest?.('.picker-check');
        if (mark && confirm) return;
        bindings.deactivate();
        event.preventDefault();
        event.stopPropagation();
        if (mark) return this.toggleMark(picker, index);
        this.focusPane(picker, 'list');
        if (!current() || picker.filtered[index] !== item) return;
        this.selectRow(picker, index);
        if (confirm && current() && picker.filtered[picker.selected] === item)
          this.admitConfirmation(session, picker, (event as MouseEvent).shiftKey ?? false);
      };
      listen(results, 'click', (event) => pointer(event, false));
      listen(results, 'dblclick', (event) => pointer(event, true));
      listen(sourceButton, 'click', (event) => {
        // Native keyboard activation has detail=0 and does not need the mouse preference.
        if ((event as MouseEvent).detail !== 0 && !this.#mouseEnabled()) return;
        if (!isPrimaryMouseEvent(event)) return;
        event.stopPropagation();
        this.switchSource(picker);
      });
      listen(overlay, 'mousedown', (event) => {
        if (event.target === overlay) this.cancel(session);
      });
      const timer = window.setTimeout(() => {
        const { origin } = picker;
        if (!origin || !current()) return;
        const now = capturePickerFocus(doc);
        if (!now || !current()) return;
        // VirtualizedTable queues focus after mousedown. Only the initiating tree
        // can complete a provisional document-root origin, never an editor.
        if (!samePickerFocus(origin, now)) {
          if (
            hasFocusTarget(origin) ||
            origin.document !== doc ||
            now.document !== doc ||
            !mainTreeFocused(window, panel, 'root')
          )
            return;
          if (!current()) return;
          picker.origin = now;
        }
        this.focusPane(picker, openPane);
      }, 30);
      cleanup.add(() => window.clearTimeout(timer));
      this.trace(`picker mounted scope=${scope}`);
      await this.loadSource(picker);
    } catch (error) {
      this.failure(`picker open scope=${scope}`, error);
      if (session.picker === picker && this.close(session))
        this.#navigation.status(session, `✗ ${this.text('openFailed')}`);
    } finally {
      if (picker.open && !picker.ownsView?.() && session.picker === picker) this.close(session);
    }
  }
  /** Only the idle slot returned by this close may complete a delayed handoff. */
  close(session: MainWindowSession, reason: PickerCloseReason = 'retire'): PickerRuntime | null {
    const picker = session.picker;
    const { options, scope, overlay, origin, ownsView } = picker;
    if (!options) return null;
    const { onClose } = options;
    const idle = new PickerRuntime();
    session.picker = idle;
    picker.options = null;
    const cleanup = new CleanupFailure();
    let doc: Document | undefined;
    let activeElement: Element | null = null;
    let restoreFocus = false;
    cleanup.run(() => {
      if (!overlay) return;
      doc = overlay.ownerDocument;
      activeElement = doc.activeElement;
      restoreFocus =
        reason !== 'confirm' ||
        !activeElement ||
        activeElement === doc.body ||
        activeElement === doc.documentElement ||
        overlay.contains(activeElement);
    });
    picker.cleanup.dispose(cleanup);
    const focusBeforeClose = doc && onClose ? capturePickerFocus(doc) : null;
    cleanup.run(() => onClose?.(reason));
    const canRestore = () => ownsView?.() === true && this.ownsIdleSlot(session, idle);
    cleanup.run(() => {
      if (!restoreFocus || !origin || !doc || !canRestore()) return;
      const now = capturePickerFocus(doc);
      if (!now) return;
      if (
        focusBeforeClose &&
        !samePickerFocus(focusBeforeClose, now) &&
        (now.window !== focusBeforeClose.window ||
          now.document !== focusBeforeClose.document ||
          hasFocusTarget(now))
      )
        return;
      if (
        reason === 'confirm' &&
        (now.document !== doc || (now.element !== activeElement && hasFocusTarget(now)))
      )
        return;
      const { window, document, element } = origin;
      if (
        window?.closed ||
        document.defaultView === null ||
        document.defaultView?.closed ||
        (window?.document && window.document !== document) ||
        (element && (!element.isConnected || element.ownerDocument !== document))
      )
        return;
      if (window) {
        window.focus();
        if (!canRestore()) return;
      }
      (element as HTMLElement | null)?.focus();
    });
    cleanup.run(() => this.trace(`picker close scope=${scope}`));
    this.reportCleanupFailure('picker close cleanup', cleanup);
    return this.ownsIdleSlot(session, idle) ? idle : null;
  }

  private ownsIdleSlot(session: MainWindowSession, idle: PickerRuntime): boolean {
    return this.#isSessionCurrent(session) && session.picker === idle && !idle.open;
  }

  onKeyDown(event: HandledKey, _window: MainWindow, session: MainWindowSession): void {
    const { picker } = session;
    if (event._zvPickerHandled || !picker.isCurrent()) return;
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
    if (compositionOwnsKey(event, picker.composing) || event.getModifierState?.('AltGraph')) {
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
      if (!event.repeat) this.toggleMark(picker, picker.selected, event.shiftKey ? -1 : 1);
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
        picker,
        target === picker.input ? 'search' : target === picker.results ? 'list' : 'preview',
      );
    if (picker.localBindings?.handle(event, context, key)) {
      event.preventDefault();
      event.stopImmediatePropagation?.();
    }
    event.stopPropagation();
  }

  private execute(
    action: ActionId,
    event: KeyboardEvent,
    session: MainWindowSession,
    picker: PickerRuntime,
  ): boolean {
    const context = picker.focusPane === 'search' ? 'picker-input' : 'picker-list';
    if (!isContextAction(context, action)) return false;
    switch (action) {
      case 'uiNext':
        this.moveSelection(picker, 1);
        break;
      case 'uiPrevious':
        this.moveSelection(picker, -1);
        break;
      case 'uiFirst':
        this.selectRow(picker, 0);
        break;
      case 'uiLast':
        this.selectRow(picker, picker.filtered.length - 1);
        break;
      case 'uiConfirm':
        if (!event.repeat) this.admitConfirmation(session, picker, event.shiftKey);
        break;
      case 'uiCancel':
        this.cancel(session);
        break;
      case 'uiSearch':
        if (this.focusPane(picker, 'search')) picker.input?.select();
        break;
      case 'uiFocusList':
        this.focusPane(picker, 'list');
        break;
      case 'uiPreviewDown':
      case 'uiPreviewUp': {
        const amount = Math.max(120, Math.floor((picker.preview?.clientHeight || 480) / 2));
        picker.preview?.scrollBy({ top: action === 'uiPreviewDown' ? amount : -amount });
        break;
      }
      case 'uiNextPane':
      case 'uiPreviousPane': {
        const count = picker.panes + 1;
        const offset = action === 'uiNextPane' ? 1 : count - 1;
        this.focusPane(picker, PANES[(PANES.indexOf(picker.focusPane) + offset) % count]!);
        break;
      }
      default:
        return unhandledAction(action);
    }
    return true;
  }

  private applyQuery(picker: PickerRuntime, query: string): void {
    picker.localBindings?.deactivate();
    picker.committedQuery = query;
    if (picker.provider?.query) void this.loadSource(picker);
    else this.filter(picker);
  }

  private filter(picker: PickerRuntime, selectedID = picker.selectedID): void {
    const { provider, items, load, committedQuery: query } = picker;
    const startedAt = Date.now();
    const needle = query.trim();
    let matches = items.length;
    let filtered: PickerItem[];
    if (provider?.query) {
      filtered = items.slice(0, 100);
    } else if (provider?.filterItems) {
      filtered = provider.filterItems(items, query).slice(0, 100);
      matches = filtered.length;
    } else if (!needle) {
      filtered = items.slice(0, 100);
    } else {
      const ranked: Array<{ item: PickerItem; score: number }> = [];
      const lowerNeedle = needle.toLowerCase();
      matches = 0;
      for (const item of items) {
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
    if (picker.load !== load || picker.committedQuery !== query || !picker.isCurrent()) return;
    picker.localBindings?.deactivate();
    picker.filtered = filtered;
    picker.selected = Math.max(
      0,
      filtered.findIndex((item) => item.id === selectedID),
    );
    picker.render(this.#viewModel);
    const duration = Date.now() - startedAt;
    if (!provider?.query && duration >= 50)
      this.trace(
        `picker filter scope=${picker.scope} queryLength=${needle.length} matches=${matches} duration=${duration}ms`,
      );
  }

  private moveSelection(picker: PickerRuntime, direction: -1 | 1, redraw = false): void {
    const max = Math.max(0, picker.filtered.length - 1);
    if (this.selectRow(picker, Math.max(0, Math.min(max, picker.selected + direction)))) return;
    if (redraw) picker.render(this.#viewModel);
    else picker.scrollSelection();
  }

  private selectRow(picker: PickerRuntime, index: number): boolean {
    if (picker.load.phase !== 'ready' || !picker.filtered[index] || index === picker.selected)
      return false;
    picker.selected = index;
    picker.render(this.#viewModel);
    return true;
  }

  /** Mark candidates by source identity without coupling them to the current filter or cursor. */
  private toggleMark(picker: PickerRuntime, index: number, direction?: -1 | 1): void {
    if (!picker.marked || picker.confirming || picker.load.phase !== 'ready') return;
    const item = picker.filtered[index];
    if (!item) return;
    if (item.selectable !== false && !picker.marked.delete(item.id)) {
      picker.marked.set(item.id, item);
    }
    if (direction) this.moveSelection(picker, direction, true);
    else picker.render(this.#viewModel);
  }

  /** Format and highlight once per result set, not once per cursor movement. */
  private projectRows({
    filtered,
    committedQuery,
    provider,
  }: PickerRuntime): readonly PickerReactRow[] {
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

  readonly #viewModel = (picker: PickerRuntime): PickerReactModel => {
    const { provider } = picker;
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
    const loading = picker.load.phase === 'loading';
    const failed = picker.load.phase === 'failed';
    const count = loading
      ? provider?.loadingText || this.text('loading')
      : failed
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
      sourceDisabled: picker.confirming || picker.composing,
      count: picker.marked?.size ? `${this.markedCount(picker.marked.size)} · ${count}` : count,
      rows: failed ? [] : this.projectRows(picker),
      selected: picker.selected,
      empty: loading
        ? count
        : failed
          ? this.text('unavailable')
          : provider?.emptyText?.(picker.committedQuery.trim()) || this.text('empty'),
      loading,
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
  };

  private admitConfirmation(
    session: MainWindowSession,
    picker: PickerRuntime,
    openInWindow: boolean,
  ): void {
    const { options, provider, load, isCurrent } = picker;
    if (!options || !provider || picker.confirming || picker.composing || load.phase !== 'ready')
      return;
    // Admission is synchronous: later previews and repeated activation cannot change the targets.
    const many = picker.marked?.size ? Array.from(picker.marked.values()) : undefined;
    const item = many ? undefined : picker.filtered[picker.selected];
    if (!item && !many) return;
    const title = many ? this.markedCount(many.length) : item?.title || this.text('untitled');
    const { confirm, confirmMany, closeBeforeConfirm } = options;
    let released: PickerRuntime | null = null;
    picker.queue = Promise.resolve()
      .then(async () => {
        if (!isCurrent()) {
          this.trace('picker action discarded action=select result');
          return;
        }
        if (picker.load !== load || (item && !picker.filtered.includes(item))) {
          this.setOperationStatus(picker, this.text('resultUnavailable'));
          return;
        }
        this.trace('picker action start action=select result');
        const refinement = item && provider.refineQuery?.(item);
        if (!isCurrent()) return;
        if (refinement != null && picker.input) {
          const input = picker.input;
          input.value = refinement;
          picker.selected = 0;
          this.applyQuery(picker, refinement);
          if (this.focusPane(picker, 'search')) input.select();
          if (isCurrent()) this.setOperationStatus(picker, '');
          return;
        }
        const run = many
          ? confirmMany && (() => confirmMany(many, openInWindow))
          : item && confirm && (() => confirm(item, openInWindow));
        if (!run) {
          this.setOperationStatus(picker, '');
          return;
        }
        if (closeBeforeConfirm) {
          released = this.close(session, 'confirm');
          if (!released || !picker.ownsView?.() || !this.ownsIdleSlot(session, released)) return;
        }
        const continuation = await run();
        if (closeBeforeConfirm || !isCurrent()) return;
        if (continuation?.keepOpen) void this.loadSource(picker, continuation);
        else this.close(session, 'confirm');
      })
      .catch((error) => {
        this.failure(`picker confirm scope=${picker.scope}`, error);
        const message = this.text('confirmFailed').replace('{title}', title);
        if (isCurrent() && picker.provider === provider) this.setOperationStatus(picker, message);
        else if (released && picker.ownsView?.() && this.ownsIdleSlot(session, released))
          this.#navigation.status(session, `✗ ${message}`);
      })
      .finally(() => {
        picker.queue = null;
        picker.render(this.#viewModel);
      });
    this.setOperationStatus(picker, this.text('confirming').replace('{title}', title));
  }

  private cancel(session: MainWindowSession): void {
    if (session.picker.confirming) return;
    this.close(session, 'cancel');
  }

  private setOperationStatus(picker: PickerRuntime, message: string): void {
    picker.status = message;
    picker.render(this.#viewModel);
  }

  private switchSource(picker: PickerRuntime): void {
    const alternate = picker.provider?.alternateSource;
    if (!alternate || picker.confirming || picker.composing) return;
    const { load } = picker;
    try {
      const source = alternate.provider();
      if (picker.load === load) void this.loadSource(picker, { source });
    } catch (error) {
      this.failure(`picker switch source scope=${picker.scope}`, error);
      if (picker.load === load && picker.isCurrent())
        this.setOperationStatus(picker, this.text('switchFailed'));
    }
  }

  private async loadSource(
    picker: PickerRuntime,
    next?: Partial<PickerContinuation>,
  ): Promise<void> {
    const { source, query: nextQuery, multiSelect, message } = next ?? {};
    const { scope } = picker;
    const provider = source ?? picker.provider;
    if (!provider || !picker.isCurrent()) return;
    const loadStartedAt = Date.now();
    const reset = next?.keepOpen && (source || nextQuery !== undefined);
    const selectedID = reset ? undefined : picker.selectedID;
    const load: PickerRuntime['load'] = { phase: 'loading', selectedID };
    const current = () => picker.isCurrent() && picker.load === load;
    if (next || picker.load.phase === 'failed') picker.status = message ?? '';
    picker.load = load;
    picker.localBindings?.deactivate();
    if (source) {
      picker.provider = source;
      picker.marked?.clear();
    }
    if (multiSelect !== undefined)
      picker.marked = multiSelect ? (picker.marked ?? new Map()) : null;
    if (source || reset) {
      picker.items = [];
      picker.filtered = [];
      picker.selected = 0;
    }
    if (nextQuery !== undefined && picker.input)
      picker.input.value = picker.committedQuery = nextQuery;
    const query = picker.committedQuery;
    try {
      picker.render(this.#viewModel);
      if (
        reset &&
        current() &&
        picker.overlay?.contains(picker.overlay.ownerDocument.activeElement)
      )
        this.focusPane(picker, 'search');
      if (!current()) return;
      const items = await (provider.query ? provider.query(query) : provider.load());
      if (!current()) {
        this.trace(`picker load discarded scope=${scope}`);
        return;
      }
      load.phase = 'ready';
      load.selectedID = undefined;
      picker.items = items;
      if (picker.marked?.size) {
        const marked = picker.marked;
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
      this.filter(picker, selectedID);
      this.trace(
        `picker loaded scope=${scope} items=${items.length} duration=${Date.now() - loadStartedAt}ms`,
      );
    } catch (error) {
      if (!current()) {
        this.trace(`picker load failure discarded scope=${scope}`);
        return;
      }
      this.failure(`picker load scope=${scope}`, error);
      if (!current()) return;
      load.phase = 'failed';
      this.setOperationStatus(picker, this.text('loadFailed'));
    }
  }

  private focusPane(picker: PickerRuntime, pane: PickerPane): boolean {
    const target = picker[PANE_PARTS[pane]];
    if (!target || !picker.isCurrent()) return false;
    target.focus();
    if (!picker.isCurrent()) return false;
    this.markFocus(picker, pane);
    return picker.isCurrent();
  }

  private markFocus(picker: PickerRuntime, pane: PickerPane): void {
    if (picker.focusPane === pane) return;
    picker.localBindings?.deactivate();
    picker.focusPane = pane;
    picker.render(this.#viewModel);
  }

  private trace(message: string): void {
    this.#logger.debug(message);
    this.#logger.diagnostic(message);
  }

  private failure(context: string, error: unknown): void {
    reportDiagnosticError(this.#logger, `${context} FAILED`, error);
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
