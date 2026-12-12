import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ReaderSelectionRange } from '../../src/modules/reader-selection/selection-range';
import type { PdfWindow, ReaderMode } from '../../src/reader/types';

const originalComponents = Reflect.get(globalThis, 'Components');
let deadObjects = new WeakSet<object>();
beforeEach(() => {
  deadObjects = new WeakSet();
  Reflect.set(globalThis, 'Components', {
    utils: { isDeadWrapper: (value: object) => deadObjects.has(value) },
  });
});
afterEach(() => {
  if (originalComponents === undefined) Reflect.deleteProperty(globalThis, 'Components');
  else Reflect.set(globalThis, 'Components', originalComponents);
});

function textNode(value = 'abcdef'): Text {
  return {
    nodeType: 3,
    data: value,
    length: value.length,
    isConnected: true,
    compareDocumentPosition: () => 0,
  } as unknown as Text;
}

function rangeWindow() {
  const node = textNode();
  const modify = vi.fn();
  const setBaseAndExtent = vi.fn(
    (anchor: Text, anchorOffset: number, focus: Text, focusOffset: number) => {
      Object.assign(selection, {
        anchorNode: anchor,
        anchorOffset,
        focusNode: focus,
        focusOffset,
        isCollapsed: anchor === focus && anchorOffset === focusOffset,
      });
      const forward =
        anchor === focus
          ? anchorOffset <= focusOffset
          : !!(anchor.compareDocumentPosition(focus) & 4);
      getRangeAt.mockReturnValue({
        startContainer: forward ? anchor : focus,
        startOffset: forward ? anchorOffset : focusOffset,
        endContainer: forward ? focus : anchor,
        endOffset: forward ? focusOffset : anchorOffset,
      });
    },
  );
  const removeAttribute = vi.fn();
  const setAttribute = vi.fn();
  let style: HTMLStyleElement | null = null;
  const appendChild = vi.fn((element: HTMLStyleElement) => {
    style = element;
  });
  const styleRemove = vi.fn();
  const range = {
    startContainer: node,
    startOffset: 1,
    endContainer: node,
    endOffset: 3,
  };
  const getRangeAt = vi.fn(() => range);
  const selection = {
    anchorNode: node,
    anchorOffset: 1,
    focusNode: node,
    focusOffset: 3,
    isCollapsed: false,
    rangeCount: 1,
    modify,
    setBaseAndExtent,
    getRangeAt,
  } as unknown as Selection;
  const document = {
    querySelector: (selector: string) => {
      if (selector === 'style[data-zv-select-selection]') return style;
      return null;
    },
    querySelectorAll: () => [],
    createElement: (tag: string) => {
      if (tag !== 'style') throw new Error(`Unexpected tag: ${tag}`);
      const element = {
        dataset: {},
        textContent: '',
        remove: () => {
          styleRemove();
          if (style === element) style = null;
        },
      } as unknown as HTMLStyleElement;
      return element;
    },
    createRange: () => ({
      setStart: vi.fn(),
      collapse: vi.fn(),
      getBoundingClientRect: () => ({
        width: 1,
        height: 1,
        top: 100,
        bottom: 101,
      }),
    }),
    documentElement: {
      appendChild,
      setAttribute,
      removeAttribute,
    },
  } as unknown as Document;
  Reflect.set(node, 'ownerDocument', document);
  const pdfWindow = {
    document,
    getSelection: () => selection,
  } as unknown as PdfWindow;
  return {
    node,
    selection,
    pdfWindow,
    modify,
    getRangeAt,
    setBaseAndExtent,
    setAttribute,
    removeAttribute,
    appendChild,
    styleRemove,
  };
}

function harness(
  initialMode: ReaderMode = 'visual',
  isCurrent: (view: PdfWindow) => boolean = () => true,
  captureView: (view: PdfWindow) => () => boolean = () => () => true,
) {
  const view = rangeWindow();
  let mode = initialMode;
  const invalidateNativeSelection = vi.fn();
  const noteOwner = vi.fn();
  const updateIndicator = vi.fn();
  const scrollBy = vi.fn();
  const openFlash = vi.fn();
  const untheme = vi.fn();
  const themeRoot = vi.fn(() => untheme);
  const container = { clientHeight: 600 } as HTMLElement;
  const createOwner = () =>
    new ReaderSelectionRange({
      isCurrent,
      captureView,
      themeRoot,
      mode: () => mode,
      setModeVisual: () => {
        mode = 'visual';
      },
      invalidateNativeSelection,
      noteOwner,
      updateIndicator,
      scrollContainer: () => container,
      scrollBy,
      openFlash,
    });
  const owner = createOwner();
  return {
    ...view,
    owner,
    createOwner,
    mode: () => mode,
    invalidateNativeSelection,
    noteOwner,
    updateIndicator,
    scrollBy,
    openFlash,
    themeRoot,
    untheme,
  };
}

