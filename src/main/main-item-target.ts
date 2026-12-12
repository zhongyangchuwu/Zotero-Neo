import type { MainWindow } from '../core/contracts';
import type { ItemTargetSet } from '../core/item-target';
import { normalizeTopLevelItemTargets } from '../platform/zotero-items';
import { visibleMainSelectionCount } from '../toolkit/main';
import {
  resolveMainEffectiveTargets,
  type MainCurrentTarget,
  type MainSelectionSource,
} from './action-targets';

export const MAIN_ITEM_TARGET = Object.freeze({
  resolve(
    window: MainWindow,
    selection: Pick<MainSelectionSource, 'values'> | null,
    currentTarget?: MainCurrentTarget | null,
  ): ItemTargetSet<'main'> {
    const resolved = resolveMainEffectiveTargets(window, selection, currentTarget);
    const { items, missing } = normalizeTopLevelItemTargets(resolved.items, resolved.missing);
    const visible = visibleMainSelectionCount(
      window,
      items.map((item) => ({ libraryID: item.libraryID, itemID: item.id })),
    );
    return {
      source: 'main',
      items,
      total: resolved.total,
      missing,
      presentation: {
        origin: resolved.source,
        outsideCurrentList: Math.max(0, items.length - visible),
      },
    };
  },
});
