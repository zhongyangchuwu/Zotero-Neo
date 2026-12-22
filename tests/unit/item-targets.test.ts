import { afterEach, describe, expect, it, vi } from 'vitest';
import { libraryPane } from '../fixtures/library-view';

import type { MainWindow } from '../../src/core/contracts';
import { MAIN_ITEM_TARGET } from '../../src/main/main-item-target';
import { READER_ITEM_TARGET } from '../../src/reader/item-target';
import { SelectionStore } from '../../src/modules/worksets/selection-store';

const originalZotero = Reflect.get(globalThis, 'Zotero');

afterEach(() => {
  if (originalZotero === undefined) Reflect.deleteProperty(globalThis, 'Zotero');
  else Reflect.set(globalThis, 'Zotero', originalZotero);
});

function item(
  id: number,
  options: {
    libraryID?: number;
    parentItemID?: number;
    kind?: 'regular' | 'attachment' | 'note';
  } = {},
): Zotero.Item {
  return {
    id,
    libraryID: options.libraryID ?? 1,
    parentItemID: options.parentItemID,
    isAttachment: () => options.kind === 'attachment',
    isNote: () => options.kind === 'note',
  } as unknown as Zotero.Item;
}

function install(items: readonly Zotero.Item[]): void {
  const byID = new Map(items.map((value) => [value.id, value]));
  vi.stubGlobal('Zotero', {
    Items: {
      get: (id: number) => byID.get(id) ?? false,
      keepTopLevel: (values: Zotero.Item[]) =>
        values.map((value) =>
          value.parentItemID ? (byID.get(value.parentItemID) ?? value) : value,
        ),
    },
  });
}

function session() {
  return { selection: new SelectionStore() };
}

describe('Surface-owned item target resolution', () => {
  it('resolves every workset independently of the active attachment and reads only its normalized rows', () => {
    const parent = item(1);
    const child = item(2, { kind: 'attachment', parentItemID: 1 });
    const group = item(3, { libraryID: 2 });
    install([parent, child, group]);
    const candidates = [parent, child, group];
    const row = vi.fn((id: number) => (id === 1 ? 0 : false));
    const window = {
      ZoteroPane: libraryPane({
        getSelectedItems: () => {
          throw new Error('native selection is not authoritative');
        },
        itemsView: { getRowIndexByID: row, getRow: () => ({ ref: parent }) },
      }),
    } as unknown as MainWindow;
    for (let mask = 1; mask < 8; mask++) {
      const selection = new SelectionStore();
      for (const [index, candidate] of candidates.entries()) {
        if (mask & (1 << index))
          selection.add({ libraryID: candidate.libraryID, itemID: candidate.id });
      }
      const expected = [...(mask & 3 ? [1] : []), ...(mask & 4 ? [3] : [])];
      for (const [itemID, ids] of [
        [2, [1]],
        [3, [3]],
        [99, []],
      ] as const) {
        row.mockClear();
        expect(READER_ITEM_TARGET.resolve({ itemID }).items.map((item) => item.id)).toEqual(ids);
        expect(row).not.toHaveBeenCalled();
        const targets = MAIN_ITEM_TARGET.resolve(window, selection);
        expect(targets.items.map((item) => item.id)).toEqual(expected);
        expect(targets.presentation?.outsideCurrentList).toBe(Number(!!(mask & 4)));
        expect(row.mock.calls.flat()).toEqual(expected);
      }
    }
  });

  it('uses Main EffectiveSelection and normalizes/deduplicates top-level targets', () => {
    const parent = item(1);
    const child = item(2, { parentItemID: 1, kind: 'attachment' });
    const other = item(3);
    install([parent, child, other]);

    const s = session();
    s.selection.add({ libraryID: 1, itemID: child.id });
    s.selection.add({ libraryID: 1, itemID: parent.id });
    s.selection.add({ libraryID: 1, itemID: other.id });
    const window = {
      ZoteroPane: libraryPane({ itemsView: { rowCount: 0, selection: { focused: 0 } } }),
    } as unknown as MainWindow;

    expect(MAIN_ITEM_TARGET.resolve(window, s.selection)).toMatchObject({
      source: 'main',
      items: [{ id: 1 }, { id: 3 }],
      total: 3,
      missing: 0,
      presentation: { origin: 'selection', outsideCurrentList: 2 },
    });
  });

  it('Reader resolves only its active item and never borrows Main Selection', () => {
    const main = item(1);
    const parent = item(2);
    const attachment = item(3, { parentItemID: 2, kind: 'attachment' });
    install([main, parent, attachment]);

    const s = session();
    s.selection.add({ libraryID: 1, itemID: main.id });
    const window = {} as MainWindow;

    expect(READER_ITEM_TARGET.resolve({ itemID: attachment.id })).toMatchObject({
      source: 'reader',
      items: [{ id: parent.id }],
      total: 1,
      missing: 0,
    });
    expect(s.selection.values()).toEqual([{ libraryID: 1, itemID: main.id }]);
    expect(MAIN_ITEM_TARGET.resolve(window, s.selection)).toMatchObject({
      source: 'main',
      items: [{ id: main.id }],
      total: 1,
    });
  });

  it('counts missing and cross-library parents without falling back to a child or another row', () => {
    const foreign = item(3, { libraryID: 2 });
    const child = item(1, { kind: 'note', parentItemID: 3 });
    const orphan = item(2, { kind: 'attachment', parentItemID: 4 });
    install([child, orphan, foreign]);
    const selection = new SelectionStore();
    for (const itemID of [1, 2]) {
      selection.add({ libraryID: 1, itemID });
      expect(READER_ITEM_TARGET.resolve({ itemID })).toMatchObject({ items: [], missing: 1 });
    }
    expect(MAIN_ITEM_TARGET.resolve({} as MainWindow, selection)).toMatchObject({
      items: [],
      total: 2,
      missing: 2,
    });
  });

  it('keeps an explicit parent in selection order and rejects substituted IDs even within a library', () => {
    const parent = item(1);
    const child = item(2, { kind: 'attachment', parentItemID: 1 });
    const other = item(3);
    install([parent, child, other]);
    const selection = new SelectionStore();
    for (const itemID of [2, 3, 1]) selection.add({ libraryID: 1, itemID });
    expect(MAIN_ITEM_TARGET.resolve({} as MainWindow, selection).items).toEqual([other, parent]);
    Reflect.set(Zotero.Items, 'get', () => other);
    expect(READER_ITEM_TARGET.resolve({ itemID: 2 })).toMatchObject({ items: [], missing: 1 });
    expect(MAIN_ITEM_TARGET.resolve({} as MainWindow, selection)).toMatchObject({
      items: [other],
      total: 3,
      missing: 2,
    });
  });

  it('reports a missing contextual Reader item without falling back to Main', () => {
    const main = item(1);
    install([main]);
    const s = session();
    s.selection.add({ libraryID: 1, itemID: main.id });

    expect(READER_ITEM_TARGET.resolve({ itemID: 99 })).toMatchObject({
      source: 'reader',
      items: [],
      total: 1,
      missing: 1,
    });
    expect(s.selection.values()).toEqual([{ libraryID: 1, itemID: main.id }]);
  });
});
