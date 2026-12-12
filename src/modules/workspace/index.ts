import type { Cleanup } from '../../core/cleanup';
import type { MainWindow } from '../../core/contracts';
import type { ItemTargetSet } from '../../core/item-target';
import type { Logger } from '../../core/logging';
import type { ModuleScope } from '../../core/module-host';
import { t } from '../../i18n';
import type { KeyGuideLanguage } from '../../core/key-guide';
import type { PickerOpenOptions } from '../../main/picker/types';
import type { NavigationResult, NavigationSurface } from '../../core/navigation';
import { createTabsProvider } from './tabs-provider';

export interface WorkspaceModuleHost {
  readonly window: MainWindow;
  readonly logger: Logger;
  readonly language: () => KeyGuideLanguage;
  status(message: string, milliseconds?: number): void;
  choose(options: PickerOpenOptions): Cleanup | null;
  selectTab(id: string): boolean;
  cycleTab(direction: -1 | 1): boolean;
  closeTab(): void;
  navigate(
    action: 'switchTab' | 'previousTab' | 'nextTab',
    surface: NavigationSurface,
    move: () => boolean,
    isCurrent: () => boolean,
  ): void;
  selectInLibrary(itemID: number, isCurrent: () => boolean): Promise<NavigationResult> | null;
}

export interface WorkspaceModule {
  switchTab(surface: NavigationSurface): boolean;
  closeTab(surface: NavigationSurface): boolean;
  cycleTab(direction: -1 | 1, surface: NavigationSurface): boolean;
  showInLibrary(targets: ItemTargetSet<'reader'>): boolean;
}

/** Owns tab and Show in Library workflows within one Main window lifetime. */
export function createWorkspaceModule(
  scope: ModuleScope,
  ports: WorkspaceModuleHost,
): WorkspaceModule {
  const run = scope.latest();
  const contexts = ['main-normal', 'reader-normal'] as const;
  const switchTab = scope.bind<NavigationSurface>(contexts, 'switchTab', (surface) =>
    run((isCurrent, onClose) =>
      ports.choose({
        source: createTabsProvider(ports.window, ports.language()),
        onClose,
        confirm: (candidate) => {
          if (isCurrent())
            ports.navigate(
              'switchTab',
              surface,
              () => ports.selectTab(String(candidate.id)),
              isCurrent,
            );
        },
      }),
    ),
  );
  const closeTab = scope.bind<void>(contexts, 'closeCurrentTab', () =>
    run(() => {
      ports.closeTab();
    }),
  );
  const cycle = (direction: -1 | 1) => {
    const action = direction === -1 ? 'previousTab' : 'nextTab';
    return scope.bind<NavigationSurface>(contexts, action, (surface) =>
      run((current) => {
        ports.navigate(action, surface, () => ports.cycleTab(direction), current);
      }),
    );
  };
  const previous = cycle(-1);
  const next = cycle(1);

  const showInLibrary = scope.bind<ItemTargetSet<'reader'>>(
    'reader-normal',
    'showInLibrary',
    (targets) =>
      run((isCurrent) => {
        const language = ports.language();
        if (targets.missing || targets.total !== 1 || targets.items.length !== 1) {
          ports.status(t('status.showInLibraryUnavailable', language));
          return;
        }
        const failed = (error: unknown) => {
          ports.logger.debug(`show in library failed: ${String(error)}`);
          if (isCurrent()) ports.status(t('status.showInLibraryFailed', language));
        };
        try {
          const pending = ports.selectInLibrary(targets.items[0]!.id, isCurrent);
          if (!pending) {
            if (isCurrent()) ports.status(t('status.showInLibraryHostUnavailable', language));
            return;
          }
          void pending
            .then((result) => {
              if (!isCurrent()) return;
              if (result.kind === 'completed')
                ports.status(t('status.showInLibraryComplete', language));
              else if (result.kind === 'failed') failed(result.error);
            })
            .catch(failed);
        } catch (error) {
          failed(error);
        }
      }),
  );
  return {
    switchTab,
    closeTab: () => closeTab(),
    cycleTab: (direction, surface) => (direction === -1 ? previous : next)(surface),
    showInLibrary,
  };
}
