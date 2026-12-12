import type { MainWindow } from '../../core/contracts';
import { CleanupFailure, type Cleanup } from '../../core/cleanup';
import type { ItemRef } from '../../core/item-ref';
import { keyString } from '../../input/keys';
import { t } from '../../i18n';
import { zoteroItem } from '../../platform/zotero-items';
import { itemTargetTitle } from '../../main/picker/item-target';
import { CENTERED_MONOSPACE_OVERLAY_STYLE } from '../../ui/react/shells/main';
import { mainItemRowForRef } from '../../toolkit/main';
import { mountNativeReactView } from '../../platform/native-ui';
import type { NativeReactView } from '../../platform/native-ui-contracts';
import type { SelectionPanelReactCommand, SelectionPanelReactModel } from './react-model';
import type { SelectionStore } from './selection-store';
import type { WorksetsModuleHost } from './index';

export function selectionPanelEntries(window: MainWindow, refs: readonly ItemRef[]) {
  return refs.map((ref) => {
    const item = zoteroItem(ref.itemID, ref.libraryID);
    const state =
      mainItemRowForRef(window, ref) !== undefined ? 'visible' : item ? 'hidden' : 'unavailable';
    return { ref, title: itemTargetTitle(item, ref.itemID), state } as const;
  });
}

interface Opening {
  readonly overlay: HTMLElement;
  readonly previous: Element | null;
  readonly current: () => boolean;
  release?: Cleanup;
  view?: NativeReactView<SelectionPanelReactModel>;
  refs: readonly ItemRef[];
  model: SelectionPanelReactModel;
  pendingG?: number;
}

/** Each opening captures exactly the memberships it displays. It cannot remove a
 * newly added member with the same Zotero ID or retire its successor's overlay. */
