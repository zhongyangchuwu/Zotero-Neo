import { describe, expect, it, vi } from 'vitest';
import { libraryPane } from '../fixtures/library-view';
import type { MainWindow } from '../../src/core/contracts';
import { nextMainRow, resolveMainEffectiveTargets } from '../../src/main/action-targets';
import { ModuleHost } from '../../src/core/module-host';
import { createItemSelect } from '../../src/modules/worksets/item-select';
import { SelectionStore } from '../../src/modules/worksets/selection-store';
import {
  resolveInteractionAppearance,
  type InteractionAppearanceSource,
} from '../../src/main/interaction-appearance';
import type { PreferenceReader } from '../../src/core/preferences';
import type { MainStatusReactModel } from '../../src/modules/worksets/status-react-model';
import type { NativeReactViewOptions } from '../../src/platform/native-ui-contracts';

vi.mock('../../src/platform/native-ui', () => ({
  mountNativeReactView(options: NativeReactViewOptions<MainStatusReactModel, never>) {
    const update = (model: MainStatusReactModel) => Reflect.set(options.root, 'statusModel', model);
    update(options.model);
    return { update, getElement: () => null, dispose: () => {}, ready: Promise.resolve() };
  },
}));

function badgeStatus(badge: HTMLElement): MainStatusReactModel['status'] {
  return (Reflect.get(badge, 'statusModel') as MainStatusReactModel).status;
}

const logger = { debug: vi.fn(), diagnostic: vi.fn() };

function appearanceSource(
  values: Readonly<Record<string, string>> = {},
): InteractionAppearanceSource {
  const preferences = {
    get: ((key: string, fallback: boolean | number | string) =>
      values[key] ?? fallback) as PreferenceReader['get'],
  };
  return {
    appearance: resolveInteractionAppearance(preferences, 'light'),
    observe: () => () => {},
  };
}

function item(id: number): Zotero.Item {
  return { id, libraryID: 1 } as Zotero.Item;
}

function harness(focusedRow = 0, initialSelected: readonly number[] = [focusedRow]) {
  const rows = [item(10), item(11), item(12), item(13), item(14)].map((ref) => ({
    isObjectRow: true,
    ref,
  }));
  let focused = focusedRow;
  let pivot = focusedRow;
  let selected = new Set<number>(initialSelected);
  const active = { id: `item-tree-row-${focusedRow}` } as unknown as Element;
  const root = { contains: (node: unknown) => node === active } as HTMLElement;
  const badgeChildren: Array<{ textContent?: string | null; className?: string }> = [];
  const badge = {
    id: '',
    isConnected: false,
    style: { cssText: '', display: '' },
    textContent: '',
    replaceChildren: vi.fn(() => {
      badgeChildren.length = 0;
      badge.textContent = '';
    }),
    append: vi.fn((child: { textContent?: string | null; className?: string }) => {
      badgeChildren.push(child);
      badge.textContent = badgeChildren.map((entry) => entry.textContent ?? '').join('');
    }),
    remove: vi.fn((): void => {
      Reflect.set(badge, 'isConnected', false);
    }),
  } as unknown as HTMLElement;
  const style = {
    id: '',
    textContent: '',
    remove: vi.fn(),
  } as unknown as HTMLStyleElement;

  const select = vi.fn((index: number) => {
    pivot = index;
    focused = index;
    selected = new Set([index]);
  });
  const shiftSelect = vi.fn((index: number) => {
    focused = index;
    const first = Math.min(pivot, index);
    const last = Math.max(pivot, index);
    selected = new Set(Array.from({ length: last - first + 1 }, (_, offset) => first + offset));
  });
  const toggleSelect = vi.fn((index: number) => {
    focused = index;
    if (selected.has(index)) selected.delete(index);
    else selected.add(index);
  });
  const clearSelection = vi.fn(() => {
    selected.clear();
  });
  const onSelection = vi.fn(
    (index: number, _shiftSelect: boolean, toggleSelection: boolean, moveFocused: boolean) => {
      if (toggleSelection) toggleSelect(index);
      if (moveFocused) focused = index;
    },
  );

  const selection = {
    get pivot() {
      return pivot;
    },
    get focused() {
      return focused;
    },
    get count() {
      return selected.size;
    },
    get selected() {
      return selected;
    },
    select,
    shiftSelect,
    toggleSelect,
    clearSelection,
  };
  const view = {
    domEl: root,
    tree: { _onSelection: onSelection },
    rowCount: rows.length,
    selection,
    getRow: (index: number) => rows[index],
    getRowIndexByID: (id: number) => {
      const index = rows.findIndex((row) => row.ref.id === id);
      return index < 0 ? false : index;
    },
    ensureRowIsVisible: vi.fn(),
  };
  const document = {
    activeElement: active,
    getElementById: () => null,
    querySelector: () => null,
    createElementNS: (_namespace: string, tag: string) =>
      tag === 'style'
        ? style
        : tag === 'div'
          ? badge
          : ({
              className: '',
              textContent: '',
              style: { color: '' },
            } as unknown as HTMLElement),
    body: {
      append: vi.fn((node: HTMLElement) => {
        if (node === badge) Reflect.set(badge, 'isConnected', true);
      }),
    },
    documentElement: {
      append: vi.fn((node: HTMLElement) => {
        if (node === badge) Reflect.set(badge, 'isConnected', true);
      }),
    },
  } as unknown as Document;
  const window = {
    document,
    ZoteroPane: libraryPane({
      itemsView: view,
      getSelectedItems: () =>
        [...selected].flatMap((index) => (rows[index]?.ref ? [rows[index]!.ref] : [])),
    }),
    setTimeout: vi.fn(() => 1),
    clearTimeout: vi.fn(),
  } as unknown as MainWindow;

  return {
    window,
    rows,
    selection,
    badge,
    badgeChildren,
    selectedRows: () => [...selected].sort((left, right) => left - right),
    focusedRow: () => focused,
  };
}

