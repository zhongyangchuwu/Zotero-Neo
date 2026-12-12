import type { MainWindow } from '../core/contracts';
import { currentMainItemCursorRef, mainSelectedItemRefs } from '../toolkit/main';
import { zoteroItem } from '../platform/zotero-items';
import type { ItemRef } from '../core/item-ref';

export interface MainSelectionSource {
  readonly size: number;
  values(): readonly ItemRef[];
  removeCaptured(refs: readonly ItemRef[]): boolean;
}

export interface MainResolvedTargets {
  readonly refs: readonly ItemRef[];
  readonly items: readonly Zotero.Item[];
  readonly total: number;
  readonly missing: number;
  readonly source: 'selection' | MainCurrentTarget['source'];
}

export interface MainCurrentTarget {
  readonly refs: readonly ItemRef[];
  readonly source: 'visual' | 'native-selection' | 'cursor';
}

/** Cursor and Visual use the same one-based count and clamped row boundaries. */
export function nextMainRow(
  current: number,
  rowCount: number,
  direction: 1 | -1 | 'first' | 'last',
  count: number,
): number {
  const last = Math.max(0, rowCount - 1);
  if (direction === 'first') return 0;
  if (direction === 'last') return count > 0 ? Math.min(count - 1, last) : last;
  return Math.max(0, Math.min(last, current + direction * Math.max(1, count)));
}

export function mainCursorItem(window: MainWindow): Zotero.Item | undefined {
  const ref = currentMainItemCursorRef(window);
  return ref ? zoteroItem(ref.itemID, ref.libraryID) : undefined;
}

export function resolveMainCurrentTarget(
  window: MainWindow,
  visualRefs?: readonly ItemRef[],
): MainCurrentTarget | null {
  // An active Visual range that lost its rows must never fall through to the native cursor.
  if (visualRefs) return { refs: visualRefs, source: 'visual' };
  const native = mainSelectedItemRefs(window);
  if (native.length > 1) return { refs: native, source: 'native-selection' };
  const cursor = currentMainItemCursorRef(window);
  if (cursor) return { refs: [cursor], source: 'cursor' };
  if (native.length === 1) return { refs: native, source: 'cursor' };
  return null;
}

export function resolveMainEffectiveTargets(
  window: MainWindow,
  selection: Pick<MainSelectionSource, 'values'> | null,
  currentTarget?: MainCurrentTarget | null,
): MainResolvedTargets {
  const explicit = selection?.values() ?? [];
  const transient = explicit.length ? null : (currentTarget ?? resolveMainCurrentTarget(window));
  const refs = explicit.length ? explicit : (transient?.refs ?? []);
  const items: Zotero.Item[] = [];
  for (const ref of refs) {
    const item = zoteroItem(ref.itemID, ref.libraryID);
    if (item) items.push(item);
  }
  return {
    refs,
    items,
    total: refs.length,
    missing: refs.length - items.length,
    source: explicit.length ? 'selection' : (transient?.source ?? 'cursor'),
  };
}
