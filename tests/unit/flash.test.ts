import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  FLASH_TARGET_LIMIT,
  ReaderFlash,
  analyzeFlashQuery,
  buildFlashTextIndex,
  flashMatches,
  normalizeFlashText,
  type FlashSelectionTarget,
  type FlashTextSegment,
} from '../../src/modules/reader-selection/flash';
import type { PdfWindow } from '../../src/reader/types';

const originalComponents = Reflect.get(globalThis, 'Components');

beforeEach(() => {
  Reflect.set(globalThis, 'Components', {
    utils: { isDeadWrapper: () => false, waiveXrays: <T>(value: T) => value },
  });
});

afterEach(() => {
  if (originalComponents === undefined) Reflect.deleteProperty(globalThis, 'Components');
  else Reflect.set(globalThis, 'Components', originalComponents);
});

function textNode(value: string): Text {
  return {
    nodeType: 3,
    data: value,
    length: value.length,
    isConnected: true,
    parentElement: null,
  } as unknown as Text;
}

function segment(node: Text): FlashTextSegment {
  return { textNode: node, text: node.data };
}

function rect(left: number, top: number, right: number, bottom: number): DOMRect {
  return {
    left,
    top,
    right,
    bottom,
    width: right - left,
    height: bottom - top,
    x: left,
    y: top,
    toJSON: () => ({}),
  } as DOMRect;
}

describe('Flash text index', () => {
  it('normalizes NFKC and collapses whitespace', () => {
    expect(normalizeFlashText('  ﬁ\n\tfoo  ')).toBe('fi foo');
  });

  it('matches literal ranges across PDF.js text-node boundaries', () => {
    const first = textNode('hel');
    const second = textNode('lo world');
    const index = buildFlashTextIndex([segment(first), segment(second)]);

    expect(index.text).toBe('hello world');
    expect(flashMatches(index, 'llo')).toEqual([
      {
        index: 2,
        pointer: { textNode: first, offset: 2 },
        end: { textNode: second, offset: 2 },
      },
    ]);
    expect(flashMatches(index, 'lo w')).toEqual([
      {
        index: 3,
        pointer: { textNode: second, offset: 0 },
        end: { textNode: second, offset: 4 },
      },
    ]);
  });

  it('uses smartcase without fuzzy or regex semantics', () => {
    const node = textNode('Alpha alpha ALPHA a.pha');
    const index = buildFlashTextIndex([segment(node)]);

    expect(flashMatches(index, 'alpha')).toHaveLength(3);
    expect(flashMatches(index, 'Alpha')).toEqual([
      {
        index: 0,
        pointer: { textNode: node, offset: 0 },
        end: { textNode: node, offset: 5 },
      },
    ]);
    expect(flashMatches(index, 'a.pha')).toEqual([
      {
        index: 18,
        pointer: { textNode: node, offset: 18 },
        end: { textNode: node, offset: 23 },
      },
    ]);
  });

  it('excludes every letter that can continue the current query', () => {
    const node = textNode('taste table tax');
    const index = buildFlashTextIndex([segment(node)]);
    expect([...analyzeFlashQuery(index, 'ta')!.excluded].sort()).toEqual(['B', 'S', 'X']);
  });
});

interface TextSpec {
  readonly value: string;
  readonly left: number;
  readonly top: number;
}

function createFlashWindow(specs: readonly TextSpec[], focusIndex = 0) {
  const roots: HTMLElement[] = [];
  const parents = new Map<HTMLElement, HTMLElement[]>();
  const appendTo = (children: HTMLElement[], element: HTMLElement): HTMLElement => {
    children.push(element);
    parents.set(element, children);
    return element;
  };
  const geometry = new Map<Text, TextSpec>();
  const spans = specs.map((spec) => {
    const node = textNode(spec.value);
    geometry.set(node, spec);
    const span = {
      firstChild: node,
      getBoundingClientRect: () =>
        rect(spec.left, spec.top, spec.left + Math.max(10, spec.value.length * 8), spec.top + 16),
    } as unknown as HTMLElement;
    Reflect.set(node, 'parentElement', span);
    return { node, span };
  });
  let rangeNode: Text | null = null;
  let rangeOffset = 0;
  let rangeEnd = 0;
  const document = {
    documentElement: { clientWidth: 800, clientHeight: 600 },
    body: {
      appendChild: (element: HTMLElement) => appendTo(roots, element),
    },
    querySelectorAll: (selector: string) =>
      selector === '.textLayer span' ? spans.map((entry) => entry.span) : [],
    createElement: (tag: string) => {
      const listeners = new Map<string, EventListener[]>();
      const children: HTMLElement[] = [];
      const element = {
        listeners,
        tagName: tag.toUpperCase(),
        className: '',
        dataset: {} as Record<string, string>,
        style: { cssText: '', left: '', top: '' },
        hidden: false,
        textContent: '',
        value: '',
        type: '',
        autocomplete: '',
        spellcheck: false,
        placeholder: '',
        children,
        appendChild: (child: HTMLElement) => appendTo(children, child),
        addEventListener: (type: string, listener: EventListener) => {
          listeners.set(type, [...(listeners.get(type) ?? []), listener]);
        },
        removeEventListener: (type: string, listener: EventListener) => {
          listeners.set(
            type,
            (listeners.get(type) ?? []).filter((candidate) => candidate !== listener),
          );
        },
        emit: (type: string, event: Partial<Event> = {}) => {
          const synthetic = { type, ...event, target: event.target ?? element } as Event;
          for (const listener of listeners.get(type) ?? []) listener(synthetic);
        },
        focus: vi.fn(),
        getBoundingClientRect: () => rect(12, 546, 372, 588),
        remove: vi.fn(() => {
          const node = element as unknown as HTMLElement;
          const siblings = parents.get(node);
          const index = siblings?.indexOf(node) ?? -1;
          if (index >= 0) siblings!.splice(index, 1);
          parents.delete(node);
        }),
      };
      return element as unknown as HTMLElement & {
        emit(type: string, event?: Partial<Event>): void;
      };
    },
    createRange: () => ({
      setStart: (node: Text, offset: number) => {
        rangeNode = node;
        rangeOffset = offset;
      },
      setEnd: (_node: Text, offset: number) => {
        rangeEnd = offset;
      },
      collapse: () => {
        rangeEnd = rangeOffset;
      },
      getClientRects: () => {
        const spec = rangeNode ? geometry.get(rangeNode) : null;
        if (!spec || rangeEnd <= rangeOffset) return [];
        return [
          rect(spec.left + rangeOffset * 8, spec.top, spec.left + rangeEnd * 8, spec.top + 16),
        ];
      },
      getBoundingClientRect: () => {
        const spec = rangeNode ? geometry.get(rangeNode) : null;
        if (!spec) return rect(0, 0, 0, 0);
        const left = spec.left + Math.min(rangeOffset, spec.value.length) * 8;
        return rect(left, spec.top, left + 6, spec.top + 16);
      },
    }),
  };
  for (const { node } of spans) Reflect.set(node, 'ownerDocument', document);
  const selection = {
    focusNode: spans[focusIndex]?.node ?? null,
    focusOffset: 0,
  };
  const pdfWindow = {
    document,
    innerWidth: 800,
    innerHeight: 600,
    getSelection: () => selection,
    focus: vi.fn(),
  } as unknown as PdfWindow;
  return {
    pdfWindow,
    spans,
    get bodyChildren() {
      return roots.flatMap((root) => [root, ...Array.from(root.children)] as HTMLElement[]);
    },
  };
}

