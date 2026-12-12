import type { MainWindow } from '../../core/contracts';
import { CleanupFailure } from '../../core/cleanup';
import type { Logger } from '../../core/logging';
import { t, type AppLanguage } from '../../i18n';
import {
  captureMainLibrary,
  currentMainItemCursorRef,
  mainTreeFocused,
  mainItemCursorRow,
  mainItemRefAtRow,
  mainItemRowCount,
  mainItemRowForRef,
  selectMainItemCursorAnchor,
  visibleMainSelectionCount,
} from '../../toolkit/main';
import {
  nextMainRow,
  resolveMainCurrentTarget,
  type MainCurrentTarget,
} from '../../main/action-targets';
import type { ItemRef } from '../../core/item-ref';
import type { SelectionStore } from './selection-store';
import type { MainVisualRange } from '../../main/item-state-decoration';
import {
  interactionStatusColors,
  type InteractionAppearanceSource,
  type InteractionStatusKind,
} from '../../main/interaction-appearance';
import { mountNativeReactView } from '../../platform/native-ui';
import type { NativeReactView } from '../../platform/native-ui-contracts';
import type { ItemSelectStatus, MainStatusReactModel } from './status-react-model';

type ItemSelectDirection = 1 | -1 | 'first' | 'last';
type ItemSelectEnterResult = 'entered' | 'unavailable' | 'pass';

type ItemSelectUi = {
  badge: HTMLElement | null;
  view: NativeReactView<MainStatusReactModel> | null;
  timer: number | undefined;
  readonly appearance: InteractionAppearanceSource;
  readonly themeRoot: (root: HTMLElement) => () => void;
  themeCleanup: (() => void) | null;
  selectionCleanup: (() => void) | null;
  appearanceCleanup: (() => void) | null;
  status: ItemSelectStatus | null;
};
type VisualState = {
  readonly current: () => boolean;
  readonly anchor: ItemRef;
  readonly head: ItemRef;
  readonly range: MainVisualRange | undefined;
  readonly revision: number;
};

/**
 * Persistent Selection and transient Visual state are owned by the worksets module.
 */
export class MainItemSelect {
  readonly #logger: Logger;
  readonly #ui = new Map<MainWindow, ItemSelectUi>();
  readonly #visual = new Map<MainWindow, VisualState>();
  #nextVisualRevision = 0;
  readonly #refreshDecorations: () => void;
  readonly #isCurrent: () => boolean;
  readonly #language: () => AppLanguage;

  constructor(
    logger: Logger,
    refreshDecorations: () => void,
    isCurrent: () => boolean,
    language: () => AppLanguage = () => 'en',
  ) {
    this.#language = language;
    this.#logger = logger;
    this.#refreshDecorations = refreshDecorations;
    this.#isCurrent = isCurrent;
  }

