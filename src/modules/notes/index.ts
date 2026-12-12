import type { MainWindow } from '../../core/contracts';
import type { Cleanup } from '../../core/cleanup';
import type { Logger } from '../../core/logging';
import type { ModuleScope } from '../../core/module-host';
import type { AppLanguage } from '../../i18n';
import type { PickerOpenOptions } from '../../main/picker/types';
import type { NavigationResult, NavigationSurface } from '../../core/navigation';
import { openMainNote } from '../../toolkit/main';
import { createNotesProvider } from './provider';

export { createNotesProvider } from './provider';
export type { NotesProviderContext } from './provider';

interface NotesModuleHost {
  readonly window: MainWindow;
  readonly logger: Logger;
  readonly language: () => AppLanguage;
  choose(options: PickerOpenOptions): Cleanup | null;
  selectNote(
    itemID: number,
    surface: NavigationSurface,
    isCurrent: () => boolean,
    afterSelection: () => Promise<void>,
  ): Promise<NavigationResult>;
}

export interface NotesModule {
  findNotes(baseItem: Zotero.Item | null, surface: NavigationSurface): void;
}

/** Owns the Note picker and opens notes through Main's shared navigation history. */
export function createNotesModule(scope: ModuleScope, ports: NotesModuleHost): NotesModule {
  const choose = scope.latest();
  const bindFind = (surface: NavigationSurface) =>
    scope.bind<Zotero.Item | null>(`${surface}-normal`, 'findNotes', (baseItem) => {
      choose((isCurrent, onClose) =>
        ports.choose({
          source: createNotesProvider(ports.window, ports.logger, {
            baseItem,
            language: ports.language(),
          }),
          onClose,
          confirm: async (candidate, openInWindow) => {
            if (!isCurrent()) return;
            const id = Number(candidate.id);
            const result = await ports.selectNote(id, surface, isCurrent, async () => {
              if (isCurrent()) await openMainNote(ports.window, id, openInWindow);
            });
            if (result.kind === 'failed') throw result.error;
            if (result.kind === 'unavailable') throw new Error('Library selection is unavailable');
          },
        }),
      );
    });
  const find = { main: bindFind('main'), reader: bindFind('reader') };
  return {
    findNotes: (baseItem, surface) => find[surface](baseItem),
  };
}