function flashKey(
  key: string,
  target: EventTarget | null = null,
  options: { isComposing?: boolean; keyCode?: number } = {},
) {
  return {
    key,
    target,
    ctrlKey: false,
    metaKey: false,
    altKey: false,
    isComposing: options.isComposing ?? false,
    keyCode: options.keyCode ?? 0,
    preventDefault: vi.fn(),
    stopPropagation: vi.fn(),
    stopImmediatePropagation: vi.fn(),
  } as unknown as KeyboardEvent;
}

function flashHints(children: readonly HTMLElement[]): HTMLElement[] {
  return children.filter((element) => element.dataset.zoteroNeoFlashHint === '1');
}

function flashPrompt(children: readonly HTMLElement[]): HTMLElement | undefined {
  return children.find((element) => element.dataset.zoteroNeoFlashPrompt === '1');
}

function flashInput(children: readonly HTMLElement[]):
  | (HTMLInputElement & {
      emit(type: string, event?: Partial<Event>): void;
      listeners: Map<string, EventListener[]>;
    })
  | undefined {
  return children.find((element) => element.dataset.zoteroNeoFlashInput === '1') as
    | (HTMLInputElement & {
        emit(type: string, event?: Partial<Event>): void;
        listeners: Map<string, EventListener[]>;
      })
    | undefined;
}

function setFlashQuery(children: readonly HTMLElement[], value: string): void {
  const input = flashInput(children);
  if (!input) throw new Error('Expected Flash input');
  input.value = value;
  input.emit('input', { isComposing: false } as unknown as Partial<Event>);
}

function typeFlashKey(
  flash: ReaderFlash,
  created: ReturnType<typeof createFlashWindow>,
  key: string,
): KeyboardEvent {
  const input = flashInput(created.bodyChildren);
  if (!input) throw new Error('Expected Flash input');
  const event = flashKey(key, input);
  flash.handleKey(event, created.pdfWindow);
  if (!(event.preventDefault as ReturnType<typeof vi.fn>).mock.calls.length) {
    if (key === 'Backspace') input.value = Array.from(input.value).slice(0, -1).join('');
    else if (key.length === 1) input.value += key;
    input.emit('input', { isComposing: false } as unknown as Partial<Event>);
  }
  return event;
}

function createFlash(
  isCurrent: (view: PdfWindow) => boolean = () => true,
  captureView: (view: PdfWindow) => () => boolean = () => () => true,
  language: 'en' | 'zh-CN' = 'en',
) {
  const activations: { intent: string; target: FlashSelectionTarget }[] = [];
  const statuses: string[] = [];
  const debug: string[] = [];
  const registered = new Set<HTMLElement>();
  const themeRoot = vi.fn((root: HTMLElement) => {
    registered.add(root);
    return () => {
      registered.delete(root);
    };
  });
  const flash = new ReaderFlash({
    isCurrent,
    captureView,
    themeRoot,
    language: () => language,
    activate: (intent, _window, target) => activations.push({ intent, target }),
    showStatus: (message) => statuses.push(message),
    debug: (message) => debug.push(message),
  });
  return { flash, activations, statuses, debug, themeRoot, registered };
}

