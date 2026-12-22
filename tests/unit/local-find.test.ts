import { afterEach, describe, expect, it, vi, type Mock } from 'vitest';
import { libraryPane } from '../fixtures/library-view';

import type { MainWindow } from '../../src/core/contracts';
import {
  MainLocalFind,
  findVisibleMainItemRow,
  type LocalFindCause,
} from '../../src/modules/library/local-find';
import { SelectionStore } from '../../src/modules/worksets/selection-store';

vi.mock('../../src/platform/native-ui', () => ({
  mountNativeReactView(options: { root: HTMLElement }) {
    const input = options.root.ownerDocument.createElementNS(
      'http://www.w3.org/1999/xhtml',
      'input',
    );
    let disposed = false;
    return {
      ready: Promise.resolve(),
      update: () => {},
      getElement: () => (disposed ? null : input),
      dispose: () => {
        disposed = true;
      },
    };
  },
}));

const originalZotero = Reflect.get(globalThis, 'Zotero');

afterEach(() => {
  if (originalZotero === undefined) Reflect.deleteProperty(globalThis, 'Zotero');
  else Reflect.set(globalThis, 'Zotero', originalZotero);
});

function item(
  id: number,
  title: string,
  options: {
    libraryID?: number;
    author?: string;
    year?: string;
    citekey?: string;
  } = {},
): Zotero.Item {
  const libraryID = options.libraryID ?? 1;
  return {
    id,
    libraryID,
    getDisplayTitle: () => title,
    getField: (field: string) => {
      if (field === 'title') return title;
      if (field === 'year') return options.year ?? '';
      if (field === 'citationKey') return options.citekey ?? '';
      return '';
    },
    getCreators: () =>
      options.author ? [{ firstName: '', lastName: options.author, creatorType: 'author' }] : [],
    isRegularItem: () => true,
  } as unknown as Zotero.Item;
}

function harness(items: readonly Zotero.Item[], visibleIDs: readonly number[], initialFocused = 0) {
  const byID = new Map(items.map((value) => [value.id, value]));
  vi.stubGlobal('Zotero', {
    Items: { get: (id: number) => byID.get(id) ?? false },
  });

  const rows = visibleIDs.map((id) => ({
    isObjectRow: true,
    ref: byID.get(id),
  }));
  let focused = initialFocused;
  const nativeSelected = new Set([0, Math.max(0, rows.length - 1)]);
  const select = vi.fn((index: number) => {
    focused = index;
    nativeSelected.clear();
    nativeSelected.add(index);
  });
  const ensureRowIsVisible = vi.fn();

  const elements: Array<{ value: string; focus: Mock }> = [];
  const overlays: Array<{ remove: () => void }> = [];
  const previous = { isConnected: true, focus: vi.fn() };
  const document = {
    activeElement: previous,
    body: { append: vi.fn() },
    createElementNS: (_namespace: string, tag: string) => {
      const element = {
        isConnected: true,
        contains: (target: unknown) => target === element,
        value: '',
        ownerDocument: document,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        style: { cssText: '' },
        append: vi.fn(),
        remove: vi.fn(),
        focus: vi.fn(),
      };
      if (tag === 'input') elements.push(element);
      if (tag === 'div') overlays.push(element);
      return element;
    },
  };
  Object.assign(previous, { ownerDocument: document });
  const themeRoot = vi.fn((_root: HTMLElement): (() => void) => vi.fn());
  let current = true;

  const window = {
    document,
    ZoteroPane: libraryPane({
      itemsView: {
        get rowCount() {
          return rows.length;
        },
        selection: {
          get focused() {
            return focused;
          },
          select,
        },
        getRow: (index: number) => rows[index],
        ensureRowIsVisible,
      },
    }),
  } as unknown as MainWindow;

  const selection = new SelectionStore();
  for (const id of visibleIDs.slice(0, 2)) {
    const value = byID.get(id);
    if (value) selection.add({ libraryID: value.libraryID, itemID: value.id });
  }

  const statuses: string[] = [];
  const causes: LocalFindCause[] = [];
  const ports = {
    window,
    status: (text: string) => statuses.push(text),
    navigate: (cause: LocalFindCause, move: () => boolean) => {
      causes.push(cause);
      move();
    },
    themeRoot,
    isCurrent: () => current,
  };
  const find = new MainLocalFind(ports);
  const open = async (): Promise<void> => {
    find.open();
    await Promise.resolve();
  };
  const submit = async (query: string): Promise<void> => {
    await open();
    elements.at(-1)!.value = query;
    find.handleKey(key('Enter'));
  };

  return {
    open,
    window,
    ports,
    document,
    elements,
    overlays,
    previous,
    themeRoot,
    setCurrent: (value: boolean) => {
      current = value;
    },
    submit,
    selection,
    find,
    statuses,
    select,
    nativeSelected,
    ensureRowIsVisible,
    causes,
    focused: () => focused,
  };
}

