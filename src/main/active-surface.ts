import type { MainWindow } from '../core/contracts';
import { mainContextNoteFocused, selectedMainTabID, selectedMainTabType } from '../toolkit/main';

type ActiveSurface =
  | { readonly kind: 'main' }
  | { readonly kind: 'note' }
  | { readonly kind: 'reader'; readonly tabID: string };

/**
 * Derives the currently active Neo Surface from Zotero-owned focus/tab state.
 * No mutable current-surface state is stored by Neo.
 */
export function resolveActiveSurface(window: MainWindow): ActiveSurface {
  if (mainContextNoteFocused(window)) return { kind: 'note' };

  const type = selectedMainTabType(window);
  if (type?.startsWith('note')) return { kind: 'note' };
  if (type?.startsWith('reader')) {
    const tabID = selectedMainTabID(window);
    if (tabID) return { kind: 'reader', tabID };
  }

  return { kind: 'main' };
}