export function createSelectionPanel(
  {
    window,
    logger,
    revealItem,
    language,
    themeRoot,
  }: Pick<WorksetsModuleHost, 'window' | 'logger' | 'revealItem' | 'language' | 'themeRoot'>,
  store: SelectionStore,
  isCurrent: () => boolean,
) {
  let active: Opening | undefined;
  let generation = 0;

  function close(restoreFocus = true) {
    const old = active;
    if (!old) return;
    active = undefined;
    const before = generation;
    const failure = new CleanupFailure();
    failure.run(() => window.clearTimeout(old.pendingG));
    failure.run(() => old.view?.dispose());
    failure.run(() => old.release?.());
    failure.run(() => old.overlay.remove());
    if (restoreFocus && isCurrent() && generation === before && old.previous?.isConnected)
      failure.run(() => (old.previous as HTMLElement).focus());
    failure.rethrow();
  }

  function model(refs: readonly ItemRef[], selected: number): SelectionPanelReactModel {
    const locale = language();
    return {
      language: locale,
      entries: selectionPanelEntries(window, refs).map(({ title, state, ref }) => ({
        title,
        state,
        ...ref,
      })),
      selected: Math.max(0, Math.min(selected, refs.length - 1)),
      footer: t('workset.footer', locale),
    };
  }

  function update(panel: Opening, next: SelectionPanelReactModel, scroll = false) {
    if (!panel.current()) return;
    panel.model = next;
    panel.view?.update(next);
    if (scroll && panel.current())
      panel.view?.getElement('selected')?.scrollIntoView?.({ block: 'nearest' });
  }

  function refresh(panel: Opening) {
    panel.refs = store.values();
    update(panel, model(panel.refs, panel.model.selected), true);
  }

  function footer(panel: Opening, key: 'footer' | 'missing' | 'noReveal' | 'revealFailed' | 'top') {
    update(panel, { ...panel.model, footer: t(`workset.${key}`, panel.model.language) });
  }

  function dispatch(panel: Opening, command: SelectionPanelReactCommand | 'remove') {
    if (!panel.current()) return;
    if (command === 'close') return close();
    if (command === 'clear' || command === 'remove') {
      const ref = panel.refs[panel.model.selected];
      store.removeCaptured(command === 'clear' ? panel.refs : ref ? [ref] : []);
      refresh(panel);
      return;
    }
    if (!Number.isInteger(command.select) || !panel.refs.length) return;
    const selected = Math.max(0, Math.min(command.select, panel.refs.length - 1));
    update(
      panel,
      { ...panel.model, selected, footer: t('workset.footer', panel.model.language) },
      true,
    );
  }

  function open() {
    if (active) return active.overlay.focus();
    const doc = window.document;
    const create = () => doc.createElementNS('http://www.w3.org/1999/xhtml', 'div');
    const overlay = create();
    overlay.id = 'zv-selection-panel';
    overlay.tabIndex = -1;
    overlay.style.cssText = CENTERED_MONOSPACE_OVERLAY_STYLE;
    const root = create();
    overlay.append(root);
    const refs = store.values();
    const current = () =>
      active === panel && isCurrent() && window.document === doc && !window.closed;
    const panel: Opening = {
      overlay,
      current,
      previous: doc.activeElement,
      refs,
      model: model(refs, 0),
    };
    active = panel;
    generation++;
    try {
      (doc.body ?? doc.documentElement).append(overlay);
      if (!current()) return overlay.remove();
      const release = themeRoot(overlay);
      if (!current()) return release();
      panel.release = release;
      const view = mountNativeReactView<SelectionPanelReactModel, SelectionPanelReactCommand>({
        surface: 'selection-panel',
        root,
        model: panel.model,
        dispatch: (command) => dispatch(panel, command),
        isCurrent: current,
        loadingText: t('picker.loading', panel.model.language),
        errorText: t('workset.unavailable', panel.model.language),
        onError: (error) => logger.debug(`Selection panel failed: ${String(error)}`),
      });
      if (!current()) return view.dispose();
      panel.view = view;
      void view.ready
        .then(() => {
          if (current()) view.getElement('selected')?.scrollIntoView?.({ block: 'nearest' });
        })
        .catch(() => {});
      overlay.addEventListener('mousedown', (event) => {
        if (event.target === overlay) dispatch(panel, 'close');
      });
      overlay.focus();
    } catch (error) {
      if (active === panel) {
        try {
          close(false);
        } catch {}
      }
      throw error;
    }
  }

  async function reveal(panel: Opening) {
    const ref = panel.refs[panel.model.selected];
    if (!ref) return;
    try {
      const item = zoteroItem(ref.itemID, ref.libraryID);
      if (!item) return footer(panel, 'missing');
      if (!panel.current()) return;
      const execution = revealItem(item.id, panel.current);
      if (!execution) return footer(panel, 'noReveal');
      const outcome = await execution.result;
      if (!panel.current()) return;
      if (outcome.kind === 'completed') close(false);
      else if (outcome.kind === 'failed') throw outcome.error;
      else if (outcome.kind === 'unavailable') footer(panel, 'revealFailed');
    } catch (error) {
      logger.debug(`Selection reveal failed: ${String(error)}`);
      footer(panel, 'revealFailed');
    }
  }

  function handleKey(event: KeyboardEvent) {
    const panel = active;
    if (!panel?.current()) return;
    const key = keyString(event);
    const { selected } = panel.model;
    event.stopPropagation();
    if (!key) return;
    const second = panel.pendingG !== undefined;
    if (second) {
      window.clearTimeout(panel.pendingG);
      panel.pendingG = undefined;
      footer(panel, 'footer');
    }
    let command: SelectionPanelReactCommand | 'remove' | undefined;
    switch (key) {
      case 'escape':
      case 'q':
        command = 'close';
        break;
      case 'x':
        command = 'remove';
        break;
      case 'c':
        command = 'clear';
        break;
      case 'j':
      case 'arrowdown':
        command = { select: selected + 1 };
        break;
      case 'k':
      case 'arrowup':
        command = { select: selected - 1 };
        break;
      case 'G':
      case 'end':
        command = { select: panel.refs.length - 1 };
        break;
      case 'home':
        command = { select: 0 };
        break;
      case 'g':
        if (second) command = { select: 0 };
        break;
      case 'r':
      case 'enter':
        break;
      default:
        return;
    }
    event.preventDefault();
    event.stopImmediatePropagation?.();
    if (!panel.current()) return;
    if (command) dispatch(panel, command);
    else if (key === 'r') refresh(panel);
    else if (key === 'enter') void reveal(panel);
    else {
      const timer = window.setTimeout(() => {
        if (!panel.current() || panel.pendingG !== timer) return;
        panel.pendingG = undefined;
        footer(panel, 'footer');
      }, 700);
      panel.pendingG = timer;
      footer(panel, 'top');
    }
  }

  return {
    get isOpen() {
      return !!active;
    },
    open,
    close,
    handleKey,
  };
}