function tokenHarness(onSpanGeometry?: () => void) {
  const test = harness();
  const value = 'flow matching, next';
  Reflect.set(test.node, 'data', value);
  Reflect.set(test.node, 'length', value.length);
  Reflect.set(test.selection, 'anchorOffset', 0);
  Reflect.set(test.selection, 'focusOffset', 4);
  const document = test.pdfWindow.document;
  const roots: HTMLElement[] = [];
  const span = {
    firstChild: test.node,
    getBoundingClientRect: () => {
      onSpanGeometry?.();
      return {
        left: 0,
        right: value.length * 8,
        top: 100,
        bottom: 116,
        width: value.length * 8,
        height: 16,
      };
    },
  };
  const query = document.querySelectorAll.bind(document);
  Reflect.set(document, 'querySelectorAll', (selector: string) =>
    selector === '.textLayer span'
      ? [span]
      : selector === '[data-zv-cursor]'
        ? roots.flatMap((root) => Array.from(root.children))
        : query(selector),
  );
  const create = document.createElement.bind(document);
  Reflect.set(document, 'createElement', (tag: string) => {
    if (tag === 'style') return create(tag);
    if (tag === 'div') {
      const children: HTMLElement[] = [];
      const root = {
        className: '',
        style: {},
        children,
        appendChild: (child: HTMLElement) => children.push(child),
        replaceChildren: () => {
          children.length = 0;
        },
        remove: () => {
          const index = roots.indexOf(root);
          if (index >= 0) roots.splice(index, 1);
        },
      } as unknown as HTMLElement;
      return root;
    }
    const marker = {
      dataset: {},
      style: {},
      setAttribute: vi.fn(),
      remove: vi.fn(),
    } as unknown as HTMLElement;
    return marker;
  });
  Reflect.set(document, 'body', { appendChild: (root: HTMLElement) => roots.push(root) });
  Reflect.set(document, 'createRange', () => {
    let start = 0;
    let end = 0;
    const rect = () => ({
      left: start * 8,
      right: end * 8,
      top: 100,
      bottom: 116,
      width: (end - start) * 8,
      height: 16,
    });
    return {
      setStart: (_: Text, offset: number) => {
        start = offset;
      },
      setEnd: (_: Text, offset: number) => {
        end = offset;
      },
      collapse: () => {
        end = start;
      },
      getBoundingClientRect: rect,
      getClientRects: () => [rect()],
    };
  });
  return {
    ...test,
    get markers() {
      return roots.flatMap((root) => Array.from(root.children) as HTMLElement[]);
    },
  };
}

