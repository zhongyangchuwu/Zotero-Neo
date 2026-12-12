import type { ItemTargetSet } from '../core/item-target';
import { normalizeTopLevelItemTargets, zoteroItem } from '../platform/zotero-items';

export const READER_ITEM_TARGET = Object.freeze({
  resolve(reader: { readonly itemID?: number } | null): ItemTargetSet<'reader'> {
    const itemID = reader?.itemID;
    if (!itemID) return { source: 'reader', items: [], total: 0, missing: 0 };
    const item = zoteroItem(itemID);
    return {
      source: 'reader',
      ...normalizeTopLevelItemTargets(item ? [item] : [], item ? 0 : 1),
      total: 1,
    };
  },
});
