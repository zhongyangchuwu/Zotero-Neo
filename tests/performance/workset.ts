import { strict as assert } from 'node:assert';
import type { MainWindow } from '../../src/core/contracts';
import { LibraryNavigation } from '../../src/modules/library/navigation';
import { SelectionStore } from '../../src/modules/worksets/selection-store';
import { visibleMainSelectionCount } from '../../src/toolkit/main';
import type { Measure } from './measure';
import { libraryPane } from '../fixtures/library-view';

// Exercise the confirmed operation through the actual target resolver and transaction port.
// Reproduce the visibility projection of the status badge without charging React or disk latency.
export async function workset(measure: Measure) {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'Zotero');
  const rows = Array.from({ length: 1024 }, (_, index) => ({
    isObjectRow: true,
    ref: { id: index + 1, libraryID: 1 },
  }));
  const refs = rows.map(({ ref }) => ({ libraryID: 1, itemID: ref.id }));
  let visibleReads = 0,
    notifications = 0,
    submitted = 0;
  const activeElement = { id: 'item-tree-row-0' };
  const root = { contains: (node: unknown) => node === activeElement };
  const window = {
    confirm: () => true,
    document: { activeElement, getElementById: () => null, querySelector: () => null },
    ZoteroPane: libraryPane({
      getSelectedItems: () => [rows[0]!.ref],
      itemsView: {
        tree: root,
        domEl: root,
        rowCount: rows.length,
        selection: { focused: 0 },
        getRow: (index: number) => rows[index],
        getRowIndexByID: (id: number) => {
          visibleReads++;
          return id - 1;
        },
      },
    }),
  } as unknown as MainWindow;
  const navigation = new LibraryNavigation({
    window,
    logger: { debug() {}, diagnostic() {} },
    status() {},
    panel: () => 'items',
    focusPanel: () => true,
    isCurrent: () => true,
  });
  Object.defineProperty(globalThis, 'Zotero', {
    configurable: true,
    value: {
      Items: {
        get: (id: number) => rows[id - 1]?.ref,
        trashTx: async (ids: number[]) => {
          submitted++;
          assert.deepEqual(
            ids,
            rows.map(({ ref }) => ref.id),
          );
        },
      },
    },
  });
  try {
    await measure('library/trash-workset-1024', async () => {
      const selection = new SelectionStore();
      selection.toggleTarget(refs);
      visibleReads = notifications = submitted = 0;
      let visible = rows.length;
      const detach = selection.observe(() => {
        notifications++;
        visible = visibleMainSelectionCount(window, selection.values());
      });
      const done = await navigation.trashSelectedItems(selection);
      detach();
      assert(done && selection.empty && visible === 0 && submitted === 1);
      return rows.length;
    });
    return { notifications, visibleReads };
  } finally {
    if (original) Object.defineProperty(globalThis, 'Zotero', original);
    else Reflect.deleteProperty(globalThis, 'Zotero');
  }
}