function selectedIDs(store: SelectionStore): number[] {
  return store
    .values()
    .map((ref) => ref.itemID)
    .sort((left, right) => left - right);
}

const themeRoot = () => () => {};
function attach(
  host: ReturnType<typeof harness>,
  store: SelectionStore,
  appearance = appearanceSource(),
  current = () => true,
) {
  const owner = new ModuleHost(logger, current);
  const feature = owner.activate('worksets', (scope) =>
    createItemSelect(
      scope,
      {
        window: host.window,
        logger,
        themeRoot,
        language: () => 'en',
        refreshItemDecorations: () => {},
        appearance,
      },
      store,
    ),
  );
  return Object.assign(feature, { dispose: () => owner.dispose() });
}

describe('Main Selection retirement ownership', () => {
  it('hides the library badge in Reader, including during refresh, without discarding the work set', () => {
    const host = harness();
    const store = new SelectionStore();
    const feature = attach(host, store);
    feature.toggleCurrentTarget();
    feature.setStatusVisible(false);
    feature.refresh();
    expect(host.badge.hidden).toBe(true);
    feature.setStatusVisible(true);
    expect(host.badge.hidden).toBe(false);
    expect(badgeStatus(host.badge)).toEqual({ kind: 'selection', total: 1, visible: 1 });
    expect(selectedIDs(store)).toEqual([10]);
    feature.dispose();
  });

  it('keeps persistent Selection visible when an older transient status timer is delivered', () => {
    const host = harness();
    const store = new SelectionStore();
    store.add({ libraryID: 1, itemID: 10 });
    const feature = attach(host, store);
    feature.clearSelection();
    const timer = vi
      .mocked(host.window.setTimeout)
      .mock.calls.find((args) => args[1] === 1200)?.[0];
    if (typeof timer !== 'function') throw new Error('Transient status timer was not scheduled');
    store.add({ libraryID: 1, itemID: 11 });
    timer();
    expect(host.badge.isConnected).toBe(true);
    feature.dispose();
  });

  it('keeps a replacement Selection badge unchanged after failed old observer cleanup', () => {
    const host = harness();
    const oldSelection = new SelectionStore();
    oldSelection.add({ libraryID: 1, itemID: 10 });
    const observe = oldSelection.observe.bind(oldSelection);
    const failure = new Error('old Selection observer cleanup failed');
    vi.spyOn(oldSelection, 'observe').mockImplementation((listener) => {
      observe(listener);
      return () => {
        throw failure;
      };
    });
    const appearanceCallbacks: Array<Parameters<InteractionAppearanceSource['observe']>[0]> = [];
    const appearance: InteractionAppearanceSource = {
      ...appearanceSource(),
      observe: (listener) => {
        appearanceCallbacks.push(listener);
        return () => {};
      },
    };
    const feature = attach(host, oldSelection, appearance);
    feature.refresh();
    let observed: unknown;
    try {
      feature.dispose();
    } catch (error) {
      observed = error;
    }
    expect(observed).toBe(failure);
    const selection = new SelectionStore();
    selection.add({ libraryID: 1, itemID: 12 });
    const replacement = attach(host, selection);
    replacement.refresh();
    const status = badgeStatus(host.badge);
    oldSelection.add({ libraryID: 1, itemID: 11 });
    for (const callback of appearanceCallbacks) callback(appearance.appearance);
    expect(badgeStatus(host.badge)).toBe(status);
    expect(host.badge.isConnected).toBe(true);
    replacement.dispose();
  });
});