function createSelectedFlashWindow() {
  const created = createFlashWindow([{ value: 'target next', left: 20, top: 20 }]);
  const node = created.spans[0]!.node;
  Reflect.set(node, 'ownerDocument', created.pdfWindow.document);
  const selection = {
    isCollapsed: false,
    anchorNode: node as Text | null,
    anchorOffset: 6,
    focusNode: node as Text | null,
    focusOffset: 0,
    setBaseAndExtent: vi.fn(),
  };
  Reflect.set(created.pdfWindow, 'getSelection', () => selection);
  const create = created.pdfWindow.document.createElement.bind(created.pdfWindow.document);
  Reflect.set(created.pdfWindow.document, 'createElement', (tag: string) => {
    const element = create(tag);
    if (tag === 'input')
      Reflect.set(element, 'focus', () => {
        selection.isCollapsed = true;
        selection.anchorNode = null;
        selection.focusNode = null;
      });
    return element;
  });
  return {
    ...created,
    get bodyChildren() {
      return created.bodyChildren;
    },
    node,
    selection,
  };
}

describe('Reader Flash lifecycle', () => {
  it.each([
    ['en', 'Type a word you can see', 'No matches', 'letters beside', 'Esc to cancel'],
    ['zh-CN', '输入页面上看得到的词', '没有匹配', '位置旁的字母', '按 Esc 取消'],
  ] as const)(
    'explains the word-selection flow in %s and does not confirm without a match',
    (language, type, noMatch, letters, cancel) => {
      const created = createFlashWindow([{ value: 'target target', left: 20, top: 20 }]);
      const { flash, activations } = createFlash(undefined, undefined, language);
      const prompt = () => flashPrompt(created.bodyChildren)?.textContent;
      flash.open(created.pdfWindow, 'visual-start');
      expect(prompt()).toContain(type);
      expect(prompt()).toContain('Enter');
      expect(prompt()).toContain(cancel);
      setFlashQuery(created.bodyChildren, 'absent');
      expect(prompt()).toContain(noMatch);
      expect(prompt()).not.toContain('Enter');
      flash.handleKey(flashKey('Enter'), created.pdfWindow);
      expect(activations).toEqual([]);
      setFlashQuery(created.bodyChildren, 'target');
      expect(prompt()).toContain(letters);
      expect(prompt()).toContain('Enter');
      flash.handleKey(flashKey('Escape'), created.pdfWindow);
      expect(prompt()).toBeUndefined();
      expect(activations).toEqual([]);
    },
  );

  it('registers one themed PDF root for the input, prompt and changing badges until its view retires', () => {
    const source = createFlashWindow([{ value: 'first target', left: 20, top: 20 }]);
    const other = createFlashWindow([{ value: 'other target', left: 20, top: 20 }]);
    const { flash, themeRoot, registered } = createFlash();
    flash.open(source.pdfWindow, 'visual-start');
    const root = themeRoot.mock.calls[0]![0];
    expect(root.className.split(' ')).toEqual(
      expect.arrayContaining(['neo-appearance', 'neo-hints']),
    );
    setFlashQuery(source.bodyChildren, 'first');
    expect(flashHints(source.bodyChildren)).toHaveLength(1);
    expect(Array.from(root.children)).toContain(flashHints(source.bodyChildren)[0]);
    setFlashQuery(source.bodyChildren, 'target');
    expect(themeRoot).toHaveBeenCalledOnce();
    expect(Array.from(root.children)).toContain(flashInput(source.bodyChildren));
    expect(Array.from(root.children)).toContain(flashPrompt(source.bodyChildren));
    flash.releaseView(other.pdfWindow);
    expect(registered).toEqual(new Set([root]));
    flash.releaseView(source.pdfWindow);
    expect(registered.size).toBe(0);
    expect(source.bodyChildren).toEqual([]);

    flash.open(other.pdfWindow, 'visual-start');
    flash.releaseView(source.pdfWindow);
    expect(registered.size).toBe(1);
    expect(flashInput(other.bodyChildren)).toBeDefined();
    flash.dispose();
    expect(registered.size).toBe(0);
    expect(other.bodyChildren).toEqual([]);
  });

  it('restores the directed PDF selection on Escape after Gecko input focus clears it', () => {
    const created = createSelectedFlashWindow();
    const { flash } = createFlash();
    flash.open(created.pdfWindow, 'visual-end');
    expect(created.selection.isCollapsed).toBe(true);
    flash.handleKey(flashKey('Escape'), created.pdfWindow);
    expect(created.selection.setBaseAndExtent).toHaveBeenCalledWith(
      created.node,
      6,
      created.node,
      0,
    );
  });

  it('does not replace a newer PDF selection while cancelling Flash', () => {
    const created = createSelectedFlashWindow();
    const { flash } = createFlash();
    flash.open(created.pdfWindow, 'visual-end');
    created.selection.isCollapsed = false;
    created.selection.anchorNode = created.node;
    created.selection.focusNode = created.node;
    created.selection.focusOffset = 11;
    flash.handleKey(flashKey('Escape'), created.pdfWindow);
    expect(created.selection.setBaseAndExtent).not.toHaveBeenCalled();
  });

  it('restores the directed source selection before confirming another endpoint', () => {
    const created = createSelectedFlashWindow();
    const { flash, activations } = createFlash();
    flash.open(created.pdfWindow, 'visual-end');
    setFlashQuery(created.bodyChildren, 'target');
    flash.handleKey(flashKey('Enter'), created.pdfWindow);
    expect(created.selection.setBaseAndExtent).toHaveBeenCalledWith(
      created.node,
      6,
      created.node,
      0,
    );
    expect(activations).toHaveLength(1);
    expect(activations[0]?.target.end.offset).toBe(6);
  });

  it('does not confirm an old endpoint if restoring its source range opens a successor', () => {
    const created = createSelectedFlashWindow();
    const { flash, activations } = createFlash();
    flash.open(created.pdfWindow, 'visual-end');
    setFlashQuery(created.bodyChildren, 'target');
    created.selection.setBaseAndExtent.mockImplementationOnce(() =>
      flash.open(created.pdfWindow, 'visual-end'),
    );
    flash.handleKey(flashKey('Enter'), created.pdfWindow);
    expect(activations).toHaveLength(0);
    expect(flash.isOpen).toBe(true);
  });

  it('does not restore a selection into a replaced document or detached source node', () => {
    for (const replaceDocument of [false, true]) {
      const created = createSelectedFlashWindow();
      const { flash } = createFlash();
      flash.open(created.pdfWindow, 'visual-end');
      if (replaceDocument) Reflect.set(created.pdfWindow, 'document', {});
      else Reflect.set(created.node, 'isConnected', false);
      flash.handleKey(flashKey('Escape'), created.pdfWindow);
      expect(created.selection.setBaseAndExtent).not.toHaveBeenCalled();
    }
  });

  it('does not restore a selection after focus opens a successor Flash', () => {
    const created = createSelectedFlashWindow();
    const { flash } = createFlash();
    flash.open(created.pdfWindow, 'visual-end');
    Reflect.set(created.pdfWindow, 'focus', () => flash.open(created.pdfWindow, 'visual-end'));
    flash.handleKey(flashKey('Escape'), created.pdfWindow);
    expect(created.selection.setBaseAndExtent).not.toHaveBeenCalled();
    expect(flash.isOpen).toBe(true);
  });

  it('drops the saved selection when the view is released', () => {
    const created = createSelectedFlashWindow();
    const { flash } = createFlash();
    flash.open(created.pdfWindow, 'visual-end');
    flash.releaseView(created.pdfWindow);
    expect(flash.handleKey(flashKey('Escape'), created.pdfWindow)).toBe(false);
    expect(created.selection.setBaseAndExtent).not.toHaveBeenCalled();
  });

  it('renders distance-ordered labels and returns the whole selected match', () => {
    const created = createFlashWindow(
      [
        { value: 'target far', left: 500, top: 300 },
        { value: 'target near', left: 30, top: 30 },
      ],
      1,
    );
    const { flash, activations } = createFlash();
    flash.open(created.pdfWindow, 'visual-start');
    for (const key of 'target') typeFlashKey(flash, created, key);

    const hints = flashHints(created.bodyChildren);
    expect(hints).toHaveLength(2);
    expect(new Set(hints.map((hint) => hint.textContent)).size).toBe(2);
    expect(hints.every((hint) => hint.textContent?.length === 1)).toBe(true);
    expect(activations).toHaveLength(0);

    flash.handleKey(flashKey(hints[1]!.textContent!), created.pdfWindow);
    expect(activations).toHaveLength(1);
    expect(activations[0]?.intent).toBe('visual-start');
    expect(activations[0]?.target.start.textNode).toBe(created.spans[0]?.node);
    expect(activations[0]?.target.start.offset).toBe(0);
    expect(activations[0]?.target.end.offset).toBe(6);
    expect(flash.isOpen).toBe(false);
  });

  it('deduplicates overlapping substrings before drawing the Flash labels', () => {
    const created = createFlashWindow([{ value: 'banana banana', left: 20, top: 20 }]);
    const { flash, activations } = createFlash();
    flash.open(created.pdfWindow, 'visual-start');
    setFlashQuery(created.bodyChildren, 'ana');

    expect(flashHints(created.bodyChildren)).toHaveLength(2);
    expect(flashPrompt(created.bodyChildren)?.textContent).toContain('2 matches');
    flash.handleKey(flashKey('Enter'), created.pdfWindow);
    expect(activations).toHaveLength(1);
    expect(activations[0]?.target).toEqual({
      start: { textNode: created.spans[0]?.node, offset: 0 },
      end: { textNode: created.spans[0]?.node, offset: 6 },
    });
  });

  it('enforces the Flash candidate limit after token deduplication', () => {
    const created = createFlashWindow(
      Array.from({ length: 30 }, (_, index) => ({
        value: 'banana',
        left: 20 + (index % 6) * 90,
        top: 20 + Math.floor(index / 6) * 24,
      })),
    );
    const { flash } = createFlash();
    flash.open(created.pdfWindow, 'visual-start');
    setFlashQuery(created.bodyChildren, 'ana');

    expect(flashHints(created.bodyChildren)).toHaveLength(30);
    expect(flashPrompt(created.bodyChildren)?.textContent).toContain('30 matches');
  });

  it('keeps continuation letters for the query and reserves other letters for labels', () => {
    const created = createFlashWindow([
      { value: 'taste', left: 20, top: 20 },
      { value: 'table', left: 20, top: 50 },
    ]);
    const { flash, activations } = createFlash();
    flash.open(created.pdfWindow, 'visual-start');
    for (const key of 'ta') typeFlashKey(flash, created, key);

    const labels = flashHints(created.bodyChildren).map((hint) => hint.textContent);
    expect(labels).toHaveLength(2);
    expect(labels).not.toContain('S');
    expect(labels).not.toContain('B');
    typeFlashKey(flash, created, 's');
    expect(activations).toHaveLength(0);
    expect(flashInput(created.bodyChildren)?.value).toBe('tas');
    expect(flashHints(created.bodyChildren)).toHaveLength(1);

    flash.handleKey(flashKey('A'), created.pdfWindow);
    expect(activations).toHaveLength(1);
  });

  it('suppresses badge geometry when there are too many matches', () => {
    const created = createFlashWindow(
      Array.from({ length: FLASH_TARGET_LIMIT + 1 }, (_, index) => ({
        value: 'target',
        left: 20 + (index % 6) * 90,
        top: 20 + Math.floor(index / 6) * 24,
      })),
    );
    const { flash } = createFlash();
    flash.open(created.pdfWindow, 'visual-start');
    const createRange = vi.spyOn(created.pdfWindow.document, 'createRange');
    for (const key of 'target') typeFlashKey(flash, created, key);

    expect(flashHints(created.bodyChildren)).toHaveLength(0);
    expect(createRange).not.toHaveBeenCalled();
    expect(flashPrompt(created.bodyChildren)?.textContent).toContain('Keep typing');
    expect(flashPrompt(created.bodyChildren)?.textContent).not.toContain('Enter');
  });

  it('shares a geometry range within a query but reads fresh badge positions on the next edit', () => {
    const first = { value: 'target', left: 20, top: 20 };
    const second = { value: 'target', left: 20, top: 50 };
    const created = createFlashWindow([first, second]);
    const { flash } = createFlash();
    flash.open(created.pdfWindow, 'visual-start');
    const createRange = vi.spyOn(created.pdfWindow.document, 'createRange');

    setFlashQuery(created.bodyChildren, 'tar');
    expect(
      flashHints(created.bodyChildren).map((hint) => JSON.parse(hint.dataset.neoTarget!)[1]),
    ).toEqual([20, 50]);
    expect(createRange).toHaveBeenCalledTimes(1);

    second.top = 80;
    setFlashQuery(created.bodyChildren, 'target');
    expect(
      flashHints(created.bodyChildren).map((hint) => JSON.parse(hint.dataset.neoTarget!)[1]),
    ).toEqual([20, 80]);
    expect(createRange).toHaveBeenCalledTimes(2);
  });

  it('takes a fresh text snapshot on reopening even when the view and text node are unchanged', () => {
    const created = createFlashWindow([{ value: 'old target', left: 20, top: 20 }]);
    const { flash, activations } = createFlash();
    flash.open(created.pdfWindow, 'visual-start');
    setFlashQuery(created.bodyChildren, 'old');
    flash.cancel();

    const node = created.spans[0]!.node;
    node.data = 'new target';
    flash.open(created.pdfWindow, 'visual-start');
    setFlashQuery(created.bodyChildren, 'old');
    expect(flashHints(created.bodyChildren)).toHaveLength(0);
    setFlashQuery(created.bodyChildren, 'new');
    flash.handleKey(flashKey('Enter'), created.pdfWindow);
    expect(activations[0]?.target).toEqual({
      start: { textNode: node, offset: 0 },
      end: { textNode: node, offset: 3 },
    });
  });

  it('supports fixed-width multi-character labels and Backspace out of label input', () => {
    const created = createFlashWindow(
      Array.from({ length: 30 }, (_, index) => ({
        value: 'target',
        left: 20 + (index % 6) * 90,
        top: 20 + Math.floor(index / 6) * 24,
      })),
    );
    const { flash, activations } = createFlash();
    flash.open(created.pdfWindow, 'visual-start');
    for (const key of 'target') typeFlashKey(flash, created, key);

    const firstLabel = flashHints(created.bodyChildren)[0]?.textContent;
    expect(firstLabel).toMatch(/^[A-Z]{2}$/);
    const firstKey = firstLabel![0]!;
    flash.handleKey(flashKey(firstKey), created.pdfWindow);
    expect(activations).toHaveLength(0);
    expect(flashPrompt(created.bodyChildren)?.textContent).toContain(`${firstKey}…`);
    expect(flashPrompt(created.bodyChildren)?.textContent).not.toContain('Enter');

    flash.handleKey(flashKey('Backspace'), created.pdfWindow);
    expect(flashHints(created.bodyChildren).filter((hint) => !hint.hidden)).toHaveLength(30);
    expect(flashPrompt(created.bodyChildren)?.textContent).toContain('30 matches');
  });

  it('assigns unique three-letter labels when only one first letter cannot extend the query', () => {
    const words = [...'bcdefghijklmnopqrstuvwxyz'].map((letter) => `zx${letter}`);
    words.push('zx', 'zx');
    const created = createFlashWindow(
      words.map((value, index) => ({
        value,
        left: 20 + (index % 6) * 90,
        top: 20 + Math.floor(index / 6) * 24,
      })),
    );
    const { flash, activations } = createFlash();
    flash.open(created.pdfWindow, 'visual-start');
    setFlashQuery(created.bodyChildren, 'zx');

    const labels = flashHints(created.bodyChildren).map((hint) => hint.textContent!);
    expect(labels).toHaveLength(27);
    expect(new Set(labels).size).toBe(27);
    for (const label of labels) expect(label).toMatch(/^A[A-Z]{2}$/);
    for (const key of labels[26]!) flash.handleKey(flashKey(key), created.pdfWindow);
    expect(activations).toHaveLength(1);
  });

  it('lets Enter choose the nearest currently labeled endpoint', () => {
    const created = createFlashWindow(
      [
        { value: 'target far', left: 500, top: 300 },
        { value: 'target near', left: 30, top: 30 },
      ],
      1,
    );
    const { flash, activations } = createFlash();
    flash.open(created.pdfWindow, 'visual-end');
    for (const key of 'target') typeFlashKey(flash, created, key);

    flash.handleKey(flashKey('Enter'), created.pdfWindow);

    expect(activations).toHaveLength(1);
    expect(activations[0]?.intent).toBe('visual-end');
    expect(activations[0]?.target.start.textNode).toBe(created.spans[1]?.node);
    expect(activations[0]?.target.end.offset).toBe(6);
  });

  it('commits CJK IME text through the real input without leaking candidate keys', () => {
    const created = createFlashWindow([{ value: '机器学习 方法', left: 20, top: 20 }]);
    const { flash, activations } = createFlash();
    flash.open(created.pdfWindow, 'visual-start');
    const input = flashInput(created.bodyChildren);
    if (!input) throw new Error('Expected Flash input');

    input.emit('compositionstart');
    input.value = 'jiqi';
    input.emit('input', { isComposing: true } as unknown as Partial<Event>);
    expect(flashHints(created.bodyChildren)).toHaveLength(0);

    const enter = flashKey('Enter', input, { isComposing: true, keyCode: 229 });
    flash.handleKey(enter, created.pdfWindow);
    expect(enter.preventDefault).not.toHaveBeenCalled();
    expect(activations).toHaveLength(0);

    input.value = '机器';
    input.emit('compositionend');
    input.emit('input', { isComposing: false } as unknown as Partial<Event>);
    expect(flashInput(created.bodyChildren)?.value).toBe('机器');
    expect(flashHints(created.bodyChildren)).toHaveLength(1);
  });

  it('leaves Backspace to the browser input instead of slicing UTF-16 query text', () => {
    const created = createFlashWindow([{ value: '😀 emoji', left: 20, top: 20 }]);
    const { flash } = createFlash();
    flash.open(created.pdfWindow, 'visual-start');
    setFlashQuery(created.bodyChildren, '😀');
    const input = flashInput(created.bodyChildren);
    if (!input) throw new Error('Expected Flash input');

    const backspace = flashKey('Backspace', input);
    flash.handleKey(backspace, created.pdfWindow);
    expect(backspace.preventDefault).not.toHaveBeenCalled();
    input.value = '';
    input.emit('input', { isComposing: false } as unknown as Partial<Event>);
    expect(flashPrompt(created.bodyChildren)?.textContent).toContain('Type a word you can see');
  });

  it('cancels instead of reindexing when the viewport changes', () => {
    const created = createFlashWindow([{ value: 'visible text', left: 20, top: 20 }]);
    const { flash } = createFlash();
    flash.open(created.pdfWindow, 'visual-start');
    expect(flash.isOpen).toBe(true);

    flash.onViewportChange(created.pdfWindow);

    expect(flash.isOpen).toBe(false);
    expect(created.bodyChildren).toHaveLength(0);
  });

  it('rejects a queued Enter from the old document but accepts another wrapper of the current one', () => {
    const created = createFlashWindow([{ value: 'target', left: 20, top: 20 }]);
    const { flash, activations } = createFlash();
    flash.open(created.pdfWindow, 'visual-start');
    setFlashQuery(created.bodyChildren, 'target');
    const wrapper = {};
    Reflect.set(Components.utils, 'waiveXrays', (value: object) =>
      value === wrapper ? created.pdfWindow.document : value,
    );
    const enter = (ownerDocument: object) =>
      flashKey('Enter', { ownerDocument } as unknown as Node);
    const late = enter({});
    expect(flash.handleKey(late, created.pdfWindow)).toBe(false);
    expect(late.preventDefault).not.toHaveBeenCalled();
    expect(activations).toEqual([]);
    expect(flash.handleKey(enter(wrapper), created.pdfWindow)).toBe(true);
    expect(activations).toHaveLength(1);
    expect(activations[0]?.target.start.textNode).toBe(created.spans[0]?.node);
  });

  it('cancels and yields an event that arrives from another split view', () => {
    const primary = createFlashWindow([{ value: 'primary', left: 20, top: 20 }]);
    const secondary = createFlashWindow([{ value: 'secondary', left: 20, top: 20 }]);
    const { flash } = createFlash();
    flash.open(primary.pdfWindow, 'visual-end');
    const event = flashKey('j');

    expect(flash.handleKey(event, secondary.pdfWindow)).toBe(false);
    expect(event.preventDefault).not.toHaveBeenCalled();
    expect(flash.isOpen).toBe(false);
  });

  it('retires dead Flash input and badges without blocking a new view selection', () => {
    const retired = createFlashWindow([{ value: 'target', left: 20, top: 20 }]);
    const current = createFlashWindow([{ value: 'target new', left: 20, top: 20 }]);
    const { flash, activations } = createFlash();
    flash.open(retired.pdfWindow, 'visual-start');
    setFlashQuery(retired.bodyChildren, 'target');
    const input = flashInput(retired.bodyChildren)!;
    const queuedInput = input.listeners.get('input')![0]!;
    const dead = new Set<object>([retired.pdfWindow, ...retired.bodyChildren]);
    Reflect.set(globalThis, 'Components', {
      utils: { isDeadWrapper: (value: object) => dead.has(value) },
    });
    for (const element of retired.bodyChildren) {
      Reflect.set(element, 'remove', () => {
        throw new TypeError("can't access dead object");
      });
    }
    Reflect.set(input, 'removeEventListener', () => {
      throw new TypeError("can't access dead object");
    });
    Object.defineProperty(input, 'value', {
      get: () => {
        throw new TypeError("can't access dead object");
      },
    });

    queuedInput({ target: input } as unknown as Event);
    flash.releaseView(retired.pdfWindow);
    expect(flash.isOpen).toBe(false);
    flash.open(current.pdfWindow, 'visual-start');
    setFlashQuery(current.bodyChildren, 'target');
    flash.handleKey(flashKey('Enter'), current.pdfWindow);
    expect(activations[0]?.target.start.textNode).toBe(current.spans[0]?.node);
    expect(activations[0]?.target.end.offset).toBe(6);
  });

  it('ignores retired input and composition callbacks after a new invocation opens', () => {
    const retired = createFlashWindow([{ value: 'old', left: 20, top: 20 }]);
    const current = createFlashWindow([{ value: 'target taro', left: 20, top: 20 }]);
    const { flash, activations } = createFlash();
    flash.open(retired.pdfWindow, 'visual-start');
    const oldInput = flashInput(retired.bodyChildren)!;
    const queuedInput = oldInput.listeners.get('input')![0]!;
    const queuedComposition = oldInput.listeners.get('compositionstart')![0]!;
    flash.cancel();
    flash.open(current.pdfWindow, 'visual-start');
    setFlashQuery(current.bodyChildren, 'target');

    oldInput.value = 'old';
    queuedInput({ target: oldInput } as unknown as Event);
    expect(flashPrompt(current.bodyChildren)?.textContent).toContain('Enter to select the match');
    queuedComposition({ target: oldInput } as unknown as Event);
    setFlashQuery(current.bodyChildren, 'tar');
    expect(flashPrompt(current.bodyChildren)?.textContent).toContain('2 matches');
    flash.handleKey(flashKey('Enter'), current.pdfWindow);
    expect(activations[0]?.target.start.textNode).toBe(current.spans[0]?.node);
    expect(activations[0]?.target.end.offset).toBe(6);
  });

  it('keeps unexpected live DOM failures observable while retiring input ownership', () => {
    const created = createFlashWindow([{ value: 'target', left: 20, top: 20 }]);
    const { flash } = createFlash();
    flash.open(created.pdfWindow, 'visual-start');
    setFlashQuery(created.bodyChildren, 'target');
    const input = flashInput(created.bodyChildren)!;
    const prompt = flashPrompt(created.bodyChildren)!;
    const failure = new Error('unexpected live DOM failure');
    Reflect.set(flashHints(created.bodyChildren)[0]!, 'remove', () => {
      throw failure;
    });

    expect(() => flash.cancel()).toThrow(failure);
    expect(flash.isOpen).toBe(false);
    expect(input.listeners.get('input')).toEqual([]);
    expect(created.bodyChildren).not.toContain(prompt);
  });
  it('ignores queued callbacks once the exact view is no longer current', () => {
    const created = createFlashWindow([{ value: 'target', left: 20, top: 20 }]);
    let current = true;
    const { flash, activations } = createFlash(() => current);
    flash.open(created.pdfWindow, 'visual-start');
    const input = flashInput(created.bodyChildren)!;
    const queuedInput = input.listeners.get('input')![0]!;
    const queuedStart = input.listeners.get('compositionstart')![0]!;
    current = false;
    input.value = 'target';
    queuedStart({ target: input } as unknown as Event);
    queuedInput({ target: input } as unknown as Event);
    expect(flashHints(created.bodyChildren)).toHaveLength(0);
    expect(flash.handleKey(flashKey('Enter'), created.pdfWindow)).toBe(false);
    expect(activations).toHaveLength(0);
    expect(created.bodyChildren).toHaveLength(0);
  });

  it('removes a root appended after its opening was reentrantly cancelled', () => {
    const created = createFlashWindow([{ value: 'target', left: 20, top: 20 }]);
    const { flash } = createFlash();
    const body = created.pdfWindow.document.body;
    const append = body.appendChild.bind(body);
    Reflect.set(body, 'appendChild', (element: HTMLElement) => {
      flash.cancel();
      return append(element);
    });
    flash.open(created.pdfWindow, 'visual-start');
    expect(flash.isOpen).toBe(false);
    expect(created.bodyChildren).toHaveLength(0);
  });

  it('drains all badges and input listeners while preserving the first cleanup error', () => {
    const created = createFlashWindow([
      { value: 'target', left: 20, top: 20 },
      { value: 'target', left: 20, top: 50 },
    ]);
    const { flash } = createFlash();
    flash.open(created.pdfWindow, 'visual-start');
    setFlashQuery(created.bodyChildren, 'target');
    const hints = flashHints(created.bodyChildren);
    const input = flashInput(created.bodyChildren)!;
    const first = new Error('first');
    Reflect.set(hints[0]!, 'remove', () => {
      throw first;
    });
    Reflect.set(input, 'removeEventListener', () => {
      throw new Error('listener');
    });
    expect(() => flash.cancel()).toThrow(first);
    expect(created.bodyChildren).not.toContain(hints[1]);
    expect(created.bodyChildren).not.toContain(input);
    expect(flash.isOpen).toBe(false);
  });

  it('cleans a partially registered input when acquisition fails', () => {
    const created = createFlashWindow([{ value: 'target', left: 20, top: 20 }]);
    const { flash, statuses } = createFlash();
    const document = created.pdfWindow.document;
    const createElement = document.createElement.bind(document);
    let input: HTMLInputElement | null = null;
    const removed = vi.fn();
    Reflect.set(document, 'createElement', (tag: string) => {
      const element = createElement(tag);
      if (tag === 'input') {
        input = element as HTMLInputElement;
        const add = input.addEventListener.bind(input);
        const remove = input.removeEventListener.bind(input);
        Reflect.set(input, 'removeEventListener', (type: string, listener: EventListener) => {
          removed(type);
          remove(type, listener);
        });
        Reflect.set(input, 'addEventListener', (type: string, listener: EventListener) => {
          add(type, listener);
          if (type === 'compositionend') throw new Error('registration failed');
        });
      }
      return element;
    });
    flash.open(created.pdfWindow, 'visual-start');
    expect(statuses).toContain('Word selection is unavailable');
    expect(flash.isOpen).toBe(false);
    expect(created.bodyChildren).toHaveLength(0);
    expect(input).not.toBeNull();
    expect(removed).toHaveBeenCalledWith('compositionstart');
  });
  it('rejects queued input when the native view changes on the same window', () => {
    const created = createFlashWindow([{ value: 'target', left: 20, top: 20 }]);
    let view = 0;
    const { flash, activations } = createFlash(
      () => true,
      () => {
        const captured = view;
        return () => captured === view;
      },
    );
    flash.open(created.pdfWindow, 'visual-start');
    const input = flashInput(created.bodyChildren)!;
    const queuedInput = input.listeners.get('input')![0]!;
    const queuedStart = input.listeners.get('compositionstart')![0]!;
    view += 1;
    input.value = 'target';
    queuedStart({ target: input } as unknown as Event);
    queuedInput({ target: input } as unknown as Event);
    expect(flashHints(created.bodyChildren)).toHaveLength(0);
    expect(flash.handleKey(flashKey('Enter'), created.pdfWindow)).toBe(false);
    expect(activations).toHaveLength(0);
    expect(created.bodyChildren).toHaveLength(0);
  });

  it('keeps only the newer badges when removing an old badge reenters query rendering', () => {
    const created = createFlashWindow([{ value: 'first target', left: 20, top: 20 }]);
    const { flash, activations } = createFlash();
    flash.open(created.pdfWindow, 'visual-start');
    setFlashQuery(created.bodyChildren, 'first');
    const [hint] = flashHints(created.bodyChildren);
    const remove = hint!.remove.bind(hint);
    Reflect.set(hint!, 'remove', () => {
      remove();
      setFlashQuery(created.bodyChildren, 'target');
    });

    setFlashQuery(created.bodyChildren, 'missing');
    expect(flashHints(created.bodyChildren)).toHaveLength(1);
    expect(flashPrompt(created.bodyChildren)?.textContent).toContain('Enter to select the match');
    flash.handleKey(flashKey('Enter'), created.pdfWindow);
    expect(activations[0]?.target.start.offset).toBe(6);
  });

  it('removes a late badge appended after a newer query rendered in the same Flash', () => {
    const created = createFlashWindow([{ value: 'first target', left: 20, top: 20 }]);
    const { flash, activations } = createFlash();
    flash.open(created.pdfWindow, 'visual-start');
    const [root] = created.bodyChildren;
    const append = root!.appendChild.bind(root);
    vi.spyOn(root!, 'appendChild').mockImplementationOnce((badge) => {
      setFlashQuery(created.bodyChildren, 'target');
      return append(badge);
    });

    setFlashQuery(created.bodyChildren, 'first');
    expect(flashHints(created.bodyChildren)).toHaveLength(1);
    flash.handleKey(flashKey('Enter'), created.pdfWindow);
    expect(activations[0]?.target.start.offset).toBe(6);
  });

  it('does not confirm a newer query when Enter consumption reenters input', () => {
    const created = createFlashWindow([{ value: 'first target', left: 20, top: 20 }]);
    const { flash, activations } = createFlash();
    flash.open(created.pdfWindow, 'visual-start');
    setFlashQuery(created.bodyChildren, 'first');
    const enter = flashKey('Enter');
    vi.mocked(enter.preventDefault).mockImplementation(() => {
      setFlashQuery(created.bodyChildren, 'target');
    });

    flash.handleKey(enter, created.pdfWindow);
    expect(activations).toEqual([]);
    expect(flashHints(created.bodyChildren)).toHaveLength(1);
    flash.handleKey(flashKey('Enter'), created.pdfWindow);
    expect(activations[0]?.target.start.offset).toBe(6);
  });

  it('does not focus a window after Escape cleanup opens a successor', () => {
    const created = createFlashWindow([{ value: 'target', left: 20, top: 20 }]);
    const { flash } = createFlash();
    flash.open(created.pdfWindow, 'visual-start');
    const input = flashInput(created.bodyChildren)!;
    const remove = input.remove.bind(input);
    Reflect.set(input, 'remove', () => {
      remove();
      flash.open(created.pdfWindow, 'visual-end');
    });
    flash.handleKey(flashKey('Escape'), created.pdfWindow);
    expect(created.pdfWindow.focus).not.toHaveBeenCalled();
    expect(flash.isOpen).toBe(true);
    expect(flashPrompt(created.bodyChildren)?.textContent).toContain(
      'Choose where the selection ends',
    );
  });

  it('does not publish a failed refresh status after cleanup opens a successor', () => {
    const created = createFlashWindow([{ value: 'target', left: 20, top: 20 }]);
    const { flash, statuses } = createFlash();
    flash.open(created.pdfWindow, 'visual-start');
    const input = flashInput(created.bodyChildren)!;
    const remove = input.remove.bind(input);
    Reflect.set(input, 'remove', () => {
      remove();
      flash.open(created.pdfWindow, 'visual-end');
    });
    const document = created.pdfWindow.document;
    const create = document.createElement.bind(document);
    Reflect.set(document, 'createElement', (tag: string) => {
      if (tag === 'span') throw new Error('badge failed');
      return create(tag);
    });
    setFlashQuery(created.bodyChildren, 'target');
    expect(statuses).not.toContain('Word selection is unavailable');
    expect(flashPrompt(created.bodyChildren)?.textContent).toContain(
      'Choose where the selection ends',
    );
  });
});
