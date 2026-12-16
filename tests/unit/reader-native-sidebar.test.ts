import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ReaderNativeSidebar } from '../../src/modules/reader-navigation/native-sidebar';
import { ReaderMarks } from '../../src/modules/reader-navigation/marks';
import { ReaderCaptionTargets } from '../../src/modules/reader-navigation/caption-targets';
import { DEFAULT_BINDING_SNAPSHOT, resolveBindings } from '../../src/input/bindings';
import type { BindingSnapshot } from '../../src/core/binding-types';
import { ModuleHost } from '../../src/core/module-host';
import type { PdfWindow, ReaderRuntime } from '../../src/reader/types';
import type { ReaderNativeOutlineEntry } from '../../src/toolkit/reader';

const nativeMount = vi.hoisted(() => ({ deferred: false, pending: [] as (() => void)[] }));

vi.mock('../../src/platform/native-ui', () => ({
  mountNativeReactView: (options: {
    root: HTMLElement;
    model: { kind: 'marks' | 'captions'; label: string; open: boolean };
  }) => {
    let disposed = false;
    const render = () => {
      if (disposed) return;
      const details = options.root.ownerDocument.createElement('details');
      details.open = options.model.open;
      const summary = options.root.ownerDocument.createElement('summary');
      summary.textContent = options.model.label;
      details.appendChild(summary);
      options.root.replaceChildren(details);
    };
    const { promise: ready, resolve } = Promise.withResolvers<void>();
    if (nativeMount.deferred)
      nativeMount.pending.push(() => {
        render();
        resolve();
      });
    else {
      render();
      resolve();
    }
    return {
      ready,
      update: () => {},
      getElement: () => null,
      dispose: () => {
        disposed = true;
        options.root.replaceChildren();
      },
    };
  },
}));

const originalComponents = Reflect.get(globalThis, 'Components');
beforeEach(() => {
  nativeMount.deferred = false;
  nativeMount.pending.length = 0;
  vi.useFakeTimers();
});
afterEach(() => {
  if (originalComponents === undefined) Reflect.deleteProperty(globalThis, 'Components');
  else Reflect.set(globalThis, 'Components', originalComponents);
  vi.useRealTimers();
});

