import { afterEach, describe, expect, it, vi } from 'vitest';
import { libraryPane } from '../fixtures/library-view';

import type { MainWindow } from '../../src/core/contracts';
import {
  resolveMainCurrentTarget,
  resolveMainEffectiveTargets,
} from '../../src/main/action-targets';
import { SelectionStore } from '../../src/modules/worksets/selection-store';

const originalZotero = Reflect.get(globalThis, 'Zotero');

afterEach(() => {
  if (originalZotero === undefined) Reflect.deleteProperty(globalThis, 'Zotero');
  else Reflect.set(globalThis, 'Zotero', originalZotero);
});

function item(id: number, libraryID = 1): Zotero.Item {
  return { id, libraryID } as Zotero.Item;
}

function harness(
  visible: readonly Zotero.Item[],
  focused = 0,
  nativeSelected: readonly number[] = [focused],
) {
  const byID = new Map(visible.map((value) => [value.id, value]));
  const all = new Map(byID);
  vi.stubGlobal('Zotero', {
    Items: { get: (id: number) => all.get(id) ?? false },
  });

  const rows = visible.map((ref) => ({ isObjectRow: true, ref }));
  const window = {
    ZoteroPane: libraryPane({
      getSelectedItems: () =>
        nativeSelected.flatMap((index) => (visible[index] ? [visible[index]!] : [])),
      itemsView: {
        rowCount: rows.length,
        selection: { focused },
        getRow: (index: number) => rows[index],
        getRowIndexByID: (id: number) => {
          const index = rows.findIndex((row) => row.ref.id === id);
          return index < 0 ? false : index;
        },
      },
    }),
  } as unknown as MainWindow;
  const selection = new SelectionStore();

  return {
    window,
    selection,
    install: (...items: Zotero.Item[]) => {
      for (const value of items) all.set(value.id, value);
    },
  };
}

describe('Main action targets', () => {
  it('derives CurrentTarget from live host state without a Neo cursor cache', () => {
    const first = item(10);
    const second = item(11);
    const h = harness([first, second], 0, [0]);

    expect(resolveMainCurrentTarget(h.window)).toEqual({
      source: 'cursor',
      refs: [{ libraryID: 1, itemID: first.id }],
    });

    const itemsView = (
      h.window as unknown as {
        ZoteroPane: { itemsView: { selection: { focused: number } } };
      }
    ).ZoteroPane.itemsView;
    itemsView.selection.focused = 1;

    expect(resolveMainCurrentTarget(h.window)).toEqual({
      source: 'cursor',
      refs: [{ libraryID: 1, itemID: second.id }],
    });
  });

  it('treats one native-selected item as the Cursor projection when no cursor is available', () => {
    const first = item(10);
    const second = item(11);
    const h = harness([first, second], -1, [1]);

    expect(resolveMainCurrentTarget(h.window)).toEqual({
      source: 'cursor',
      refs: [{ libraryID: 1, itemID: second.id }],
    });
  });

  it('treats native multi-selection as CurrentTarget ahead of the host cursor', () => {
    const first = item(10);
    const second = item(11);
    const third = item(12);
    const h = harness([first, second, third], 1, [0, 2]);

    expect(resolveMainCurrentTarget(h.window)).toEqual({
      source: 'native-selection',
      refs: [
        { libraryID: 1, itemID: first.id },
        { libraryID: 1, itemID: third.id },
      ],
    });
  });

  it('lets an explicit Visual target override host native selection and cursor', () => {
    const first = item(10);
    const second = item(11);
    const third = item(12);
    const h = harness([first, second, third], 0, [0, 1]);
    const visual = [
      { libraryID: 1, itemID: second.id },
      { libraryID: 1, itemID: third.id },
    ];

    expect(resolveMainCurrentTarget(h.window, visual)).toEqual({
      source: 'visual',
      refs: visual,
    });
    expect(resolveMainCurrentTarget(h.window, [])).toEqual({ source: 'visual', refs: [] });
  });

  it('falls back to Cursor when the explicit Selection is empty', () => {
    const first = item(10);
    const second = item(11);
    const h = harness([first, second], 1);

    expect(resolveMainEffectiveTargets(h.window, h.selection)).toMatchObject({
      source: 'cursor',
      refs: [{ libraryID: 1, itemID: 11 }],
      items: [second],
      total: 1,
      missing: 0,
    });
  });

  it('uses the ordinary live target when worksets are absent', () => {
    const first = item(10);
    const second = item(11);
    const h = harness([first, second], 1, [0, 1]);
    expect(resolveMainEffectiveTargets(h.window, null, null)).toMatchObject({
      source: 'native-selection',
      items: [first, second],
      total: 2,
    });
  });

  it('uses native multi-selection as CurrentTarget when persistent Selection is empty', () => {
    const first = item(10);
    const second = item(11);
    const third = item(12);
    const h = harness([first, second, third], 1, [0, 1, 2]);

    expect(resolveMainEffectiveTargets(h.window, h.selection)).toMatchObject({
      source: 'native-selection',
      refs: [
        { libraryID: 1, itemID: 10 },
        { libraryID: 1, itemID: 11 },
        { libraryID: 1, itemID: 12 },
      ],
      items: [first, second, third],
      total: 3,
      missing: 0,
    });
  });

  it('accepts an explicit Visual CurrentTarget but keeps persistent Selection authoritative', () => {
    const first = item(10);
    const second = item(11);
    const third = item(12);
    const h = harness([first, second, third], 0);
    const visual = {
      source: 'visual' as const,
      refs: [
        { libraryID: 1, itemID: second.id },
        { libraryID: 1, itemID: third.id },
      ],
    };

    expect(resolveMainEffectiveTargets(h.window, h.selection, visual)).toMatchObject({
      source: 'visual',
      items: [second, third],
      total: 2,
    });

    h.selection.add({ libraryID: 1, itemID: first.id });
    expect(resolveMainEffectiveTargets(h.window, h.selection, visual)).toMatchObject({
      source: 'selection',
      items: [first],
      total: 1,
    });
  });

  it('uses the explicit Selection even when Cursor is elsewhere', () => {
    const first = item(10);
    const cursor = item(11);
    const hidden = item(12);
    const h = harness([first, cursor], 1);
    h.install(hidden);
    h.selection.add({ libraryID: 1, itemID: first.id });
    h.selection.add({ libraryID: 1, itemID: hidden.id });

    expect(resolveMainEffectiveTargets(h.window, h.selection)).toMatchObject({
      source: 'selection',
      items: [first, hidden],
      total: 2,
      missing: 0,
    });
  });

  it('reports stale identities without resolving an item from the wrong library', () => {
    const visible = item(10, 1);
    const h = harness([visible]);
    h.selection.add({ libraryID: 2, itemID: 10 });
    h.selection.add({ libraryID: 1, itemID: 99 });

    expect(resolveMainEffectiveTargets(h.window, h.selection)).toMatchObject({
      source: 'selection',
      items: [],
      total: 2,
      missing: 2,
    });
  });
});
