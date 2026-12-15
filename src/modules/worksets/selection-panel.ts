import type { MainWindow } from '../../core/contracts';
import type { ItemRef } from '../../core/item-ref';
import { keyString } from '../../input/keys';
import { t } from '../../i18n';
import { zoteroItem } from '../../platform/zotero-items';
import { MainPanelSlot, mountPanel, type PanelOpening } from '../../ui/react/shells/main';
import { mainItemRowForRef } from '../../toolkit/main';
import type { NativeReactView } from '../../platform/native-ui-contracts';
import type { SelectionPanelReactCommand, SelectionPanelReactModel } from './react-model';
import type { SelectionStore } from './selection-store';
import type { WorksetsModuleHost } from './index';

export function selectionPanelEntries(window: MainWindow, refs: readonly ItemRef[]) {
  return refs.map((ref) => {
    const item = zoteroItem(ref.itemID, ref.libraryID);
    const state =
      mainItemRowForRef(window, ref) !== undefined ? 'visible' : item ? 'hidden' : 'unavailable';
    let title = '';
    try {
      title = item?.getDisplayTitle?.()?.trim() || item?.getField?.('title')?.trim() || '';
    } catch {
      // Missing metadata must not prevent managing the membership.
    }
    return { ref, title, state } as const;
  });
}

interface Opening extends PanelOpening {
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
  const slot = new MainPanelSlot<Opening>({ window, themeRoot, isCurrent }, 'selection-panel');
  const close = (restoreFocus = true) => {
    slot.close(restoreFocus);
  };

  function model(refs: readonly ItemRef[], selected: number): SelectionPanelReactModel {
    const locale = language();
    return {
      language: locale,
      entries: selectionPanelEntries(window, refs).map(({ title, state, ref }) => ({
        title: title || t('picker.untitled', locale),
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
    if (!panel.current()) return;
    const active = panel.overlay.ownerDocument.activeElement;
    const ownedFocus = active && panel.overlay.contains(active);
    panel.refs = store.values();
    update(panel, model(panel.refs, panel.model.selected), true);
    if (ownedFocus && panel.current() && (!active.isConnected || active.matches(':disabled'))) {
      (
        panel.view?.getElement('selected') ??
        panel.view?.getElement('refresh') ??
        panel.overlay
      ).focus();
    }
  }

  function footer(panel: Opening, key: 'footer' | 'missing' | 'noReveal' | 'revealFailed' | 'top') {
    update(panel, { ...panel.model, footer: t(`workset.${key}`, panel.model.language) });
  }

  function dispatch(panel: Opening, command: SelectionPanelReactCommand) {
    if (!panel.current()) return;
    if (command === 'close') return close();
    if (command === 'refresh') return refresh(panel);
    if (command === 'reveal') {
      void reveal(panel);
      return;
    }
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
    const existing = slot.active;
    if (existing) return existing.overlay.focus();
    slot.open(
      (frame) => {
        const refs = store.values();
        return { ...frame, refs, model: model(refs, 0) };
      },
      (panel, root) => {
        const view = mountPanel<SelectionPanelReactModel, SelectionPanelReactCommand>(panel, {
          surface: 'selection-panel',
          root,
          model: panel.model,
          dispatch: (command) => dispatch(panel, command),
          loadingText: t('picker.loading', panel.model.language),
          errorText: t('workset.unavailable', panel.model.language),
          onError: (error) => logger.debug(`Selection panel failed: ${String(error)}`),
        });
        if (!panel.current()) return;
        panel.view = view;
        panel.cleanup.add(() => window.clearTimeout(panel.pendingG));
        void view.ready
          .then(() => {
            if (panel.current())
              view.getElement('selected')?.scrollIntoView?.({ block: 'nearest' });
          })
          .catch(() => {});
        panel.overlay.focus();
      },
    );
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
    const panel = slot.active;
    if (!panel) return;
    const target = event.target as Element | null;
    if (event.key === 'Tab') {
      let first: HTMLButtonElement | undefined;
      let last: HTMLButtonElement | undefined;
      let active = false;
      const buttons = panel.overlay.querySelectorAll<HTMLButtonElement>('button:not(:disabled)');
      for (let i = 0; i < buttons.length; i++) {
        const button = buttons[i]!;
        if (button.tabIndex < 0) continue;
        first ??= button;
        last = button;
        active ||= button === target;
      }
      if (!active || target === (event.shiftKey ? first : last)) {
        event.preventDefault();
        ((event.shiftKey ? last : first) ?? panel.overlay).focus();
      }
      event.stopPropagation();
      return;
    }
    if (
      (event.key === 'Enter' || event.key === ' ') &&
      target?.closest?.('[data-neo-selection-action]')
    )
      return;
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
    let command: SelectionPanelReactCommand | undefined;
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
    if (command) {
      dispatch(panel, command);
      if (typeof command === 'object' && target?.closest?.('.selection-row')) {
        panel.view?.getElement('selected')?.focus();
      }
    } else if (key === 'r') refresh(panel);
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
      return !!slot.active;
    },
    open,
    close,
    handleKey,
  };
}
