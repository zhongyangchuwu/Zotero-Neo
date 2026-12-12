import { WORKSETS_SELECT_ACTIONS } from '../../core/actions';
import type { Cleanup } from '../../core/cleanup';
import type { MainWindow } from '../../core/contracts';
import type { Logger } from '../../core/logging';
import type { ItemRef } from '../../core/item-ref';
import type { ModuleHost } from '../../core/module-host';
import type { AppLanguage } from '../../i18n';
import type { MainCurrentTarget, MainSelectionSource } from '../../main/action-targets';
import type { MainItemDecorationProjection } from '../../main/item-state-decoration';
import type { InteractionAppearanceSource } from '../../main/interaction-appearance';
import type { NavigationExecution } from '../../core/navigation';
import { createItemSelect } from './item-select';
import { createSelectionPanel } from './selection-panel';
import { SelectionStore } from './selection-store';

export interface WorksetsModuleHost {
  readonly window: MainWindow;
  readonly logger: Logger;
  readonly language: () => AppLanguage;
  readonly appearance: InteractionAppearanceSource;
  readonly themeRoot: (root: HTMLElement) => Cleanup;
  readonly refreshItemDecorations: () => void;
  readonly prepareSelectionPanel: () => void;
  readonly revealItem: (itemID: number, isCurrent: () => boolean) => NavigationExecution | null;
}

type VisualAction = (typeof WORKSETS_SELECT_ACTIONS)[number];
const motions = {
  mainSelectDown: 1,
  mainSelectUp: -1,
  mainSelectFirst: 'first',
  mainSelectLast: 'last',
} as const;

export interface WorksetsModule {
  readonly selection: MainSelectionSource;
  readonly marks: MainItemDecorationProjection;
  readonly isVisual: boolean;
  readonly isPanelOpen: boolean;
  currentTarget(): MainCurrentTarget | null;
  refresh(): void;
  setStatusVisible(visible: boolean): void;
  captureVisualCancel(): Cleanup | undefined;
  leave(): void;
  closePanel(): void;
  handlePanelKey(event: KeyboardEvent): void;
  manageSelection(): boolean;
  toggleCurrentTarget(shouldDebounce: boolean): boolean;
  clearSelection(): boolean;
  enter(): boolean;
  executeVisual(action: VisualAction, count: number, shouldDebounce?: boolean): boolean;
  cancel(): boolean;
}

/** Owns one Main window's workset, Visual interaction and inspector lifetime. */
export function createWorksetsModule(host: ModuleHost, ports: WorksetsModuleHost): WorksetsModule {
  return host.activate('worksets', (scope) => {
    const store = new SelectionStore();
    scope.add(ports.refreshItemDecorations);
    scope.add(() => store.clear());
    const visual = createItemSelect(scope, ports, store);
    const panel = createSelectionPanel(ports, store, () => scope.isCurrent());
    scope.add(() => panel.close(false));
    const selection: MainSelectionSource = Object.freeze({
      get size() {
        return scope.isCurrent() ? store.size : 0;
      },
      values: () => (scope.isCurrent() ? store.values() : []),
      removeCaptured: (refs: readonly ItemRef[]) => scope.isCurrent() && store.removeCaptured(refs),
    });
    const marks: MainItemDecorationProjection = Object.freeze({
      has: (ref: ItemRef) => scope.isCurrent() && store.has(ref),
      visualRange: () => (scope.isCurrent() ? visual.visualRange() : undefined),
    });
    const manageSelection = scope.bind<void>('main-normal', 'manageSelection', () => {
      visual.cancel();
      ports.prepareSelectionPanel();
      if (scope.isCurrent()) panel.open();
    });
    const toggleCurrentTarget = scope.bind(
      'main-normal',
      'mainToggleSelection',
      visual.toggleCurrentTarget,
    );
    const clearSelection = scope.bind<void>(
      'main-normal',
      'mainClearSelection',
      visual.clearSelection,
    );
    const enter = scope.bind<void>('main-normal', 'mainEnterSelect', visual.enter);
    const executeVisual = scope.bindGroup(
      [['main-select', WORKSETS_SELECT_ACTIONS]],
      (action: VisualAction, count: number, shouldDebounce?: boolean) => {
        switch (action) {
          case 'mainSelectSwapEnds':
            return visual.swapEnds();
          case 'mainSelectFinish':
            visual.finish();
            return;
          case 'mainSelectCancel':
            return visual.cancel();
          default:
            return visual.extend(motions[action], count, shouldDebounce);
        }
      },
    );
    return {
      selection,
      marks,
      get isVisual() {
        return scope.isCurrent() && visual.isVisual;
      },
      get isPanelOpen() {
        return scope.isCurrent() && panel.isOpen;
      },
      captureVisualCancel: visual.captureCancel,
      currentTarget: () => (scope.isCurrent() ? visual.currentTarget() : null),
      refresh: () => {
        if (scope.isCurrent()) visual.refresh();
      },
      setStatusVisible: visual.setStatusVisible,
      leave: () => {
        if (scope.isCurrent()) visual.leave();
      },
      closePanel: () => panel.close(),
      handlePanelKey: panel.handleKey,
      manageSelection,
      toggleCurrentTarget,
      clearSelection,
      enter,
      executeVisual,
      cancel: () => executeVisual('mainSelectCancel', 0),
    };
  });
}