  addWindow(
    window: MainWindow,
    selection: SelectionStore,
    appearance: InteractionAppearanceSource,
    themeRoot: (root: HTMLElement) => () => void,
  ): void {
    if (this.#ui.has(window)) return;
    const ui: ItemSelectUi = {
      badge: null,
      view: null,
      timer: undefined,
      appearance,
      themeRoot,
      themeCleanup: null,
      selectionCleanup: null,
      appearanceCleanup: null,
      status: null,
    };
    this.#ui.set(window, ui);
    ui.selectionCleanup = selection.observe(() => {
      if (!this.#isCurrent() || this.#ui.get(window) !== ui) return;
      this.#refreshDecorations();
      const visual = this.#visual.get(window);
      if (visual) this.showMode(window, visual.range?.count ?? 0, selection);
      else this.renderSelectionStatus(window, selection);
    });
    ui.appearanceCleanup = appearance.observe(() => {
      if (!this.#isCurrent() || this.#ui.get(window) !== ui) return;
      if (ui.status) this.renderBadge(window, ui, ui.status);
    });
  }

  refresh(window: MainWindow, selection: SelectionStore): void {
    const visual = this.#visual.get(window);
    if (visual) {
      const range = this.resolveVisualRange(window, visual.anchor, visual.head);
      if (range?.first !== visual.range?.first || range?.last !== visual.range?.last) {
        this.#visual.set(window, { ...visual, range, revision: ++this.#nextVisualRevision });
      }
      this.#refreshDecorations();
      this.showMode(window, range?.count ?? 0, selection);
      return;
    }
    this.#refreshDecorations();
    this.renderSelectionStatus(window, selection);
  }

  /** The transient Visual range is the sole source of Main mode ownership. */
  isVisual(window: MainWindow): boolean {
    return this.#visual.has(window);
  }

  currentTarget(window: MainWindow): MainCurrentTarget | null {
    const visual = this.#visual.get(window);
    return resolveMainCurrentTarget(window, visual && this.visualRefs(window, visual));
  }
  visualRevision(window: MainWindow): number | null {
    return this.#visual.get(window)?.revision ?? null;
  }
  visualRange(window: MainWindow): MainVisualRange | undefined {
    return this.#visual.get(window)?.range;
  }

  cancelIfVisualRevision(window: MainWindow, revision: number, selection: SelectionStore): boolean {
    if (this.#visual.get(window)?.revision !== revision) return false;
    this.cancel(window, selection);
    return true;
  }

  toggleCurrentTarget(
    window: MainWindow,
    selection: SelectionStore,
    shouldDebounce = false,
  ): boolean {
    if (!mainTreeFocused(window, 'items')) return false;
    const cursor = currentMainItemCursorRef(window);
    const row = mainItemCursorRow(window);
    const rowCount = mainItemRowCount(window);
    if (!cursor || row === undefined || rowCount <= 0) return false;

    const target = this.currentTarget(window);
    if (!target?.refs.length) return false;
    // Capture before the host collapses its selection, but publish only after it admits the move.
    const next = Math.min(rowCount - 1, row + 1);
    if (!selectMainItemCursorAnchor(window, next, shouldDebounce) || !this.#isCurrent())
      return false;
    const result = selection.toggleTarget(target.refs);
    if (result === 'unchanged') return false;
    this.#logger.debug(
      `main selection target toggle source=${target.source} target=${target.refs.length} result=${result} total=${selection.size}`,
    );
    return true;
  }

  enter(window: MainWindow, selection: SelectionStore): ItemSelectEnterResult {
    if (!mainTreeFocused(window, 'items')) return 'pass';

    const current = captureMainLibrary(window);
    const cursor = currentMainItemCursorRef(window);
    if (!cursor) {
      this.show(window, { kind: 'message', text: 'VISUAL · unavailable' }, false);
      return 'unavailable';
    }

    const range = this.resolveVisualRange(window, cursor, cursor);
    if (!range || !selectMainItemCursorAnchor(window, range.first)) {
      this.show(window, { kind: 'message', text: 'VISUAL · unavailable' }, false);
      return 'unavailable';
    }

    if (!this.#isCurrent() || !current()) return 'unavailable';
    this.#visual.set(window, {
      current,
      anchor: cursor,
      head: cursor,
      range,
      revision: ++this.#nextVisualRevision,
    });
    this.#refreshDecorations();
    this.showMode(window, range.count, selection);
    this.#logger.debug(`main visual entered item=${cursor.itemID}`);
    return 'entered';
  }

  extend(
    window: MainWindow,
    direction: ItemSelectDirection,
    count: number,
    selection: SelectionStore,
    shouldDebounce = false,
  ): void {
    const state = this.#visual.get(window);
    if (!state) return;

    const rowCount = mainItemRowCount(window);
    const current = mainItemRowForRef(window, state.head);
    if (current === undefined || rowCount <= 0) {
      this.cancel(window, selection);
      return;
    }

    const next = nextMainRow(current, rowCount, direction, count);
    const head = mainItemRefAtRow(window, next);
    if (!head) return;

    this.moveHead(window, state, state.anchor, head, next, selection, shouldDebounce);
  }

  swapEnds(window: MainWindow, selection: SelectionStore): void {
    const state = this.#visual.get(window);
    if (!state) return;
    this.moveHead(
      window,
      state,
      state.head,
      state.anchor,
      mainItemRowForRef(window, state.anchor),
      selection,
    );
  }

  private moveHead(
    window: MainWindow,
    state: VisualState,
    anchor: ItemRef,
    head: ItemRef,
    row: number | undefined,
    selection: SelectionStore,
    shouldDebounce = false,
  ): void {
    const range = this.resolveVisualRange(window, anchor, head);
    if (!range || row === undefined || !selectMainItemCursorAnchor(window, row, shouldDebounce)) {
      this.cancel(window, selection);
      return;
    }
    // Selecting a native row can synchronously retire the module or replace this range.
    if (!this.#isCurrent() || this.#visual.get(window) !== state || !state.current()) return;
    this.#visual.set(window, {
      current: state.current,
      anchor,
      head,
      range,
      revision: ++this.#nextVisualRevision,
    });
    this.#refreshDecorations();
    this.showMode(window, range.count, selection);
  }

  finish(window: MainWindow, selection: SelectionStore): number {
    const state = this.#visual.get(window);
    if (!state) return 0;

    const target = this.visualRefs(window, state);
    const result = selection.toggleTarget(target);
    if (this.#visual.get(window) === state) this.leave(window, selection);
    this.#logger.debug(
      `main visual committed target=${target.length} result=${result} total=${selection.size}`,
    );
    return target.length;
  }

  cancel(window: MainWindow, selection: SelectionStore): void {
    if (!this.#visual.has(window)) return;
    this.leave(window, selection);
    this.#logger.debug(`main visual cancelled total=${selection.size}`);
  }

  leave(window: MainWindow, selection: SelectionStore): void {
    const state = this.#visual.get(window);
    const headRow = state?.current() ? mainItemRowForRef(window, state.head) : undefined;
    if (headRow !== undefined) selectMainItemCursorAnchor(window, headRow);
    if (!this.#isCurrent() || this.#visual.get(window) !== state) return;
    this.#visual.delete(window);
    this.#refreshDecorations();
    this.renderSelectionStatus(window, selection);
  }

  setStatusVisible(window: MainWindow, visible: boolean): void {
    const badge = this.#ui.get(window)?.badge;
    if (badge && badge.hidden !== !visible) badge.hidden = !visible;
  }

  removeWindow(window: MainWindow): void {
    const ui = this.#ui.get(window);
    this.#ui.delete(window);
    this.#visual.delete(window);
    const failure = new CleanupFailure();
    if (ui) {
      failure.run(() => window.clearTimeout(ui.timer));
      failure.run(() => ui.selectionCleanup?.());
      failure.run(() => ui.appearanceCleanup?.());
      failure.run(() => ui.view?.dispose());
      failure.run(() => ui.themeCleanup?.());
      failure.run(() => ui.badge?.remove());
    }
    failure.rethrow();
  }

  clearSelection(window: MainWindow, selection: SelectionStore): boolean {
    const changed = selection.clear();
    if (changed)
      this.show(window, { kind: 'message', text: t('workset.cleared', this.#language()) }, false);
    else this.hide(window);
    this.#logger.debug(`main selection cleared changed=${changed}`);
    return changed;
  }

  private resolveVisualRange(
    window: MainWindow,
    anchorRef: ItemRef,
    headRef: ItemRef,
  ): MainVisualRange | undefined {
    const anchor = mainItemRowForRef(window, anchorRef);
    const head = mainItemRowForRef(window, headRef);
    if (anchor === undefined || head === undefined) return undefined;
    const first = Math.min(anchor, head);
    const last = Math.max(anchor, head);
    return { first, last, count: last - first + 1 };
  }

  private visualRefs(window: MainWindow, state: VisualState): ItemRef[] {
    if (!state.range) return [];
    const refs: ItemRef[] = [];
    for (let row = state.range.first; row <= state.range.last; row += 1) {
      const ref = mainItemRefAtRow(window, row);
      if (ref) refs.push(ref);
    }
    return refs;
  }

  private showMode(window: MainWindow, targetCount: number, selection: SelectionStore): void {
    this.show(window, { kind: 'visual', targetCount, selectionCount: selection.size }, true);
  }

  private renderSelectionStatus(window: MainWindow, selection: SelectionStore): void {
    if (selection.empty) {
      this.hide(window);
      return;
    }
    const visible = visibleMainSelectionCount(window, selection.values());
    this.show(window, { kind: 'selection', total: selection.size, visible }, true);
  }

  private show(window: MainWindow, status: ItemSelectStatus, persistent: boolean): void {
    const ui = this.#ui.get(window);
    if (!ui) return;
    window.clearTimeout(ui.timer);
    ui.timer = undefined;
    ui.status = status;
    this.renderBadge(window, ui, status);
    if (!persistent) {
      const timer = window.setTimeout(() => {
        if (this.#isCurrent() && this.#ui.get(window) === ui && ui.timer === timer)
          this.hide(window);
      }, 1200);
      ui.timer = timer;
    }
  }

  private renderBadge(window: MainWindow, ui: ItemSelectUi, status: ItemSelectStatus): void {
    const kind: InteractionStatusKind = status.kind === 'message' ? 'neutral' : status.kind;
    const model: MainStatusReactModel = {
      language: this.#language(),
      status,
      tinted: kind !== 'neutral' && ui.appearance.appearance.statusStyle === 'tinted',
      colors: interactionStatusColors(ui.appearance.appearance, kind),
    };
    if (ui.view) {
      ui.view.update(model);
      return;
    }
    const document = window.document;
    const root = document.createElementNS('http://www.w3.org/1999/xhtml', 'div') as HTMLElement;
    root.id = 'zotero-neo-item-select-status';
    root.className = 'neo-appearance neo-statusbar';
    ui.badge = root;
    (document.body ?? document.documentElement).append(root);
    ui.themeCleanup = ui.themeRoot(root);
    ui.view = mountNativeReactView({
      surface: 'main-status',
      root,
      model,
      dispatch: () => {},
      isCurrent: () =>
        this.#isCurrent() &&
        this.#ui.get(window) === ui &&
        ui.badge === root &&
        window.document === document &&
        root.isConnected,
      loadingText: '',
      errorText: '',
      onError: (error) => this.#logger.debug(`Main selection status view failed: ${String(error)}`),
    });
  }

  private hide(window: MainWindow): void {
    const ui = this.#ui.get(window);
    if (!ui) return;
    window.clearTimeout(ui.timer);
    ui.timer = undefined;
    ui.status = null;
    ui.view?.dispose();
    ui.view = null;
    ui.themeCleanup?.();
    ui.themeCleanup = null;
    ui.badge?.remove();
    ui.badge = null;
  }
}