describe('Main Visual Selection', () => {
  it('computes clamped Vim-style range targets', () => {
    expect(nextMainRow(3, 10, 1, 4)).toBe(7);
    expect(nextMainRow(3, 10, -1, 9)).toBe(0);
    expect(nextMainRow(3, 10, 'first', 0)).toBe(0);
    expect(nextMainRow(3, 10, 'last', 0)).toBe(9);
    expect(nextMainRow(3, 10, 'last', 5)).toBe(4);
  });

  it('does not toggle the item workset when the collection tree owns focus', () => {
    const host = harness(1);
    const collectionActive = { id: 'collection-tree-row-0' } as unknown as Element;
    const collectionRoot = {
      contains: (node: unknown) => node === collectionActive,
    } as HTMLElement;
    Reflect.set(host.window.document, 'activeElement', collectionActive);
    Reflect.set(host.window.ZoteroPane, 'collectionsView', { domEl: collectionRoot });

    const store = new SelectionStore();
    const feature = attach(host, store);

    expect(feature.toggleCurrentTarget()).toBe(false);
    expect(store.empty).toBe(true);
  });

  it('reports Cursor, native multi, and Visual through one CurrentTarget contract', () => {
    const nativeHost = harness(2, [0, 2, 4]);
    const store = new SelectionStore();
    const feature = attach(nativeHost, store);

    expect(feature.currentTarget()).toEqual({
      source: 'native-selection',
      refs: [
        { libraryID: 1, itemID: 10 },
        { libraryID: 1, itemID: 12 },
        { libraryID: 1, itemID: 14 },
      ],
    });

    nativeHost.selection.select(2);
    expect(feature.currentTarget()).toEqual({
      source: 'cursor',
      refs: [{ libraryID: 1, itemID: 12 }],
    });

    expect(feature.enter()).toBe('entered');
    feature.extend(1, 1);
    expect(feature.currentTarget()).toEqual({
      source: 'visual',
      refs: [
        { libraryID: 1, itemID: 12 },
        { libraryID: 1, itemID: 13 },
      ],
    });
  });

  it('does not retarget actions to native selection when a Visual range disappears', () => {
    const host = harness(0);
    const store = new SelectionStore();
    const feature = attach(host, store);

    expect(feature.enter()).toBe('entered');
    host.rows.shift();
    feature.refresh();

    expect(feature.isVisual).toBe(true);
    expect(feature.currentTarget()).toEqual({ source: 'visual', refs: [] });
    expect(resolveMainEffectiveTargets(host.window, store, feature.currentTarget())).toMatchObject({
      source: 'visual',
      refs: [],
      total: 0,
    });
  });

  it.each(['unavailable', 'throws', 'retired'] as const)(
    'publishes no intermediate or rolled-back workset when the native anchor is %s',
    (outcome) => {
      const host = harness(1, [0, 1, 2]);
      const store = new SelectionStore();
      store.add({ libraryID: 1, itemID: 13 });
      const seen: number[][] = [];
      store.observe(() => seen.push(selectedIDs(store)));
      let current = true;
      const feature = attach(host, store, appearanceSource(), () => current);
      if (outcome === 'unavailable') Reflect.deleteProperty(host.selection, 'select');
      else
        host.selection.select.mockImplementationOnce(() => {
          if (outcome === 'throws') throw new Error('host refused');
          current = false;
        });
      const submit = () => feature.toggleCurrentTarget();
      if (outcome === 'throws') expect(submit).toThrow('host refused');
      else expect(submit()).toBe(false);
      expect(selectedIDs(store)).toEqual([13]);
      expect(seen).toEqual([]);
    },
  );

  it.each(['extend', 'swap'] as const)(
    'cannot reinstate Visual after native %s retires it',
    (motion) => {
      const host = harness();
      const store = new SelectionStore();
      const feature = attach(host, store);
      expect(feature.enter()).toBe('entered');
      feature.extend(1, 1);
      host.selection.select.mockImplementationOnce(() => feature.dispose());
      if (motion === 'extend') feature.extend(1, 1);
      else feature.swapEnds();
      expect(feature.isVisual).toBe(false);
      expect(host.badge.isConnected).toBe(false);
      expect(store.empty).toBe(true);
    },
  );

  it('promotes a native multi-selection into persistent Selection with s semantics', () => {
    const host = harness(2, [0, 2, 4]);
    const store = new SelectionStore();
    const feature = attach(host, store);

    expect(feature.toggleCurrentTarget()).toBe(true);
    expect(selectedIDs(store)).toEqual([10, 12, 14]);
    expect(host.selectedRows()).toEqual([3]);
    expect(host.focusedRow()).toBe(3);

    host.selection.select(2);
    host.selection.toggleSelect(0);
    host.selection.toggleSelect(4);
    expect(feature.toggleCurrentTarget()).toBe(true);
    expect(selectedIDs(store)).toEqual([]);
  });

  it('toggles Cursor items into the workset and advances without collapsing it', () => {
    const host = harness(1);
    const store = new SelectionStore();
    const feature = attach(host, store);

    expect(feature.toggleCurrentTarget()).toBe(true);
    expect(selectedIDs(store)).toEqual([11]);
    expect(host.selectedRows()).toEqual([2]);
    expect(host.focusedRow()).toBe(2);

    expect(feature.toggleCurrentTarget()).toBe(true);
    expect(selectedIDs(store)).toEqual([11, 12]);
    expect(host.selectedRows()).toEqual([3]);
    expect(host.focusedRow()).toBe(3);
  });

  it('grows, shrinks and swaps Visual without mutating Selection, then cancels cleanly', () => {
    const host = harness(1);
    const store = new SelectionStore();
    store.add({ libraryID: 1, itemID: 10 });
    store.add({ libraryID: 1, itemID: 12 });
    const feature = attach(host, store);

    expect(feature.enter()).toBe('entered');
    expect(host.selectedRows()).toEqual([1]);
    expect(selectedIDs(store)).toEqual([10, 12]);

    feature.extend(1, 3);
    expect(host.selectedRows()).toEqual([4]);
    expect(selectedIDs(store)).toEqual([10, 12]);

    feature.extend(-1, 2);
    expect(host.selectedRows()).toEqual([2]);
    expect(selectedIDs(store)).toEqual([10, 12]);

    feature.swapEnds();
    expect(host.selectedRows()).toEqual([1]);
    expect(host.focusedRow()).toBe(1);
    expect(selectedIDs(store)).toEqual([10, 12]);

    feature.cancel();
    expect(selectedIDs(store)).toEqual([10, 12]);
    expect(host.selectedRows()).toEqual([1]);
    expect(host.focusedRow()).toBe(1);
    expect(host.selection.shiftSelect).not.toHaveBeenCalled();
    expect(host.selection.toggleSelect).not.toHaveBeenCalled();
  });

  it('hides empty Selection status after Visual cancel or focus loss', () => {
    const appearance = appearanceSource();

    for (const exit of ['cancel', 'leave'] as const) {
      const host = harness(1);
      const store = new SelectionStore();
      const feature = attach(host, store, appearance);

      expect(feature.enter()).toBe('entered');
      expect(badgeStatus(host.badge)).toEqual({
        kind: 'visual',
        targetCount: 1,
        selectionCount: 0,
      });
      feature[exit]();

      expect(store.empty).toBe(true);
      expect(host.badge.remove).toHaveBeenCalled();
      feature.dispose();
    }
  });

  it('restores persistent Selection status after Visual cancel or focus loss', () => {
    const appearance = appearanceSource();

    for (const exit of ['cancel', 'leave'] as const) {
      const host = harness(1);
      const store = new SelectionStore();
      store.add({ libraryID: 1, itemID: 10 });
      const feature = attach(host, store, appearance);

      expect(feature.enter()).toBe('entered');
      feature[exit]();

      expect(selectedIDs(store)).toEqual([10]);
      expect(badgeStatus(host.badge)).toEqual({ kind: 'selection', total: 1, visible: 1 });
      expect(host.badge.remove).not.toHaveBeenCalled();
      feature.dispose();
    }
  });
  it('commits Visual with the all-or-none target rule', () => {
    const host = harness(1);
    const store = new SelectionStore();
    store.add({ libraryID: 1, itemID: 10 });
    store.add({ libraryID: 1, itemID: 12 });
    const feature = attach(host, store);

    expect(feature.enter()).toBe('entered');
    feature.extend(1, 2);
    expect(feature.finish()).toBe(3);
    expect(selectedIDs(store)).toEqual([10, 11, 12, 13]);
    expect(host.selectedRows()).toEqual([3]);
    expect(host.focusedRow()).toBe(3);

    expect(feature.enter()).toBe('entered');
    feature.extend(-1, 2);
    expect(feature.finish()).toBe(3);
    expect(selectedIDs(store)).toEqual([10]);
    expect(host.selectedRows()).toEqual([1]);
    expect(host.focusedRow()).toBe(1);
    expect(host.selection.shiftSelect).not.toHaveBeenCalled();
    expect(host.selection.toggleSelect).not.toHaveBeenCalled();
  });
  it('derives Visual mode from range activation through movement, commit, cancel, leave, and release', () => {
    const host = harness(1);
    const store = new SelectionStore();
    store.add({ libraryID: 1, itemID: 10 });
    const feature = attach(host, store);
    expect(feature.isVisual).toBe(false);
    expect(feature.enter()).toBe('entered');
    expect(feature.isVisual).toBe(true);
    feature.extend(1, 2);
    feature.swapEnds();
    expect(feature.isVisual).toBe(true);
    expect(feature.currentTarget()?.source).toBe('visual');
    feature.finish();
    expect(feature.isVisual).toBe(false);
    expect(selectedIDs(store)).toEqual([10, 11, 12, 13]);

    expect(feature.enter()).toBe('entered');
    feature.cancel();
    expect(feature.isVisual).toBe(false);
    expect(selectedIDs(store)).toEqual([10, 11, 12, 13]);
    expect(feature.enter()).toBe('entered');
    feature.leave();
    expect(feature.isVisual).toBe(false);
    expect(feature.enter()).toBe('entered');
    feature.dispose();
    expect(feature.isVisual).toBe(false);
  });

  it('never commits the replacement rows after a lost view event or silent reorder', () => {
    const host = harness(1);
    const store = new SelectionStore();
    const feature = attach(host, store);
    feature.enter();
    feature.extend(1, 1);
    host.rows.reverse();
    expect(feature.finish()).toBe(2);
    expect(selectedIDs(store)).toEqual([11, 12]);
    feature.enter();
    const view = host.window.ZoteroPane!.itemsView!;
    Reflect.set(host.window.ZoteroPane!, 'itemsView', { ...view });
    expect(feature.currentTarget()).toEqual({ source: 'visual', refs: [] });
    expect(feature.finish()).toBe(0);
    expect(selectedIDs(store)).toEqual([11, 12]);
    feature.dispose();
  });

  it('accepts the native unchanged singleton, including the last row, but not a stale cursor', () => {
    const host = harness(4);
    const store = new SelectionStore();
    const feature = attach(host, store);
    Reflect.set(host.selection, 'select', () => false);
    expect(feature.enter()).toBe('entered');
    expect(feature.finish()).toBe(1);
    expect(selectedIDs(store)).toEqual([14]);
    expect(feature.toggleCurrentTarget()).toBe(true);
    expect(store.empty).toBe(true);
    host.selection.toggleSelect(3);
    expect(feature.enter()).toBe('unavailable');
    feature.dispose();
  });

  it('does not publish membership on explicit native refusal or an unexpected receipt', () => {
    const host = harness();
    const store = new SelectionStore();
    const feature = attach(host, store);
    for (const result of [false, undefined, true, 1, { accepted: true }]) {
      Reflect.set(host.selection, 'select', () => result);
      expect(feature.toggleCurrentTarget()).toBe(false);
      expect(store.empty).toBe(true);
    }
    feature.dispose();
  });
  it('drops Visual mode when a range motion loses its native row', () => {
    const host = harness(1);
    const store = new SelectionStore();
    store.add({ libraryID: 1, itemID: 10 });
    const feature = attach(host, store);
    expect(feature.enter()).toBe('entered');
    const view = host.window.ZoteroPane?.itemsView;
    if (!view) throw new Error('Expected items view');
    Reflect.set(view, 'rowCount', 0);
    feature.extend(1, 1);
    expect(feature.isVisual).toBe(false);
    expect(feature.currentTarget()?.source).not.toBe('visual');
    expect(selectedIDs(store)).toEqual([10]);
  });
});