/** Native DOM boundary only: production sidebar and common matcher run unchanged. */
function harness(
  bindings: BindingSnapshot = DEFAULT_BINDING_SNAPSHOT,
  options: {
    readonly onDocumentAction?: (
      action: 'prevHeading' | 'nextHeading',
      pdfWindow: PdfWindow,
    ) => boolean;
    readonly themeRoot?: () => () => void;
  } = {},
) {
  const listeners: Record<string, EventListener[]> = {};
  let mutation: () => void = () => {};
  const nodes: Node[] = [];
  const styles: Node[] = [];
  const document = {
    body: {},
    activeElement: null as Node | null,
    createElement: (name: string) => new Node(name),
    getElementById: (id: string) =>
      nodes.find((node) => node.id === id && node.parentElement !== null) ?? null,
    querySelector: (selector: string) => nodes.find((node) => node.matches(selector)) ?? null,
    addEventListener: (name: string, callback: EventListener) =>
      (listeners[name] ??= []).push(callback),
    removeEventListener: (name: string, callback: EventListener) => {
      listeners[name] = (listeners[name] ?? []).filter((entry) => entry !== callback);
    },
    head: {
      appendChild: (node: Node) => {
        styles.push(node);
        return node;
      },
    },
  };
  class Node {
    readonly localName: string;
    readonly tagName: string;
    readonly ownerDocument = document;
    readonly attributes = new Map<string, string>();
    readonly dataset: Record<string, string> = {};
    readonly children: Node[] = [];
    parentElement: Node | null = null;
    get isConnected(): boolean {
      return this === sidebarRoot || !!this.parentElement?.isConnected;
    }
    id = '';
    className = '';
    textContent = '';
    tabIndex = -1;
    open = true;
    type = '';
    isContentEditable = false;
    readonly classList = { contains: (name: string) => this.className.split(' ').includes(name) };
    readonly click = vi.fn();
    readonly toggles: EventListener[] = [];
    emitToggle() {
      for (let node: Node | null = this; node; node = node.parentElement)
        for (const callback of node.toggles) callback({ target: this } as unknown as Event);
    }
    readonly dispatchEvent = vi.fn((event: { key: string }) => {
      if (this.id === 'outlineView' && event.key === 'ArrowDown') nativeNavigate();
      return true;
    });
    constructor(name: string) {
      this.localName = name;
      this.tagName = name.toUpperCase();
      nodes.push(this);
    }
    matches(selector: string): boolean {
      return selector.split(',').some((part) => {
        const tokens = part.trim().split(/\s+/);
        const simple = (node: Node, token: string): boolean => {
          const tag = /^[a-z]+/i.exec(token)?.[0];
          if (tag && node.localName !== tag.toLowerCase()) return false;
          const id = /#([\w-]+)/.exec(token)?.[1];
          if (id && node.id !== id) return false;
          for (const name of token.matchAll(/\.([\w-]+)/g))
            if (!node.classList.contains(name[1])) return false;
          for (const attr of token.matchAll(/\[([\w-]+)(?:="([^"]*)")?\]/g)) {
            const name = attr[1];
            const value = name.startsWith('data-')
              ? node.dataset[
                  name.slice(5).replace(/-([a-z])/g, (_, letter: string) => letter.toUpperCase())
                ]
              : node.getAttribute(name);
            if (value == null || (attr[2] !== undefined && value !== attr[2])) return false;
          }
          return true;
        };
        if (!simple(this, tokens.pop()!)) return false;
        let ancestor = this.parentElement;
        while (tokens.length) {
          const token = tokens.pop()!;
          while (ancestor && !simple(ancestor, token)) ancestor = ancestor.parentElement;
          if (!ancestor) return false;
          ancestor = ancestor.parentElement;
        }
        return true;
      });
    }
    closest(selector: string): Node | null {
      return this.matches(selector) ? this : (this.parentElement?.closest(selector) ?? null);
    }
    contains(node: Node): boolean {
      return node === this || this.children.some((child) => child.contains(node));
    }
    querySelector(selector: string): Node | null {
      return (
        nodes.find((node) => node !== this && this.contains(node) && node.matches(selector)) ?? null
      );
    }
    querySelectorAll(selector: string) {
      const result = nodes.filter(
        (node) => node !== this && this.contains(node) && node.matches(selector),
      );
      return Object.assign(result, { item: (index: number) => result[index] ?? null });
    }
    get nextSibling(): Node | null {
      if (!this.parentElement) return null;
      return this.parentElement.children[this.parentElement.children.indexOf(this) + 1] ?? null;
    }
    get previousSibling(): Node | null {
      if (!this.parentElement) return null;
      return this.parentElement.children[this.parentElement.children.indexOf(this) - 1] ?? null;
    }
    appendChild(node: Node) {
      node.remove();
      node.parentElement = this;
      this.children.push(node);
      return node;
    }
    append(...children: Node[]) {
      for (const child of children) this.appendChild(child);
    }
    insertBefore(node: Node, reference: Node | null) {
      node.remove();
      const index = reference ? this.children.indexOf(reference) : this.children.length;
      node.parentElement = this;
      this.children.splice(index < 0 ? this.children.length : index, 0, node);
      return node;
    }
    replaceChildren(...children: Node[]) {
      for (const old of this.children) old.parentElement = null;
      this.children.length = 0;
      this.append(...children);
    }
    setAttribute(name: string, value: string) {
      this.attributes.set(name, value);
      if (name.startsWith('data-'))
        this.dataset[
          name.slice(5).replace(/-([a-z])/g, (_, letter: string) => letter.toUpperCase())
        ] = value;
    }
    getAttribute(name: string) {
      return this.attributes.get(name) ?? null;
    }
    hasAttribute(name: string) {
      return this.attributes.has(name);
    }
    removeAttribute(name: string) {
      this.attributes.delete(name);
      if (name.startsWith('data-'))
        delete this.dataset[
          name.slice(5).replace(/-([a-z])/g, (_, letter: string) => letter.toUpperCase())
        ];
    }
    addEventListener(name: string, callback: EventListener) {
      if (name === 'toggle') this.toggles.push(callback);
    }
    removeEventListener(name: string, callback: EventListener) {
      if (name !== 'toggle') return;
      const index = this.toggles.indexOf(callback);
      if (index >= 0) this.toggles.splice(index, 1);
    }
    remove() {
      if (this.parentElement)
        this.parentElement.children.splice(this.parentElement.children.indexOf(this), 1);
      this.parentElement = null;
      const styleIndex = styles.indexOf(this);
      if (styleIndex !== -1) styles.splice(styleIndex, 1);
    }
    focus() {
      document.activeElement = this;
      for (const callback of listeners.focusin ?? [])
        callback({ target: this } as unknown as Event);
    }
  }
  const nativeNavigate = vi.fn();
  const sidebarRoot = new Node('div');
  sidebarRoot.id = 'sidebarContainer';
  const wrapper = new Node('div');
  wrapper.className = 'viewWrapper';
  sidebarRoot.appendChild(wrapper);
  const outline = new Node('div');
  outline.id = 'outlineView';
  wrapper.appendChild(outline);
  const row = new Node('div');
  row.className = 'item active';
  outline.appendChild(row);
  const annotations = new Node('div');
  annotations.id = 'annotationsView';
  annotations.className = 'viewWrapper';
  sidebarRoot.appendChild(annotations);
  const annotation = new Node('div');
  annotation.className = 'annotation selected';
  annotations.appendChild(annotation);
  const thumbnails = new Node('div');
  thumbnails.id = 'thumbnailsView';
  sidebarRoot.appendChild(thumbnails);
  const thumbnailList = new Node('div');
  thumbnailList.className = 'thumbnails';
  thumbnails.appendChild(thumbnailList);
  const state = {
    sidebarOpen: false,
    sidebarView: 'outline' as 'outline' | 'annotations' | 'thumbnails',
    outline: [] as readonly ReaderNativeOutlineEntry[] | null,
    pageLabels: [],
  };
  const renderOutlineRows = (entries: readonly ReaderNativeOutlineEntry[]) => {
    outline.replaceChildren();
    let rowIndex = 0;
    const visit = (items: readonly ReaderNativeOutlineEntry[]) => {
      for (const entry of items) {
        const container = new Node('div');
        container.id = `outline-${rowIndex++}`;
        const item = new Node('div');
        item.className = 'item';
        const title = new Node('span');
        title.className = 'title';
        title.textContent = entry.title;
        item.appendChild(title);
        container.appendChild(item);
        outline.appendChild(container);
        if (entry.expanded && entry.items) visit(entry.items);
      }
    };
    visit(entries);
  };
  const window = {
    document,
    KeyboardEvent: class {
      readonly key: string;
      constructor(_type: string, options: { key: string }) {
        this.key = options.key;
      }
    },
    MutationObserver: class {
      constructor(callback: (records: MutationRecord[]) => void) {
        mutation = () => callback([]);
      }
      observe() {}
      disconnect() {}
    },
  };
  const pdf = { document: {}, focus: vi.fn() } as unknown as PdfWindow;
  let currentPdfWindow: PdfWindow | null = pdf;
  let current = true;
  let pendingView: typeof state.sidebarView | undefined;
  let deferView = false;
  const showPane = (view: typeof state.sidebarView) => {
    state.sidebarView = view;
    wrapper.className = view === 'outline' ? 'viewWrapper' : 'viewWrapper hidden';
    annotations.className = view === 'annotations' ? 'viewWrapper' : 'viewWrapper hidden';
  };
  const setSidebarView = vi.fn((view: typeof state.sidebarView) => {
    if (deferView) pendingView = view;
    else showPane(view);
  });
  const toggleSidebar = vi.fn((open: boolean) => {
    state.sidebarOpen = open;
  });
  const internal = {
    _state: state,
    _primaryView: { _iframeWindow: pdf },
    setSidebarView,
    toggleSidebar,
  };
  const reader = { _iframeWindow: window, _internalReader: internal } as unknown as ReaderRuntime;
  Reflect.set(globalThis, 'Components', {
    utils: {
      cloneInto: <T>(value: T) => value,
      isDeadWrapper: () => false,
      waiveXrays: <T>(value: T) => value,
    },
  });
  const marks = new ReaderMarks({
    isCurrent: () => current,
    capturePresentation: () => () => current,
    preferences: {
      get: <T extends boolean | number | string>(_key: string, fallback: T): T => fallback,
      set: () => {},
      clear: () => {},
      observe: () => () => {},
    },
    itemForReader: () => null,
    schedule: () => {},
    showStatus: () => {},
    log: () => {},
    scrollToPageRatio: async () => false,
    scrollDocumentToRatio: () => false,
    pageNavigationSupported: () => true,
    annotationPageRatio: async () => ({ pageIndex: 0, ratio: 0 }),
    onJump: async () => false,
  });
  let currentBindings = bindings;
  const host = new ModuleHost({ debug: vi.fn(), diagnostic: vi.fn() }, () => current);
  const figures = vi.fn(async () => []);
  const sidebar = host.activate(
    'reader-navigation',
    (scope) =>
      new ReaderNativeSidebar({
        scope,
        reader,
        marks,
        captions: new ReaderCaptionTargets(
          reader.itemID,
          () => {},
          () => {},
          () => current,
          { figures, isCurrent: () => current },
        ),
        onCaptionTarget: () => {},
        bindings: () => currentBindings,
        language: () => 'en-US',
        themeRoot: options.themeRoot ?? (() => () => {}),
        activePdfWindow: () => currentPdfWindow,
        onDocumentAction: options.onDocumentAction ?? (() => false),
        onAnnotation: () => {},
        onInput: () => {},
        schedule: (delay, callback) => setTimeout(callback, delay),
        clearTimer: (timer) => clearTimeout(timer ?? undefined),
        log: () => {},
      }),
  );
  const key = (name: string, extra: Partial<KeyboardEvent> = {}) => {
    const event = {
      key: name,
      target: document.activeElement,
      ctrlKey: false,
      altKey: false,
      metaKey: false,
      shiftKey: false,
      preventDefault: vi.fn(),
      stopImmediatePropagation: vi.fn(),
      ...extra,
    } as unknown as KeyboardEvent;
    sidebar.handleKey(event);
    return event;
  };
  return {
    sidebar,
    host,
    state,
    pdf,
    outline,
    annotation,
    thumbnailList,
    document,
    listeners,
    nativeNavigate,
    figures,
    key,
    mutate: () => mutation(),
    showPane,
    setSidebarView,
    toggleSidebar,
    replacePresentation: () => {
      internal._primaryView = { _iframeWindow: pdf };
    },
    deferPaneChange: () => {
      deferView = true;
    },
    completePaneChange: () => {
      if (pendingView) showPane(pendingView);
      pendingView = undefined;
      mutation();
    },
    createNode: (tag: string) => new Node(tag),
    styleCount: () => styles.length,
    renderOutlineRows,
    outlineItem: (title: string) => {
      for (const item of outline.querySelectorAll('.item'))
        if (item.querySelector('.title')?.textContent === title) return item;
      return null;
    },
    setActivePdfWindow: (next: PdfWindow | null) => {
      currentPdfWindow = next;
    },
    setCurrent: (value: boolean) => {
      current = value;
    },
    setBindings: (next: BindingSnapshot) => {
      currentBindings = next;
    },
  };
}

describe('native Reader sidebar consumers', () => {
  it('loads the catalog only when expanded and reuses it after closing the disclosure', async () => {
    const test = harness();
    try {
      test.sidebar.focus('outline', test.pdf);
      const details = test.document.querySelector('#zv-reader-captions details')!;
      expect(details.open).toBe(false);
      expect(test.figures).not.toHaveBeenCalled();

      const summary = details.querySelector('summary')!;
      summary.focus();
      test.key('ArrowRight');
      expect(details.open).toBe(true);
      details.emitToggle();
      await Promise.resolve();
      expect(test.figures).toHaveBeenCalledOnce();

      test.key('ArrowLeft');
      expect(details.open).toBe(false);
      details.emitToggle();
      test.sidebar.focus('outline', test.pdf);
      expect(details.open).toBe(false);
      details.open = true;
      details.emitToggle();
      await Promise.resolve();
      expect(test.figures).toHaveBeenCalledOnce();
    } finally {
      test.sidebar.dispose();
    }
  });
  it('releases listeners acquired before a sidebar startup failure', () => {
    const test = harness();
    const add = test.document.addEventListener;
    vi.spyOn(test.document, 'addEventListener').mockImplementation((name, callback) => {
      if (name === 'pointerdown') throw new Error('listener acquisition failed');
      return add(name, callback);
    });
    expect(() => test.sidebar.start()).toThrow('listener acquisition failed');
    expect(test.listeners.focusin).toEqual([]);
    expect(test.styleCount()).toBe(0);
    test.sidebar.dispose();
  });

  it('does not leave listeners or sidebar chrome when registration retires the sidebar', () => {
    const test = harness();
    const add = test.document.addEventListener;
    vi.spyOn(test.document, 'addEventListener').mockImplementation((name, callback) => {
      if (name === 'focusin') test.sidebar.dispose();
      return add(name, callback);
    });
    test.sidebar.start();
    expect(test.listeners.focusin).toEqual([]);
    expect(test.listeners.pointerdown ?? []).toEqual([]);
    expect(test.styleCount()).toBe(0);
    expect(test.document.querySelector('#zv-reader-captions')).toBeNull();
  });

  it('disposes a theme acquired while its own section is retiring', () => {
    const cleanup = vi.fn();
    const test = harness(undefined, {
      themeRoot: () => {
        test.sidebar.dispose();
        return cleanup;
      },
    });
    test.sidebar.start();
    expect(cleanup).toHaveBeenCalledOnce();
    expect(test.document.querySelector('#zv-reader-captions details')).toBeNull();
    expect(test.listeners.focusin).toEqual([]);
  });

  it('focuses the requested native pane when its change arrives after the command returns', () => {
    const test = harness();
    try {
      test.sidebar.focus('outline', test.pdf);
      test.deferPaneChange();
      test.sidebar.focus('annotations', test.pdf);
      expect(test.document.activeElement).toBe(test.outline);
      test.completePaneChange();
      expect(test.document.activeElement).toBe(test.annotation);
    } finally {
      test.sidebar.dispose();
    }
  });

  it('waits for a requested pane when opening first exposes the last native pane', () => {
    const test = harness();
    try {
      test.deferPaneChange();
      test.sidebar.focus('annotations', test.pdf);
      expect(test.state.sidebarOpen).toBe(true);
      expect(test.state.sidebarView).toBe('outline');
      expect(test.document.activeElement).toBeNull();
      test.completePaneChange();
      expect(test.document.activeElement).toBe(test.annotation);
    } finally {
      test.sidebar.dispose();
    }
  });

  it('does not reclaim focus after the host rejects an open and later opens the same pane', () => {
    const test = harness();
    try {
      test.toggleSidebar.mockImplementationOnce(() => {});
      test.sidebar.focus('annotations', test.pdf);
      expect(test.state.sidebarOpen).toBe(false);
      test.state.sidebarOpen = true;
      test.mutate();
      expect(test.document.activeElement).toBeNull();
    } finally {
      test.sidebar.dispose();
    }
  });

  it('abandons delayed focus when the host reports a conflicting pane', () => {
    const test = harness();
    try {
      test.deferPaneChange();
      test.sidebar.focus('annotations', test.pdf);
      test.showPane('thumbnails');
      test.mutate();
      test.completePaneChange();
      expect(test.document.activeElement).toBeNull();
    } finally {
      test.sidebar.dispose();
    }
  });

  it.each([false, true])('does not open a conflicting native choice (was open: %s)', (wasOpen) => {
    const test = harness();
    try {
      test.state.sidebarOpen = wasOpen;
      test.setSidebarView.mockImplementationOnce(() => {
        test.showPane('thumbnails');
        test.state.sidebarOpen = false;
      });
      test.sidebar.focus('annotations', test.pdf);
      expect(test.state.sidebarOpen).toBe(false);
      expect(test.state.sidebarView).toBe('thumbnails');
      expect(test.document.activeElement).toBeNull();
    } finally {
      test.sidebar.dispose();
    }
  });

  it('does not return focus to the PDF after a rejected or superseded dismissal', () => {
    const test = harness();
    try {
      test.sidebar.focus('outline', test.pdf);
      test.toggleSidebar.mockImplementationOnce(() => {});
      test.key('Escape');
      expect(test.state.sidebarOpen).toBe(true);
      expect(test.document.activeElement).toBe(test.outline);
      expect(test.pdf.focus).not.toHaveBeenCalled();

      test.toggleSidebar.mockImplementationOnce(() => {
        test.state.sidebarOpen = false;
        test.sidebar.focus('annotations', test.pdf);
      });
      test.key('Escape');
      expect(test.state.sidebarOpen).toBe(true);
      expect(test.document.activeElement).toBe(test.annotation);
      expect(test.pdf.focus).not.toHaveBeenCalled();
    } finally {
      test.sidebar.dispose();
    }
  });

  it('keeps the newer focus request when the superseded native setter throws', async () => {
    nativeMount.deferred = true;
    const test = harness();
    try {
      test.setSidebarView.mockImplementationOnce(() => {
        test.sidebar.focus('marks', test.pdf);
        throw new Error('obsolete sidebar setter');
      });
      expect(() => test.sidebar.focus('annotations', test.pdf)).toThrow('obsolete sidebar setter');
      for (const finish of nativeMount.pending.splice(0)) finish();
      await Promise.resolve();
      expect(test.document.activeElement?.closest('#zv-reader-marks')).toBeTruthy();
    } finally {
      test.sidebar.dispose();
    }
  });

  it('focuses exact native panes, repeats without closing and switches directly from focused sidebar contexts', () => {
    const test = harness();
    try {
      test.sidebar.focus('outline', test.pdf);
      expect(test.document.activeElement).toBe(test.outline);
      for (const key of [' ', 'r', 'o']) test.key(key);
      expect(test.state.sidebarOpen).toBe(true);
      expect(test.document.activeElement).toBe(test.outline);
      for (const key of [' ', 'r', 'm']) test.key(key);
      expect(test.document.activeElement?.localName).toBe('summary');
      for (const key of [' ', 'r', 'a']) test.key(key);
      expect(test.document.activeElement).toBe(test.annotation);
      for (const key of [' ', 'r', 't']) test.key(key);
      expect(test.document.activeElement).toBe(test.thumbnailList);
    } finally {
      test.sidebar.dispose();
    }
  });

  it.each([
    ['thumbnails', 'page a11y-cursor-target'],
    ['annotations', 'textLayer'],
  ] as const)(
    'keeps keyboard navigation in %s across delayed PDF.js link focus',
    (pane, className) => {
      const test = harness();
      try {
        const list = pane === 'thumbnails' ? test.thumbnailList : test.annotation;
        const page = test.createNode('div');
        page.className = className;
        Reflect.set(test.pdf, 'document', { activeElement: page, hasFocus: () => true });
        test.sidebar.focus(pane, test.pdf);
        test.key('j');
        expect(list.dispatchEvent).toHaveBeenCalledWith(
          expect.objectContaining({ key: 'ArrowDown' }),
        );
        test.document.activeElement = null;
        for (const listener of test.listeners.focusout)
          listener({ target: list } as unknown as Event);
        test.sidebar.onTextLayerRendered(test.pdf);
        expect(test.document.activeElement).toBe(list);
        test.key('k');
        expect(list.dispatchEvent).toHaveBeenLastCalledWith(
          expect.objectContaining({ key: 'ArrowUp' }),
        );
      } finally {
        test.sidebar.dispose();
      }
    },
  );

  it.each([
    'later render',
    'editor',
    'pointer',
    'replacement',
    'replacement presentation',
    'detached',
    'retired',
    'tab',
    'PDF input',
  ])('does not recapture a sidebar after %s wins focus', async (reason) => {
    const test = harness();
    try {
      const page = test.createNode(reason === 'PDF input' ? 'input' : 'div');
      page.className = reason === 'PDF input' ? 'find' : 'textLayer';
      const pdf = { activeElement: page, hasFocus: () => reason !== 'tab' };
      Reflect.set(test.pdf, 'document', pdf);
      test.sidebar.focus('thumbnails', test.pdf);
      // A settled sidebar has no pending mount to reconcile focus on the next turn.
      if (reason === 'later render') await Promise.resolve();
      test.key('j');
      test.document.activeElement = null;
      for (const listener of test.listeners.focusout)
        listener({ target: test.thumbnailList } as unknown as Event);
      if (reason === 'later render') await Promise.resolve();
      if (reason === 'editor') test.createNode('textarea').focus();
      if (reason === 'pointer')
        for (const listener of test.listeners.pointerdown)
          listener({ target: test.outline } as unknown as Event);
      if (reason === 'replacement') Reflect.set(test.pdf, 'document', { ...pdf });
      if (reason === 'replacement presentation') test.replacePresentation();
      if (reason === 'detached') test.thumbnailList.remove();
      if (reason === 'retired') test.setCurrent(false);
      const previous = test.document.activeElement;
      test.sidebar.onTextLayerRendered(test.pdf);
      expect(test.document.activeElement).toBe(previous);
    } finally {
      test.sidebar.dispose();
    }
  });

  it('uses configurable context-local aliases for immediate native Outline navigation while native arrows, Tab, editable text and IME pass through', () => {
    const test = harness(
      resolveBindings(JSON.stringify({ 'reader-outline:j': null, 'reader-outline:q': 'uiNext' })),
    );
    try {
      test.sidebar.focus('outline', test.pdf);
      expect(test.key('j').preventDefault).not.toHaveBeenCalled();
      const configured = test.key('q');
      expect(configured.preventDefault).toHaveBeenCalledOnce();
      expect(test.nativeNavigate).toHaveBeenCalledOnce();
      for (const name of ['ArrowDown', 'Tab'])
        expect(test.key(name).preventDefault).not.toHaveBeenCalled();
      expect(test.key('q', { isComposing: true }).preventDefault).not.toHaveBeenCalled();
      const editor = test.createNode('textarea');
      test.outline.appendChild(editor);
      editor.focus();
      expect(test.key('q').preventDefault).not.toHaveBeenCalled();
      test.sidebar.focus('annotations', test.pdf);
      expect(test.key('q').preventDefault).not.toHaveBeenCalled();
      expect(test.nativeNavigate).toHaveBeenCalledOnce();
    } finally {
      test.sidebar.dispose();
    }
  });

  it('dispatches through the live Outline node when Gecko wraps the focused event target', () => {
    const test = harness(resolveBindings(JSON.stringify({ 'reader-outline:q': 'uiConfirm' })));
    try {
      test.sidebar.focus('outline', test.pdf);
      const focused = test.document.activeElement!;
      const owner = { ...test.document };
      const wrapper = Object.create(focused, { ownerDocument: { value: owner } });
      Reflect.set(Components.utils, 'waiveXrays', (value: object) =>
        value === wrapper ? focused : value === owner ? test.document : value,
      );
      expect(test.key('q', { target: wrapper }).preventDefault).toHaveBeenCalledOnce();
      expect(test.outline.dispatchEvent).toHaveBeenCalledWith(
        expect.objectContaining({ key: 'Enter' }),
      );
      test.sidebar.focus('annotations', test.pdf);
      expect(test.key('q', { target: wrapper }).preventDefault).not.toHaveBeenCalled();
    } finally {
      test.host.dispose();
    }
  });

  it('does not send a follow-up native key to the Outline that lost ownership during activation', () => {
    const test = harness(resolveBindings(JSON.stringify({ 'reader-outline:q': 'uiConfirm' })));
    try {
      test.sidebar.focus('outline', test.pdf);
      const row = test.outline.querySelector('.active')!;
      row.className = 'item';
      test.nativeNavigate.mockImplementationOnce(() => {
        row.className = 'item active';
        test.sidebar.focus('annotations', test.pdf);
      });

      test.key('q');
      expect(test.document.activeElement).toBe(test.annotation);
      expect(test.outline.dispatchEvent).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ key: 'ArrowDown' }),
      );
    } finally {
      test.sidebar.dispose();
    }
  });

  it('does not confirm an Outline row after activation focuses an editor in that pane', () => {
    const test = harness(resolveBindings(JSON.stringify({ 'reader-outline:q': 'uiConfirm' })));
    try {
      test.sidebar.focus('outline', test.pdf);
      const row = test.outline.querySelector('.active')!;
      row.className = 'item';
      const editor = test.createNode('textarea');
      test.outline.appendChild(editor);
      test.nativeNavigate.mockImplementationOnce(() => {
        row.className = 'item active';
        editor.focus();
      });

      test.key('q');
      expect(test.document.activeElement).toBe(editor);
      expect(test.outline.dispatchEvent).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ key: 'ArrowDown' }),
      );
    } finally {
      test.sidebar.dispose();
    }
  });

  it('executes an initially unbound Outline action after rebinding and retires its invoker', () => {
    const test = harness();
    try {
      test.sidebar.focus('outline', test.pdf);
      expect(test.key('q').preventDefault).not.toHaveBeenCalled();
      test.setBindings(resolveBindings(JSON.stringify({ 'reader-outline:q': 'uiConfirm' })));
      expect(test.key('q').preventDefault).toHaveBeenCalledOnce();
      expect(test.outline.dispatchEvent).toHaveBeenCalledWith(
        expect.objectContaining({ key: 'Enter' }),
      );
      test.setBindings(resolveBindings(JSON.stringify({ 'reader-outline:q': 'uiNext' })));
      expect(test.key('q').preventDefault).toHaveBeenCalledOnce();
      expect(test.nativeNavigate).toHaveBeenCalledOnce();
      test.host.dispose();
      expect(test.key('q').preventDefault).not.toHaveBeenCalled();
      expect(test.nativeNavigate).toHaveBeenCalledOnce();
    } finally {
      test.sidebar.dispose();
      test.host.dispose();
    }
  });

  it.each(['Enter', 'Return'])(
    'leaves native Outline %s immediate despite conflicting persisted bindings and cancels pending work',
    (key) => {
      const test = harness(
        resolveBindings(
          JSON.stringify({
            [`reader-outline:<${key}>`]: 'uiCancel',
            [`reader-outline:<${key}>x`]: 'uiNext',
            'reader-outline:a': 'uiCancel',
            'reader-outline:ab': 'uiNext',
          }),
        ),
      );
      try {
        test.sidebar.focus('outline', test.pdf);
        test.key('a');
        const nativeKey = test.key(key);
        expect(nativeKey.preventDefault).not.toHaveBeenCalled();
        expect(nativeKey.stopImmediatePropagation).not.toHaveBeenCalled();
        vi.advanceTimersByTime(2000);
        expect(test.key('x').preventDefault).not.toHaveBeenCalled();
        expect(test.state.sidebarOpen).toBe(true);
        expect(test.document.activeElement).toBe(test.outline);
        expect(test.nativeNavigate).not.toHaveBeenCalled();
        expect(test.key(key, { ctrlKey: true }).preventDefault).not.toHaveBeenCalled();
      } finally {
        test.sidebar.dispose();
      }
    },
  );

  it.each(['outline', 'marks', 'annotations', 'thumbnails'] as const)(
    'limits configured controls to the focused %s context',
    (pane) => {
      const test = harness(resolveBindings(JSON.stringify({ [`reader-${pane}:q`]: 'uiCancel' })));
      try {
        test.sidebar.focus(pane === 'outline' ? 'annotations' : 'outline', test.pdf);
        expect(test.key('q').preventDefault).not.toHaveBeenCalled();
        expect(test.state.sidebarOpen).toBe(true);
        test.sidebar.focus(pane, test.pdf);
        const configured = test.key('q');
        expect(configured.preventDefault).toHaveBeenCalledOnce();
        expect(test.state.sidebarOpen).toBe(false);
        expect(test.pdf.focus).toHaveBeenCalledOnce();
      } finally {
        test.sidebar.dispose();
      }
    },
  );

  it.each([
    'pane change',
    'deactivation',
    'close and reopen',
    'teardown',
    'module retirement',
  ] as const)('retires delayed local input on %s', (change) => {
    const test = harness(
      resolveBindings(
        JSON.stringify({ 'reader-outline:z': 'uiNext', 'reader-outline:zz': 'uiPrevious' }),
      ),
    );
    test.sidebar.focus('outline', test.pdf);
    test.key('z');
    if (change === 'pane change') test.sidebar.focus('thumbnails', test.pdf);
    else if (change === 'deactivation') test.sidebar.deactivate();
    else if (change === 'close and reopen') {
      test.state.sidebarOpen = false;
      test.mutate();
      test.sidebar.focus('outline', test.pdf);
    } else if (change === 'module retirement') test.setCurrent(false);
    else test.sidebar.dispose();
    vi.runAllTimers();
    expect(test.nativeNavigate).not.toHaveBeenCalled();
    test.sidebar.dispose();
  });

  it('focuses marks after deferred mounting but never reclaims focus after deactivation', async () => {
    nativeMount.deferred = true;
    const test = harness();
    try {
      test.sidebar.focus('marks', test.pdf);
      expect(test.document.activeElement).toBeNull();
      for (const finish of nativeMount.pending.splice(0)) finish();
      await Promise.resolve();
      expect(test.document.activeElement?.closest('#zv-reader-marks')).toBeTruthy();
      test.sidebar.dispose();

      const next = harness();
      try {
        next.sidebar.focus('marks', next.pdf);
        next.sidebar.deactivate();
        next.outline.focus();
        for (const finish of nativeMount.pending.splice(0)) finish();
        await Promise.resolve();
        expect(next.document.activeElement).toBe(next.outline);
      } finally {
        next.sidebar.dispose();
      }
    } finally {
      test.sidebar.dispose();
    }
  });

  it('retires deferred focus when native pane changes or the Reader deactivates, and permits a fresh reopened request', () => {
    const test = harness();
    try {
      test.state.outline = null;
      test.sidebar.focus('outline', test.pdf);
      test.state.sidebarView = 'annotations';
      test.mutate();
      test.state.outline = [];
      test.state.sidebarView = 'outline';
      test.mutate();
      expect(test.document.activeElement).toBeNull();
      test.state.outline = null;
      test.sidebar.focus('outline', test.pdf);
      test.sidebar.deactivate();
      test.state.outline = [];
      test.mutate();
      expect(test.document.activeElement).toBeNull();
      test.sidebar.focus('outline', test.pdf);
      expect(test.document.activeElement).toBe(test.outline);
    } finally {
      test.sidebar.dispose();
    }
  });

  it('does not hand a pending Marks focus to a replacement view in the same window', async () => {
    nativeMount.deferred = true;
    const test = harness();
    try {
      test.sidebar.focus('marks', test.pdf);
      test.replacePresentation();
      for (const finish of nativeMount.pending.splice(0)) finish();
      await Promise.resolve();
      expect(test.document.activeElement).toBeNull();
      test.sidebar.focus('marks', test.pdf);
      expect(test.document.activeElement?.closest('#zv-reader-marks')).toBeTruthy();
    } finally {
      test.sidebar.dispose();
    }
  });
  it.each([
    ['outline', 'reader-outline', 'prevHeading'],
    ['outline', 'reader-outline', 'nextHeading'],
    ['marks', 'reader-marks', 'prevHeading'],
    ['marks', 'reader-marks', 'nextHeading'],
    ['annotations', 'reader-annotations', 'prevHeading'],
    ['annotations', 'reader-annotations', 'nextHeading'],
    ['thumbnails', 'reader-thumbnails', 'prevHeading'],
    ['thumbnails', 'reader-thumbnails', 'nextHeading'],
  ] as const)('delegates %s heading actions from its focused panel', (pane, context, action) => {
    const onDocumentAction = vi.fn(() => true);
    const test = harness(resolveBindings(JSON.stringify({ [`${context}:q`]: action })), {
      onDocumentAction,
    });
    try {
      test.sidebar.focus(pane, test.pdf);
      const event = test.key('q');
      expect(onDocumentAction).toHaveBeenCalledOnce();
      expect(onDocumentAction).toHaveBeenCalledWith(action, test.pdf);
      expect(event.preventDefault).toHaveBeenCalledOnce();
    } finally {
      test.sidebar.dispose();
    }
  });

  it('does not delegate heading actions from editors, stale panes, IME input, or without an active PDF', () => {
    const onDocumentAction = vi.fn(() => false);
    const test = harness(resolveBindings(JSON.stringify({ 'reader-outline:q': 'nextHeading' })), {
      onDocumentAction,
    });
    try {
      test.sidebar.focus('outline', test.pdf);
      const editor = test.createNode('textarea');
      test.outline.appendChild(editor);
      editor.focus();
      expect(test.key('q').preventDefault).not.toHaveBeenCalled();
      test.sidebar.focus('outline', test.pdf);
      expect(test.key('q', { isComposing: true }).preventDefault).not.toHaveBeenCalled();

      test.sidebar.focus('annotations', test.pdf);
      expect(
        test.key('q', { target: test.outline as unknown as EventTarget }).preventDefault,
      ).not.toHaveBeenCalled();
      expect(onDocumentAction).not.toHaveBeenCalled();

      test.sidebar.focus('outline', test.pdf);
      test.setActivePdfWindow(null);
      expect(test.key('q').preventDefault).not.toHaveBeenCalled();
      expect(onDocumentAction).not.toHaveBeenCalled();

      test.setActivePdfWindow(test.pdf);
      const rejected = test.key('q');
      expect(onDocumentAction).toHaveBeenCalledWith('nextHeading', test.pdf);
      expect(rejected.preventDefault).not.toHaveBeenCalled();
    } finally {
      test.sidebar.dispose();
    }
  });

  it('keeps full-tree ordinals stable across filters and collapsed branches with reversible native-row badges', () => {
    const outlineFor = (
      expanded: boolean,
      introductionMatched: boolean,
    ): ReaderNativeOutlineEntry[] => [
      { title: 'Introduction', matched: introductionMatched, childMatched: introductionMatched },
      { title: 'Figure 1: Overview' },
      { title: 'Table 1: Measurements' },
      { title: 'Related Work' },
      {
        title: 'The OpenVLA Model',
        expanded,
        items: [
          { title: 'Architecture' },
          { title: 'Figure 2: Model' },
          { title: 'Training', expanded, items: [{ title: 'Pretraining' }] },
          { title: 'Inference' },
          { title: 'Efficiency' },
        ],
      },
      { title: 'OpenVLA Codebase' },
      {
        title: 'Experiments',
        expanded,
        items: [
          { title: 'Setup' },
          { title: 'Results' },
          { title: 'Ablations' },
          { title: 'Limitations' },
        ],
      },
    ];
    const test = harness();
    const badgeFor = (title: string) =>
      test.outlineItem(title)?.querySelector('[data-zv-outline-badge]') ?? null;
    const ordinal = (title: string): string => badgeFor(title)?.textContent ?? '';
    try {
      const filteredOutline = outlineFor(false, false);
      test.state.outline = filteredOutline;
      test.renderOutlineRows(filteredOutline);
      test.sidebar.start();
      expect(test.styleCount()).toBe(1);
      expect(badgeFor('Introduction')).toBeNull();
      expect(ordinal('Related Work').trim()).toMatch(/2$/);
      expect(badgeFor('Related Work')?.getAttribute('aria-label')).toMatch(/2$/);
      expect(badgeFor('Related Work')?.getAttribute('role')).toBe('img');
      expect(ordinal('The OpenVLA Model').trim()).toMatch(/3$/);
      expect(ordinal('OpenVLA Codebase').trim()).toMatch(/4$/);
      expect(ordinal('Experiments').trim()).toMatch(/5$/);
      expect(badgeFor('Figure 1: Overview')?.getAttribute('data-zv-outline-kind')).toBe('figure');
      expect(badgeFor('Table 1: Measurements')?.getAttribute('data-zv-outline-kind')).toBe('table');
      expect(
        test.outlineItem('The OpenVLA Model')?.querySelector('[data-zv-outline-count]')
          ?.textContent,
      ).toBe('5');
      expect(
        test
          .outlineItem('The OpenVLA Model')
          ?.querySelector('[data-zv-outline-count]')
          ?.getAttribute('aria-label'),
      ).toMatch(/5/);
      expect(
        test.outlineItem('Experiments')?.querySelector('[data-zv-outline-count]')?.textContent,
      ).toBe('4');
      expect(
        test
          .outlineItem('The OpenVLA Model')
          ?.querySelector('[data-zv-outline-count]')
          ?.getAttribute('role'),
      ).toBe('img');

      const expandedOutline = outlineFor(true, true);
      test.state.outline = expandedOutline;
      test.renderOutlineRows(expandedOutline);
      const modelTitle = test.outlineItem('The OpenVLA Model')?.querySelector('.title');
      modelTitle?.setAttribute('title', 'Native title metadata');
      modelTitle?.setAttribute('aria-label', 'Native accessible title');
      test.sidebar.refresh();
      expect(ordinal('Introduction').trim()).toMatch(/1$/);
      expect(ordinal('Architecture').trim()).toMatch(/3\.1$/);
      expect(ordinal('Training').trim()).toMatch(/3\.2$/);
      expect(ordinal('Pretraining').trim()).toMatch(/3\.2\.1$/);
      expect(ordinal('Inference').trim()).toMatch(/3\.3$/);
      expect(ordinal('Efficiency').trim()).toMatch(/3\.4$/);
      expect(ordinal('Setup').trim()).toMatch(/5\.1$/);
      expect(ordinal('Limitations').trim()).toMatch(/5\.4$/);
      expect(ordinal('Figure 2: Model').trim()).not.toMatch(/\d/);
      expect(test.outlineItem('The OpenVLA Model')?.querySelector('.title')?.textContent).toBe(
        'The OpenVLA Model',
      );
      expect(modelTitle?.getAttribute('title')).toBe('Native title metadata');
      expect(modelTitle?.getAttribute('aria-label')).toBe('Native accessible title');
      test.sidebar.refresh();
      expect(
        test.outlineItem('The OpenVLA Model')?.querySelectorAll('[data-zv-outline-badge]'),
      ).toHaveLength(1);
      expect(
        test.outlineItem('The OpenVLA Model')?.querySelectorAll('[data-zv-outline-count]'),
      ).toHaveLength(1);

      const wrapper = test.outline.parentElement;
      expect(wrapper?.hasAttribute('data-zv-outline-navigation')).toBe(true);
      test.sidebar.dispose();
      expect(test.styleCount()).toBe(0);
      expect(test.outline.querySelectorAll('[data-zv-outline-badge]')).toHaveLength(0);
      expect(test.outline.querySelectorAll('[data-zv-outline-count]')).toHaveLength(0);
      expect(wrapper?.hasAttribute('data-zv-outline-navigation')).toBe(false);
      expect(modelTitle?.getAttribute('title')).toBe('Native title metadata');
      expect(modelTitle?.getAttribute('aria-label')).toBe('Native accessible title');
    } finally {
      test.sidebar.dispose();
    }
  });
});
