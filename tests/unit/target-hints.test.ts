import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ReaderTargetHints,
  type ReaderHintTarget,
} from '../../src/modules/reader-hints/target-hints';
import type { PdfWindow, ReaderViewRuntime } from '../../src/reader/types';

const originalComponents = Reflect.get(globalThis, 'Components');
beforeEach(() => Reflect.set(globalThis, 'Components', { utils: { isDeadWrapper: () => false } }));
afterEach(() => {
  if (originalComponents === undefined) Reflect.deleteProperty(globalThis, 'Components');
  else Reflect.set(globalThis, 'Components', originalComponents);
});

function host() {
  const roots: HTMLElement[] = [];
  const document = {
    documentElement: { clientWidth: 800, clientHeight: 600 },
    body: { appendChild: (node: HTMLElement) => roots.push(node) },
    querySelectorAll: () => [],
    createElement: () => {
      const children: HTMLElement[] = [];
      const node = {
        className: '',
        dataset: {} as Record<string, string>,
        children,
        appendChild: (child: HTMLElement) => children.push(child),
        hidden: false,
        textContent: '',
        style: { cssText: '', left: '', top: '' },
        getBoundingClientRect: (): DOMRect => {
          const width = node.textContent.length * 7 + 8;
          const left = Number.parseFloat(node.style.left) || 0;
          const top = Number.parseFloat(node.style.top) || 0;
          return { left, top, right: left + width, bottom: top + 16, width, height: 16 } as DOMRect;
        },
        remove: () => {
          const index = roots.indexOf(node as unknown as HTMLElement);
          if (index >= 0) roots.splice(index, 1);
        },
      };
      return node;
    },
  };
  const window = {
    document,
    innerWidth: 800,
    innerHeight: 600,
    focus: vi.fn(),
    requestAnimationFrame: vi.fn(),
    cancelAnimationFrame: vi.fn(),
  } as unknown as PdfWindow;
  const choose = vi.fn();
  const view = {} as ReaderViewRuntime;
  const registered = new Set<HTMLElement>();
  const themeRoot = vi.fn((root: HTMLElement) => {
    registered.add(root);
    return () => {
      registered.delete(root);
    };
  });
  const hints = new ReaderTargetHints<string>({
    isCurrent: () => true,
    viewForWindow: () => view,
    themeRoot,
    choose: (value, source) => choose(source.window, value),
    text: () => '',
    showStatus: vi.fn(),
    debug: vi.fn(),
    diagnostic: vi.fn(),
  });
  const press = (key: string) =>
    hints.handleKey(
      {
        key,
        target: null,
        preventDefault: vi.fn(),
        stopImmediatePropagation: vi.fn(),
      } as unknown as KeyboardEvent,
      window,
    );
  return {
    get nodes() {
      return roots.flatMap((root) => Array.from(root.children) as HTMLElement[]);
    },
    window,
    view,
    hints,
    roots,
    registered,
    themeRoot,
    open: (targets: readonly ReaderHintTarget<string>[]) =>
      hints.open('copy', window, () => targets),
    close: () => hints.close(),
    choose,
    press,
  };
}