function key(value: string, composing = false): KeyboardEvent {
  return {
    key: value,
    isComposing: composing,
    preventDefault: vi.fn(),
    stopPropagation: vi.fn(),
    stopImmediatePropagation: vi.fn(),
  } as unknown as KeyboardEvent;
}

describe('Main local find', () => {
  it('searches visible rows forward by metadata and wraps once', () => {
    const alpha = item(1, 'Alpha systems', { author: 'Smith', year: '2020' });
    const beta = item(2, 'Beta methods');
    const gamma = item(3, 'Gamma paper', { citekey: 'gamma2024' });
    const delta = item(4, 'Delta systems', { author: 'Smith', year: '2024' });
    const h = harness([alpha, beta, gamma, delta], [1, 2, 3, 4], 1);

    expect(findVisibleMainItemRow(h.window, 'smith 2024', 1)).toBe(3);
    expect(findVisibleMainItemRow(h.window, '@gamma2024', 1)).toBe(2);

    const wrapped = harness([alpha, beta, gamma, delta], [1, 2, 3, 4], 3);
    expect(findVisibleMainItemRow(wrapped.window, 'alpha', 1)).toBe(0);
  });

  it('searches backward and ignores items hidden from the current View', () => {
    const alpha = item(1, 'Alpha');
    const beta = item(2, 'Beta');
    const hidden = item(3, 'Hidden target');
    const delta = item(4, 'Delta target');
    const h = harness([alpha, beta, hidden, delta], [1, 2, 4], 0);

    expect(findVisibleMainItemRow(h.window, 'target', -1)).toBe(2);
    expect(findVisibleMainItemRow(h.window, 'hidden', 1)).toBeUndefined();
  });

  it('moves only Cursor on repeat and leaves Selection unchanged on match or miss', async () => {
    const alpha = item(1, 'Alpha');
    const beta = item(2, 'Beta');
    const gamma = item(3, 'Gamma');
    const h = harness([alpha, beta, gamma], [1, 2, 3], 0);
    const before = h.selection.values();

    await h.submit('gamma');
    expect(h.find.repeat(1)).toBe(true);
    expect(h.focused()).toBe(2);
    expect(h.select).toHaveBeenCalledWith(2, false);
    expect([...h.nativeSelected]).toEqual([2]);
    expect(h.causes).toEqual([
      { kind: 'event', event: 'main-local-find.confirm' },
      { kind: 'action', action: 'findNext' },
    ]);
    expect(h.selection.values()).toEqual(before);

    await h.submit('missing');
    expect(h.find.repeat(1)).toBe(false);
    expect(h.focused()).toBe(2);
    expect(h.selection.values()).toEqual(before);
    expect(h.statuses.at(-1)).toContain('No visible match');
  });

  it('commits Enter from the prompt and Esc preserves the previous committed query', async () => {
    const alpha = item(1, 'Alpha');
    const beta = item(2, 'Beta');
    const h = harness([alpha, beta], [1, 2], 0);

    await h.submit('alpha');
    await h.open();
    h.elements.at(-1)!.value = 'beta';
    h.find.handleKey(key('Enter'));

    expect(h.find.isOpen).toBe(false);
    expect(h.focused()).toBe(1);
    expect(h.causes.at(-1)).toEqual({ kind: 'event', event: 'main-local-find.confirm' });
    await h.open();
    h.elements.at(-1)!.value = 'alpha';
    h.find.handleKey(key('Escape'));

    expect(h.find.isOpen).toBe(false);
    expect(h.find.repeat(1)).toBe(true);
    expect(h.statuses.at(-1)).toContain('/beta');
  });

  it('does not commit Enter while IME composition is active', async () => {
    const alpha = item(1, 'Alpha');
    const h = harness([alpha], [1], 0);
    await h.submit('alpha');
    await h.open();
    h.elements.at(-1)!.value = 'new';

    h.find.handleKey(key('Enter', true));

    expect(h.find.isOpen).toBe(true);
    const edge = key('Enter');
    Reflect.set(edge, 'keyCode', 229);
    h.find.handleKey(edge);
    expect(edge.preventDefault).not.toHaveBeenCalled();
    expect(h.find.isOpen).toBe(true);
    h.find.close();
    expect(h.find.repeat(1)).toBe(true);
    expect(h.statuses.at(-1)).toContain('/alpha');
  });

  it('preserves a query across close but not across instances and does not restore focus on disposal', async () => {
    const h = harness([item(1, 'Alpha')], [1]);
    await h.submit('alpha');
    h.previous.focus.mockClear();
    h.find.open();
    h.find.close(false);
    expect(h.previous.focus).not.toHaveBeenCalled();
    expect(h.find.repeat(-1)).toBe(true);
    const replacement = new MainLocalFind(h.ports);
    expect(replacement.repeat(1)).toBe(false);
    expect(h.statuses.at(-1)).toContain('No local find query');
  });

  it('does not focus an opening retired before the React view is ready', async () => {
    const h = harness([item(1, 'Alpha')], [1]);
    h.find.open();
    const first = h.elements[0]!;
    h.find.close(false);
    h.find.open();
    const second = h.elements[1]!;
    await Promise.resolve();
    expect(first.focus).not.toHaveBeenCalled();
    expect(second.focus).toHaveBeenCalledOnce();
    expect(h.find.isOpen).toBe(true);
    h.find.close(false);
  });

  it('releases a late theme handle without closing or focusing over a replacement', () => {
    const h = harness([item(1, 'Alpha')], [1]);
    const releaseOld = vi.fn();
    const releaseNew = vi.fn();
    h.themeRoot
      .mockImplementationOnce(() => {
        h.find.close(false);
        h.find.open();
        return releaseOld;
      })
      .mockImplementationOnce(() => releaseNew);
    h.find.open();
    expect(releaseOld).toHaveBeenCalledOnce();
    expect(releaseNew).not.toHaveBeenCalled();
    expect(h.find.isOpen).toBe(true);
    expect(h.previous.focus).not.toHaveBeenCalled();
    h.find.close(false);
    expect(releaseNew).toHaveBeenCalledOnce();
  });

  it('retires before cleanup and never restores focus over a replacement', () => {
    const h = harness([item(1, 'Alpha')], [1]);
    h.themeRoot.mockImplementationOnce(() => () => h.find.open());
    h.find.open();
    h.find.close();
    expect(h.find.isOpen).toBe(true);
    expect(h.previous.focus).not.toHaveBeenCalled();
    h.find.close(false);
  });

  it('leaves both cursor and the previous query alone if close opens and retires another prompt', async () => {
    const h = harness([item(1, 'Alpha'), item(2, 'Beta')], [1, 2]);
    await h.submit('Alpha');
    h.themeRoot.mockImplementationOnce(() => () => {
      h.find.open();
      h.find.close(false);
    });
    await h.submit('Beta');
    expect(h.find.isOpen).toBe(false);
    expect(h.causes).toEqual([{ kind: 'event', event: 'main-local-find.confirm' }]);
    expect(h.find.repeat(1)).toBe(true);
    expect(h.statuses.at(-1)).toContain('/Alpha');
  });

  it('does not reclaim focus after a disposer selects another native editor', async () => {
    const h = harness([item(1, 'Alpha')], [1]);
    const editor = { isConnected: true, focus: vi.fn() };
    h.themeRoot.mockImplementationOnce(() => () => {
      h.document.activeElement = editor;
    });
    await h.open();
    Reflect.set(h.document, 'activeElement', h.overlays[0]);
    h.find.close();
    expect(h.previous.focus).not.toHaveBeenCalled();
    expect(h.document.activeElement).toBe(editor);
  });

  it('invalidates input from an old document but opens normally in its replacement', async () => {
    const h = harness([item(1, 'Alpha')], [1]);
    await h.open();
    const nextDocument = harness([item(1, 'Alpha')], [1]);
    Reflect.set(h.window, 'document', nextDocument.document);
    h.elements[0]!.value = 'Alpha';
    const enter = key('Enter');
    h.find.handleKey(enter);
    expect(enter.preventDefault).not.toHaveBeenCalled();
    expect(enter.stopPropagation).not.toHaveBeenCalled();
    expect(h.statuses).toEqual([]);
    expect(h.causes).toEqual([]);
    expect(h.find.isOpen).toBe(false);
    await h.open();
    expect(h.overlays[0]!.remove).toHaveBeenCalledOnce();
    expect(nextDocument.elements[0]!.focus).toHaveBeenCalledOnce();
    h.find.close(false);
  });

  it('drains an opening on theme acquisition failure and preserves the error', () => {
    const h = harness([item(1, 'Alpha')], [1]);
    const error = new Error('theme failure');
    h.themeRoot.mockImplementationOnce(() => {
      throw error;
    });
    expect(() => h.find.open()).toThrow(error);
    expect(h.find.isOpen).toBe(false);
    expect(h.overlays[0]!.remove).toHaveBeenCalled();
  });

  it('releases DOM despite a failing cleanup and propagates the original error', () => {
    const h = harness([item(1, 'Alpha')], [1]);
    const error = new Error('cleanup failure');
    h.themeRoot.mockImplementationOnce(() => () => {
      throw error;
    });
    h.find.open();
    expect(() => h.find.close(false)).toThrow(error);
    expect(h.find.isOpen).toBe(false);
    expect(h.overlays[0]!.remove).toHaveBeenCalled();
  });

  it('does not restore focus after the owner becomes stale', () => {
    const h = harness([item(1, 'Alpha')], [1]);
    h.find.open();
    h.setCurrent(false);
    h.find.close();
    expect(h.previous.focus).not.toHaveBeenCalled();
  });
});