describe('ReaderSelectionRange', () => {
  it('commits complete-token endpoints and owns only the active token outline', () => {
    const test = tokenHarness();
    test.owner.extendByToken(test.pdfWindow, 1);
    expect(test.setBaseAndExtent).toHaveBeenLastCalledWith(test.node, 0, test.node, 13);
    expect(test.markers).toHaveLength(1);
    expect(test.markers[0]?.style.left).toBe('40px');
    expect(test.markers[0]?.style.width).toBe('64px');
    test.owner.extendByToken(test.pdfWindow, -1);
    expect(test.markers).toHaveLength(1);
    expect(test.themeRoot).toHaveBeenCalledOnce();
    test.owner.leave();
    expect(test.markers).toHaveLength(0);
    expect(test.untheme).toHaveBeenCalledOnce();
  });

  it('falls back to the next token at the edge of cached structural text', () => {
    const test = tokenHarness();
    test.owner.modify(test.pdfWindow, 'forward', 'paragraph', [
      {
        text: 'flow',
        pointers: Array.from({ length: 4 }, (_, offset) => ({ textNode: test.node, offset })),
        ends: Array.from({ length: 4 }, (_, offset) => ({
          textNode: test.node,
          offset: offset + 1,
        })),
      },
    ]);
    expect(test.setBaseAndExtent).toHaveBeenCalledWith(test.node, 0, test.node, 13);
    test.owner.dispose();
  });

  it('removes an old outline without removing a successor created during style cleanup', () => {
    const test = tokenHarness();
    test.owner.extendByToken(test.pdfWindow, 1);
    const old = test.markers[0]!;
    test.styleRemove.mockImplementationOnce(() => test.owner.refresh(test.pdfWindow, false));
    test.owner.leave();
    expect(test.markers).toHaveLength(1);
    expect(test.markers[0]).not.toBe(old);
    test.owner.dispose();
    expect(test.markers).toHaveLength(0);
  });

  it('does not scan a successor instance for markers when the old lease owns no outline', () => {
    const test = tokenHarness();
    const document = test.pdfWindow.document;
    const create = document.createRange.bind(document);
    Reflect.set(document, 'createRange', () => {
      const range = create();
      Reflect.set(range, 'getClientRects', () => []);
      return range;
    });
    test.owner.refresh(test.pdfWindow, false);
    expect(test.markers).toHaveLength(0);
    Reflect.set(document, 'createRange', create);
    const successor = test.createOwner();
    successor.refresh(test.pdfWindow, false);
    expect(test.markers).toHaveLength(1);
    const marker = test.markers[0];
    test.owner.dispose();
    expect(test.markers).toEqual([marker]);
    successor.dispose();
    expect(test.markers).toHaveLength(0);
  });

  it('does not commit a token movement after native-selection invalidation retires the range', () => {
    const test = tokenHarness();
    test.invalidateNativeSelection.mockImplementationOnce(() => test.owner.leave());
    test.owner.extendByToken(test.pdfWindow, 1);
    expect(test.setBaseAndExtent).not.toHaveBeenCalled();
    expect(test.markers).toHaveLength(0);
  });

  it('does not start a Flash selection when invalidation releases the captured split view', () => {
    const test = harness('normal');
    test.invalidateNativeSelection.mockImplementationOnce(() =>
      test.owner.releaseView(test.pdfWindow),
    );
    test.owner.activateFlashTarget('visual-start', test.pdfWindow, {
      start: { textNode: test.node, offset: 1 },
      end: { textNode: test.node, offset: 3 },
    });
    expect(test.mode()).toBe('normal');
    expect(test.setBaseAndExtent).not.toHaveBeenCalled();
  });

  it('revalidates source nodes after a native boundary detaches them in the same document', () => {
    const test = tokenHarness();
    test.invalidateNativeSelection.mockImplementationOnce(() =>
      Reflect.set(test.node, 'isConnected', false),
    );
    test.owner.extendByToken(test.pdfWindow, 1);
    expect(test.setBaseAndExtent).not.toHaveBeenCalled();
    expect(test.markers).toHaveLength(0);
  });

  it('does not overwrite native endpoints changed while PDF token geometry is being read', () => {
    const test = tokenHarness(() => Reflect.set(test.selection, 'focusOffset', 14));
    test.owner.extendByToken(test.pdfWindow, 1);
    expect(test.selection.focusOffset).toBe(14);
    expect(test.setBaseAndExtent).not.toHaveBeenCalled();
  });

  it('does not overwrite a replacement Range even when its endpoints have not changed', () => {
    const test = tokenHarness(() => {
      test.getRangeAt.mockReturnValue({ ...test.getRangeAt() });
    });
    test.owner.extendByToken(test.pdfWindow, 1);
    expect(test.setBaseAndExtent).not.toHaveBeenCalled();
  });

  it('does not extend a replacement Selection returned after native invalidation', () => {
    const test = harness();
    const replacement = rangeWindow();
    test.invalidateNativeSelection.mockImplementationOnce(() =>
      Reflect.set(test.pdfWindow, 'getSelection', () => replacement.selection),
    );
    test.owner.modify(test.pdfWindow, 'forward', 'character');
    expect(test.modify).not.toHaveBeenCalled();
    expect(replacement.modify).not.toHaveBeenCalled();
  });

  it('does not retain a swapped anchor if the native write throws', () => {
    const test = harness();
    const failure = new Error('selection write failed');
    test.setBaseAndExtent.mockImplementationOnce(() => {
      throw failure;
    });
    expect(() => test.owner.swapEnds(test.pdfWindow)).toThrow(failure);
    test.owner.swapEnds(test.pdfWindow);
    expect(test.setBaseAndExtent).toHaveBeenLastCalledWith(test.node, 3, test.node, 1);
  });

  it('does not retain a swapped anchor when the native write is dropped', () => {
    const test = harness();
    test.setBaseAndExtent.mockImplementationOnce(() => {});
    test.owner.swapEnds(test.pdfWindow);
    expect(test.selection.anchorOffset).toBe(1);
    test.owner.swapEnds(test.pdfWindow);
    expect(test.selection.anchorOffset).toBe(3);
    expect(test.selection.focusOffset).toBe(1);
  });

  it('does not publish geometry after its document is detached from the reused window', () => {
    const replacement = rangeWindow();
    const test = tokenHarness(() =>
      Reflect.set(test.pdfWindow, 'document', replacement.pdfWindow.document),
    );
    test.owner.refresh(test.pdfWindow, true);
    expect(test.markers).toHaveLength(0);
    expect(test.noteOwner).not.toHaveBeenCalled();
    expect(test.scrollBy).not.toHaveBeenCalled();
    expect(replacement.appendChild).not.toHaveBeenCalled();
  });
  it('owns the Select anchor while local motions invalidate stale native popup geometry', () => {
    const test = harness();

    test.owner.modify(test.pdfWindow, 'forward', 'character');

    expect(test.modify).toHaveBeenCalledWith('extend', 'forward', 'character');
    expect(test.invalidateNativeSelection).toHaveBeenCalledOnce();
    expect(test.noteOwner).toHaveBeenCalledOnce();
    expect(test.updateIndicator).toHaveBeenCalledOnce();
    expect(test.setAttribute).toHaveBeenCalledWith('data-zv-select-active', '');
    expect(test.appendChild).toHaveBeenCalledOnce();
    expect(test.scrollBy).not.toHaveBeenCalled();

    test.owner.leave();
    expect(test.removeAttribute).toHaveBeenCalledWith('data-zv-select-active');
    expect(test.styleRemove).toHaveBeenCalledOnce();
  });

  it('adopts Flash targets, swaps endpoints, and cleans released view markers', () => {
    const test = harness('normal');
    const target = {
      start: { textNode: test.node, offset: 1 },
      end: { textNode: test.node, offset: 3 },
    };

    test.owner.activateFlashTarget('visual-start', test.pdfWindow, target);

    expect(test.mode()).toBe('visual');
    expect(test.invalidateNativeSelection).toHaveBeenCalledOnce();
    expect(test.setBaseAndExtent).toHaveBeenNthCalledWith(1, test.node, 1, test.node, 3);

    test.owner.swapEnds(test.pdfWindow);
    expect(test.setBaseAndExtent).toHaveBeenNthCalledWith(2, test.node, 3, test.node, 1);

    test.owner.releaseView(test.pdfWindow);
    expect(test.removeAttribute).toHaveBeenCalledWith('data-zv-select-active');
  });

  it('releases a destroyed Select view without blocking surviving-view cleanup', () => {
    const test = harness();
    const surviving = rangeWindow();
    test.owner.refresh(test.pdfWindow, false);
    test.owner.refresh(surviving.pdfWindow, false);
    const deadDocument = vi.fn(() => {
      throw new TypeError("can't access dead object");
    });
    Object.defineProperty(test.pdfWindow, 'document', { get: deadDocument });
    deadObjects.add(test.pdfWindow);

    test.owner.releaseView(test.pdfWindow);
    deadObjects.delete(test.pdfWindow);
    test.owner.leave();

    expect(deadDocument).not.toHaveBeenCalled();
    expect(surviving.removeAttribute).toHaveBeenCalledWith('data-zv-select-active');
    expect(surviving.styleRemove).toHaveBeenCalledOnce();
  });

  it('starts Flash when Select has no existing native range', () => {
    const test = harness('normal');
    Reflect.set(test.selection, 'isCollapsed', true);

    test.owner.enter(test.pdfWindow);

    expect(test.openFlash).toHaveBeenCalledWith(test.pdfWindow, 'visual-start');
    expect(test.mode()).toBe('normal');
  });
  it('reacquires anchors from the active split view and after leave', () => {
    const test = harness();
    const other = rangeWindow();
    test.owner.enter(test.pdfWindow);
    test.owner.swapEnds(other.pdfWindow);
    expect(other.setBaseAndExtent).toHaveBeenCalledWith(other.node, 3, other.node, 1);

    test.owner.leave();
    Reflect.set(test.selection, 'anchorOffset', 2);
    test.owner.activateFlashTarget('visual-end', test.pdfWindow, {
      start: { textNode: test.node, offset: 4 },
      end: { textNode: test.node, offset: 5 },
    });
    expect(test.setBaseAndExtent).toHaveBeenCalledWith(test.node, 2, test.node, 5);
  });

  it('rejects retired view callbacks and drains all view cleanup after a failure', () => {
    let current = true;
    const test = harness('visual', () => current);
    const other = rangeWindow();
    test.owner.enter(test.pdfWindow);
    test.owner.refresh(other.pdfWindow, false);
    const failure = new Error('marker removal failed');
    test.removeAttribute.mockImplementation(() => {
      throw failure;
    });
    current = false;
    test.owner.activateFlashTarget('visual-start', test.pdfWindow, {
      start: { textNode: test.node, offset: 0 },
      end: { textNode: test.node, offset: 1 },
    });
    expect(test.setBaseAndExtent).not.toHaveBeenCalled();
    expect(() => test.owner.dispose()).toThrow(failure);
    expect(test.styleRemove).toHaveBeenCalledOnce();
    expect(other.removeAttribute).toHaveBeenCalled();
    current = true;
    test.owner.modify(test.pdfWindow, 'forward', 'character');
    expect(test.modify).not.toHaveBeenCalled();
  });

  it('releases only the retired view anchor while preserving the surviving view', () => {
    const test = harness();
    const other = rangeWindow();
    test.owner.enter(test.pdfWindow);
    test.owner.refresh(other.pdfWindow, false);
    test.owner.releaseView(other.pdfWindow);
    test.owner.swapEnds(test.pdfWindow);
    expect(test.setBaseAndExtent).toHaveBeenCalledWith(test.node, 3, test.node, 1);
    test.owner.releaseView(test.pdfWindow);
    Reflect.set(test.selection, 'anchorOffset', 2);
    test.owner.activateFlashTarget('visual-end', test.pdfWindow, {
      start: { textNode: test.node, offset: 4 },
      end: { textNode: test.node, offset: 5 },
    });
    expect(test.setBaseAndExtent).toHaveBeenLastCalledWith(test.node, 2, test.node, 5);
  });

  it('keeps one style lease across refreshes and removes only the released view style', () => {
    const test = harness();
    const other = rangeWindow();
    test.owner.refresh(test.pdfWindow, false);
    test.owner.refresh(test.pdfWindow, false);
    test.owner.refresh(other.pdfWindow, false);
    expect(test.appendChild).toHaveBeenCalledOnce();
    test.owner.releaseView(test.pdfWindow);
    expect(test.styleRemove).toHaveBeenCalledOnce();
    expect(other.styleRemove).not.toHaveBeenCalled();
    test.owner.dispose();
    expect(other.styleRemove).toHaveBeenCalledOnce();
  });

  it('does not let a late decoration disposer remove a successor lease', () => {
    const test = harness();
    test.setAttribute.mockImplementationOnce(() => {
      test.owner.leave();
      test.owner.refresh(test.pdfWindow, false);
    });
    test.owner.refresh(test.pdfWindow, false);
    expect(test.pdfWindow.document.querySelector('style[data-zv-select-selection]')).not.toBeNull();
    expect(test.appendChild).toHaveBeenCalledTimes(2);
    test.owner.dispose();
    expect(test.pdfWindow.document.querySelector('style[data-zv-select-selection]')).toBeNull();
  });
  it('reacquires anchor and style when a native view changes on the same window', () => {
    let view = 0;
    const test = harness(
      'visual',
      () => true,
      () => {
        const captured = view;
        return () => view === captured;
      },
    );
    test.owner.enter(test.pdfWindow);
    view += 1;
    Reflect.set(test.selection, 'anchorOffset', 2);
    test.owner.activateFlashTarget('visual-end', test.pdfWindow, {
      start: { textNode: test.node, offset: 4 },
      end: { textNode: test.node, offset: 5 },
    });
    expect(test.setBaseAndExtent).toHaveBeenLastCalledWith(test.node, 2, test.node, 5);
    expect(test.styleRemove).toHaveBeenCalledOnce();
    expect(test.appendChild).toHaveBeenCalledTimes(2);
    test.owner.dispose();
    expect(test.styleRemove).toHaveBeenCalledTimes(2);
  });
});