describe('grouped Reader target hints', () => {
  it('keeps excerpt/comment labels adjacent while avoiding an overlapping identifier and choosing only the requested role', () => {
    const created = host();
    const rect = [100, 100, 300, 120];
    created.open([
      {
        value: 'Full excerpt containing 10.1000/Alpha',
        caption: 'Excerpt',
        group: 'annotation',
        rect,
        currentRect: () => rect,
      },
      {
        value: 'Comment body',
        caption: 'Comment',
        group: 'annotation',
        rect,
        currentRect: () => rect,
      },
      { value: '10.1000/Alpha', caption: 'DOI', rect, currentRect: () => rect },
    ]);
    const [excerpt, comment, doi] = created.nodes;
    const first = excerpt!.getBoundingClientRect(),
      second = comment!.getBoundingClientRect(),
      third = doi!.getBoundingClientRect();
    expect(second.top).toBe(first.top);
    expect(second.left).toBeGreaterThanOrEqual(first.right);
    expect(third.bottom <= first.top || third.top >= first.bottom).toBe(true);
    created.press(comment!.textContent!.split(' ')[0]!);
    expect(created.choose).toHaveBeenCalledExactlyOnceWith(created.window, 'Comment body');
    expect(created.nodes).toEqual([]);
  });

  it('refuses an annotation role whose shared source becomes stale before confirmation', () => {
    const created = host();
    const rect = [100, 100, 300, 120];
    let current = true;
    const currentRect = () => (current ? rect : null);
    created.open([
      { value: 'Old excerpt', caption: 'Excerpt', group: 'annotation', rect, currentRect },
      { value: 'Old comment', caption: 'Comment', group: 'annotation', rect, currentRect },
    ]);
    const label = created.nodes[1]!.textContent!.split(' ')[0]!;
    current = false;
    created.press(label);
    expect(created.choose).not.toHaveBeenCalled();
    created.press('Escape');
    expect(created.nodes).toEqual([]);
  });

  it('keeps every role visible without overlap when a short pane exhausts one label column', () => {
    const created = host();
    Reflect.set(created.window, 'innerHeight', 100);
    const targets = Array.from({ length: 6 }, (_, index) => {
      const top = 10 + index * 14;
      const rect = [100, top, 260, top + 10];
      return ['Excerpt', 'Comment'].map((caption) => ({
        value: `${index}:${caption}`,
        caption,
        group: `annotation-${index}`,
        rect,
        currentRect: () => rect,
      }));
    }).flat();
    created.open(targets);
    const boxes = created.nodes.map((node) => node.getBoundingClientRect());
    expect(boxes).toHaveLength(targets.length);
    for (let index = 0; index < boxes.length; index++) {
      const box = boxes[index]!;
      expect(box.left >= 0 && box.top >= 0 && box.right <= 800 && box.bottom <= 100).toBe(true);
      for (const other of boxes.slice(index + 1)) {
        expect(
          box.right <= other.left ||
            box.left >= other.right ||
            box.bottom <= other.top ||
            box.top >= other.bottom,
        ).toBe(true);
      }
    }
    created.close();
  });

  it('keeps remaining copy roles in their original positions during narrowing and Backspace', () => {
    const created = host();
    const rect = [100, 200, 140, 212];
    created.open(
      Array.from({ length: 28 }, (_, value) => ({
        value: String(value),
        caption: 'Comment',
        rect,
        currentRect: () => rect,
      })),
    );
    const centers = new Map(created.nodes.map((node) => [node, [node.style.left, node.style.top]]));
    created.press('s');
    const matching = created.nodes.filter((node) => !node.hidden);
    expect(matching.map((node) => node.textContent?.split(' ')[0])).toEqual(['SA', 'SS']);
    for (const node of matching)
      expect([node.style.left, node.style.top]).toEqual(centers.get(node));
    created.press('Backspace');
    expect(created.nodes.filter((node) => !node.hidden)).toHaveLength(28);
    created.press('s');
    created.press('a');
    expect(created.choose).toHaveBeenCalledExactlyOnceWith(created.window, '26');
    expect(created.nodes).toEqual([]);
  });
});

it('releases an old destination cue without overwriting the cue acquired during its cleanup', () => {
  vi.useFakeTimers();
  const created = host();
  const { window, view, hints, roots, registered, themeRoot } = created;
  const source = { window, document: window.document, view };
  const position = { pageIndex: 0, rects: [[20, 30, 60, 40]] };
  const show = () => hints.showCue(source, position, () => true);
  const frames = vi.mocked(window.requestAnimationFrame);
  frames.mockReturnValueOnce(1).mockReturnValueOnce(2);
  themeRoot.mockImplementationOnce((root) => {
    registered.add(root);
    return () => {
      registered.delete(root);
      show();
    };
  });

  try {
    show();
    const [old] = roots;
    show();
    const [successor] = roots;
    expect(successor).not.toBe(old);
    expect(successor?.dataset.zoteroNeoDestinationCue).toBe('1');
    expect(roots).toEqual([successor]);
    expect(registered).toEqual(new Set([successor]));
    expect(window.cancelAnimationFrame).toHaveBeenCalledExactlyOnceWith(1);
    expect(vi.getTimerCount()).toBe(1);
    vi.advanceTimersByTime(2000);
    expect(roots).toEqual([]);
    expect(registered.size).toBe(0);
    expect(window.cancelAnimationFrame).toHaveBeenLastCalledWith(2);
  } finally {
    hints.close();
    vi.useRealTimers();
  }
});
