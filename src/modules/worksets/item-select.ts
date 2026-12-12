import { CleanupFailure, type Cleanup } from '../../core/cleanup';
import type { ModuleScope } from '../../core/module-host';
import type { ItemRef } from '../../core/item-ref';
import { t } from '../../i18n';
import { nextMainRow, resolveMainCurrentTarget } from '../../main/action-targets';
import { interactionStatusColors } from '../../main/interaction-appearance';
import type { MainVisualRange } from '../../main/item-state-decoration';
import { mountNativeReactView } from '../../platform/native-ui';
import type { NativeReactView } from '../../platform/native-ui-contracts';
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
import type { WorksetsModuleHost } from './index';
import type { SelectionStore } from './selection-store';
import type { ItemSelectStatus, MainStatusReactModel } from './status-react-model';

interface Visual {
  readonly current: () => boolean;
  readonly anchor: ItemRef;
  readonly head: ItemRef;
  readonly range?: MainVisualRange;
}

interface Badge {
  readonly root: HTMLElement;
  status: ItemSelectStatus;
  view?: NativeReactView<MainStatusReactModel>;
  release?: Cleanup;
  timer?: number;
}

/** A workset survives a change of library view. Its active gesture does not. */
export function createItemSelect(
  scope: ModuleScope,
  ports: Omit<WorksetsModuleHost, 'revealItem' | 'prepareSelectionPanel'>,
  store: SelectionStore,
) {
  const { window, logger, appearance, language, themeRoot, refreshItemDecorations } = ports;
  let visual: Visual | undefined;
  let badge: Badge | undefined;

  function hide() {
    const old = badge;
    if (!old) return;
    badge = undefined;
    const failure = new CleanupFailure();
    failure.run(() => window.clearTimeout(old.timer));
    failure.run(() => old.view?.dispose());
    failure.run(() => old.release?.());
    failure.run(() => old.root.remove());
    failure.rethrow();
  }

  function render(entry: Badge) {
    const { root, status } = entry;
    const kind = status.kind === 'message' ? 'neutral' : status.kind;
    const model = {
      language: language(),
      status,
      tinted: kind !== 'neutral' && appearance.appearance.statusStyle === 'tinted',
      colors: interactionStatusColors(appearance.appearance, kind),
    };
    if (entry.view) return entry.view.update(model);
    const document = window.document;
    const current = () => scope.isCurrent() && badge === entry && window.document === document;
    try {
      (document.body ?? document.documentElement).append(root);
      if (!current()) return root.remove();
      const release = themeRoot(root);
      if (!current()) return release();
      entry.release = release;
      const view = mountNativeReactView<MainStatusReactModel, never>({
        surface: 'main-status',
        root,
        model,
        dispatch: () => {},
        isCurrent: () => current() && root.isConnected,
        loadingText: '',
        errorText: '',
        onError: (error) => logger.debug(`Main selection status view failed: ${String(error)}`),
      });
      if (current()) entry.view = view;
      else view.dispose();
    } catch (error) {
      if (badge === entry) hide();
      throw error;
    }
  }

  function show(status: ItemSelectStatus) {
    if (!scope.isCurrent()) return;
    if (!badge) {
      const root = window.document.createElementNS('http://www.w3.org/1999/xhtml', 'div');
      root.id = 'zotero-neo-item-select-status';
      root.className = 'neo-appearance neo-statusbar';
      badge = { root, status };
    }
    const entry = badge;
    window.clearTimeout(entry.timer);
    entry.status = status;
    render(entry);
    if (status.kind === 'message' && badge === entry)
      entry.timer = window.setTimeout(() => {
        if (scope.isCurrent() && badge === entry && entry.status === status) hide();
      }, 1200);
  }

  function project() {
    if (!scope.isCurrent()) return;
    refreshItemDecorations();
    if (visual)
      show({ kind: 'visual', targetCount: visual.range?.count ?? 0, selectionCount: store.size });
    else if (store.empty) hide();
    else
      show({
        kind: 'selection',
        total: store.size,
        visible: visibleMainSelectionCount(window, store.values()),
      });
  }

  scope.add(() => {
    visual = undefined;
    hide();
  });
  scope.add(store.observe(project));
  scope.add(
    appearance.observe(() => {
      if (badge && scope.isCurrent()) render(badge);
    }),
  );

  function bounds(anchor: ItemRef, head: ItemRef): MainVisualRange | undefined {
    const a = mainItemRowForRef(window, anchor);
    const b = head === anchor ? a : mainItemRowForRef(window, head);
    if (a === undefined || b === undefined) return;
    return { first: Math.min(a, b), last: Math.max(a, b), count: Math.abs(a - b) + 1 };
  }

  // Rows are a projection, never the identity used at commit. The host may
  // reorder the tree, or remove either endpoint, without sending onRefresh.
  function refs(state: Visual): ItemRef[] {
    if (!state.current()) return [];
    const range = bounds(state.anchor, state.head);
    if (!range) return [];
    const result: ItemRef[] = [];
    for (let row = range.first; row <= range.last; row++) {
      const ref = mainItemRefAtRow(window, row);
      if (ref) result.push(ref);
    }
    return visual === state && state.current() ? result : [];
  }

  function currentTarget() {
    return resolveMainCurrentTarget(window, visual && refs(visual));
  }

  function leave() {
    const state = visual;
    if (!state) return;
    visual = undefined;
    const row = state.current() ? mainItemRowForRef(window, state.head) : undefined;
    if (row !== undefined) selectMainItemCursorAnchor(window, row);
    project();
  }

  function cancel() {
    if (!visual) return;
    leave();
    logger.debug(`main visual cancelled total=${store.size}`);
  }

  function move(
    state: Visual,
    anchor: ItemRef,
    head: ItemRef,
    row: number | undefined,
    debounce = false,
  ) {
    const range = bounds(anchor, head);
    if (!range || row === undefined || !selectMainItemCursorAnchor(window, row, debounce)) {
      if (state === visual) cancel();
      return;
    }
    if (state !== visual || !scope.isCurrent() || !state.current()) return;
    visual = { current: state.current, anchor, head, range };
    project();
  }

  return {
    get isVisual() {
      return !!visual;
    },
    visualRange: () => visual?.range,
    currentTarget,
    cancel,
    leave,
    captureCancel(): Cleanup | undefined {
      const state = visual;
      return (
        state &&
        (() => {
          if (scope.isCurrent() && state === visual) cancel();
        })
      );
    },
    refresh() {
      if (visual) {
        const range = visual.current() ? bounds(visual.anchor, visual.head) : undefined;
        if (range?.first !== visual.range?.first || range?.last !== visual.range?.last)
          visual = { ...visual, range };
      }
      project();
    },
    setStatusVisible(visible: boolean) {
      if (badge && badge.root.hidden !== !visible) badge.root.hidden = !visible;
    },
    clearSelection() {
      const changed = store.clear();
      if (changed) show({ kind: 'message', text: t('workset.cleared', language()) });
      else hide();
      logger.debug(`main selection cleared changed=${changed}`);
      return changed;
    },
    toggleCurrentTarget(debounce = false) {
      if (!mainTreeFocused(window, 'items')) return false;
      const current = captureMainLibrary(window);
      const row = mainItemCursorRow(window);
      if (row === undefined || !mainItemRefAtRow(window, row)) return false;
      const target = currentTarget();
      if (
        !target?.refs.length ||
        !current() ||
        !selectMainItemCursorAnchor(window, row + 1, debounce) ||
        !scope.isCurrent() ||
        !current()
      )
        return false;
      const result = store.toggleTarget(target.refs);
      if (result === 'unchanged') return false;
      logger.debug(
        `main selection target toggle source=${target.source} target=${target.refs.length} result=${result} total=${store.size}`,
      );
      return true;
    },
    enter() {
      if (!mainTreeFocused(window, 'items')) return 'pass';
      const current = captureMainLibrary(window);
      const cursor = currentMainItemCursorRef(window);
      const range = cursor && bounds(cursor, cursor);
      if (!cursor || !range || !selectMainItemCursorAnchor(window, range.first)) {
        show({ kind: 'message', text: 'VISUAL · unavailable' });
        return 'unavailable';
      }
      if (!scope.isCurrent() || !current()) return 'unavailable';
      visual = { current, anchor: cursor, head: cursor, range };
      project();
      logger.debug(`main visual entered item=${cursor.itemID}`);
      return 'entered';
    },
    extend(direction: 1 | -1 | 'first' | 'last', count: number, debounce = false) {
      const state = visual;
      if (!state?.current()) return;
      const length = mainItemRowCount(window);
      const from = mainItemRowForRef(window, state.head);
      if (from === undefined || length <= 0) return cancel();
      const row = nextMainRow(from, length, direction, count);
      const head = mainItemRefAtRow(window, row);
      if (head) move(state, state.anchor, head, row, debounce);
    },
    swapEnds() {
      if (visual?.current())
        move(visual, visual.head, visual.anchor, mainItemRowForRef(window, visual.anchor));
    },
    finish() {
      const state = visual;
      if (!state) return 0;
      const target = refs(state);
      const result = store.toggleTarget(target);
      if (state === visual) leave();
      logger.debug(
        `main visual committed target=${target.length} result=${result} total=${store.size}`,
      );
      return target.length;
    },
  };
}
