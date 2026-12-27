import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { ActionId } from '../../src/core/actions';
import { t } from '../../src/i18n';
import type {
  MainWindow,
  MainWindowControllerApi,
  MainWindowControllerDependencies,
} from '../../src/core/contracts';
import { BuiltinModuleRuntime } from '../../src/core/module-runtime';
import { BUILTIN_MODULES } from '../../src/core/module-catalog';
import { OPTIONAL_MODULE_DEFAULTS } from '../../src/core/module-catalog';
import { LANGUAGE_PREFERENCE_KEY, LEADER_PREFERENCE_KEY } from '../../src/core/preferences';
import { KEY_GUIDE_CONFIG } from '../../src/core/key-guide';
import { DEFAULT_BINDINGS, resolveBindings } from '../../src/input/bindings';
import { recordableKey } from '../../src/input/keys';
import { LibraryNavigation } from '../../src/modules/library/navigation';
import { createEcosystemCommands } from '../../src/platform/ecosystem-commands';

import { createMainWindowController as composeMainWindowController } from '../../src/main/controller';
import { MainFocusOwnership } from '../../src/main/focus-ownership';
import { ReaderController } from '../../src/reader/controller';
import { ReaderSession } from '../../src/reader/session';
import type {
  InternalReaderRuntime,
  PdfWindow,
  ReaderRuntime,
} from '../fixtures/reader-native-types';
import { ReaderJumpHostAdapter } from '../../src/toolkit/reader/jump-host';
import { MainNavigation } from '../../src/main/navigation';
import { mainSelectedCollection } from '../../src/toolkit/main';
import * as mainToolkit from '../../src/toolkit/main';
import type { TreeView } from '../../src/toolkit/main/private-types';
import { MainWindowSession } from '../../src/main/session';
import { SelectionStore } from '../../src/modules/worksets/selection-store';
import { createCommandsProvider } from '../../src/main/picker/providers/commands';
import { FuzzyPicker } from '../../src/main/picker';
import type { PickerOpenOptions, PickerProvider } from '../../src/main/picker/types';
import type { SettingsReactCommand, SettingsReactModel } from '../../src/main/settings-react-model';
import type { PickerReactModel } from '../../src/main/picker/react-model';
import {
  nativeHosts,
  nativeGuides,
  nativeNotices,
  resetNativeHosts,
  setDeferredSettings,
} from './native-settings-host';
import { appliedModuleFlags } from '../fixtures/module-flags';
import { libraryPane, nativeTabs } from '../fixtures/library-view';

vi.mock('../../src/platform/native-ui', async () => import('./native-settings-host'));
beforeEach(() => resetNativeHosts());

const logger = { debug: () => {}, diagnostic: () => {} };

const noopReader: MainWindowControllerDependencies['reader'] = {
  rescan: () => {},
  deactivateInactive: () => {},
  forwardKey: () => {},
  captureJumpLocation: () => null,
  restoreJumpLocation: async () => null,
};

const defaultPreferences: MainWindowControllerDependencies['preferences'] = {
  has: () => false,
  get: <T extends boolean | number | string>(_key: string, fallback: T): T => fallback,
  set: () => {},
  clear: () => {},
  observe: () => () => {},
};

type ControllerFixture = Omit<
  MainWindowControllerDependencies,
  'identity' | 'modules' | 'mayClaimInitialLibraryFocus' | 'openTutor'
>;

function createController(
  dependencies: ControllerFixture = {
    preferences: defaultPreferences,
    logger,
    reader: noopReader,
  },
  modules = new BuiltinModuleRuntime(
    dependencies.preferences,
    dependencies.logger,
    appliedModuleFlags(dependencies.preferences),
  ),
) {
  return composeMainWindowController({
    ...dependencies,
    modules,
    identity: (value) => value,
    mayClaimInitialLibraryFocus: () => false,
    openTutor: vi.fn(),
  });
}

function libraryNavigation(
  window: MainWindow,
  session: MainWindowSession,
  main = new MainNavigation(logger, () => {}),
) {
  return new LibraryNavigation({
    window,
    logger,
    status: (text, milliseconds) => main.status(session, text, milliseconds),
    panel: () => main.panel(window, session),
    focusPanel: (panel) => main.focusPanel(window, session, panel),
    isCurrent: () => !session.cleanup?.disposed,
  });
}

function statusElement() {
  return {
    style: {
      cssText: '',
      display: '',
      background: '',
      color: '',
      colorScheme: '',
      getPropertyValue: () => '',
      setProperty: () => {},
    },
    getAttribute: () => null,
    setAttribute: () => {},
    remove: () => {},
  };
}
function pickerMainWindow(): {
  window: MainWindow;
  bodyChildren: HTMLElement[];
  keydown: (event: Event) => void;
} {
  const bodyChildren: HTMLElement[] = [];
  let document: Document;
  let keydown: EventListener | undefined;
  let focusin: EventListener | undefined;
  const createElement = (tag: string): HTMLElement => {
    const children: Node[] = [];
    const listeners = new Map<string, EventListener[]>();
    const classes = new Set<string>();
    let textContent = '';
    const element = {
      nodeType: 1,
      tagName: tag.toUpperCase(),
      localName: tag,
      ownerDocument: null as unknown as Document,
      parentElement: null as HTMLElement | null,
      id: '',
      get className() {
        return [...classes].join(' ');
      },
      set className(value: string) {
        classes.clear();
        for (const name of value.split(/\s+/).filter(Boolean)) classes.add(name);
      },
      classList: {
        add: (...names: string[]) => {
          for (const name of names) classes.add(name);
        },
        remove: (...names: string[]) => {
          for (const name of names) classes.delete(name);
        },
        contains: (name: string) => classes.has(name),
      },
      style: {
        cssText: '',
        display: '',
        background: '',
        color: '',
        borderColor: '',
        getPropertyValue: () => '',
        setProperty: () => {},
      } as unknown as CSSStyleDeclaration,
      get children() {
        return children.filter((node): node is HTMLElement => node.nodeType === 1);
      },
      dataset: {} as DOMStringMap,
      value: '',
      type: '',
      placeholder: '',
      tabIndex: 0,
      getClientRects: () => [{}],
      clientHeight: 400,
      isConnected: true,
      get textContent() {
        return textContent + children.map((node) => node.textContent ?? '').join('');
      },
      set textContent(value: string) {
        textContent = value;
        children.splice(0, children.length);
      },
      set innerHTML(value: string) {
        textContent = value.replace(/<[^>]*>/g, '');
        children.splice(0, children.length);
      },
      setAttribute: (name: string, value: string) => {
        if (name === 'id') element.id = value;
        else if (name === 'class') element.className = value;
        else Reflect.set(element, name, value);
      },
      getAttribute: (name: string) => {
        if (name === 'id') return element.id || null;
        if (name === 'class') return element.className || null;
        return (Reflect.get(element, name) as string | undefined) ?? null;
      },
      removeAttribute: (name: string) => {
        if (name === 'id') element.id = '';
        else if (name === 'class') element.className = '';
        else Reflect.deleteProperty(element, name);
      },
      append: (...nodes: HTMLElement[]) => {
        for (const node of nodes) Reflect.set(node, 'parentElement', element);
        children.push(...nodes);
      },
      appendChild: (node: HTMLElement) => {
        Reflect.set(node, 'parentElement', element);
        children.push(node);
      },
      replaceChildren: (...nodes: HTMLElement[]) => {
        for (const child of children) Reflect.set(child, 'parentElement', null);
        for (const node of nodes) Reflect.set(node, 'parentElement', element);
        children.splice(0, children.length, ...nodes);
      },
      addEventListener: (type: string, listener: EventListener) => {
        listeners.set(type, [...(listeners.get(type) ?? []), listener]);
      },
      removeEventListener: (type: string, listener: EventListener) => {
        listeners.set(
          type,
          (listeners.get(type) ?? []).filter((entry) => entry !== listener),
        );
      },
      listenerCount: (type: string) => listeners.get(type)?.length ?? 0,
      matches: (selector: string) => {
        const tagMatch = selector.match(/^[A-Za-z][A-Za-z0-9-]*/)?.[0];
        if (tagMatch && element.localName !== tagMatch) return false;
        const idMatch = selector.match(/#([A-Za-z0-9_-]+)/)?.[1];
        if (idMatch && element.id !== idMatch) return false;
        for (const match of selector.matchAll(/\.([A-Za-z0-9_-]+)/g)) {
          if (!classes.has(match[1])) return false;
        }
        for (const match of selector.matchAll(/\[([^=\]]+)(?:=["']?([^\]"']+)["']?)?\]/g)) {
          const actual = element.getAttribute(match[1]);
          if (actual === null || (match[2] !== undefined && actual !== match[2])) return false;
        }
        return true;
      },
      closest: (selector: string) => {
        let current: typeof element | null = element;
        while (current) {
          if (current.matches(selector)) return current as unknown as HTMLElement;
          current = current.parentElement as unknown as typeof element | null;
        }
        return null;
      },
      querySelectorAll: (selector: string) => {
        const matches: HTMLElement[] = [];
        const visit = (node: HTMLElement): void => {
          if (node.nodeType !== 1) return;
          for (const child of Array.from(node.children) as HTMLElement[]) {
            const candidate = child as HTMLElement & { matches?(selector: string): boolean };
            if (selector.split(',').some((part) => candidate.matches?.(part.trim())))
              matches.push(child);
            visit(child);
          }
        };
        visit(element as unknown as HTMLElement);
        return matches;
      },
      querySelector: (selector: string) => element.querySelectorAll(selector)[0] ?? null,
      contains: (node: Node) => {
        let current = node as (Node & { parentElement?: HTMLElement | null }) | null;
        while (current) {
          if (current === (element as unknown as Node)) return true;
          current = current.parentElement ?? null;
        }
        return false;
      },
      emit: (type: string, event: Partial<Event> = {}) => {
        let stopped = false;
        const synthetic = {
          ...event,
          target: event.target ?? element,
          preventDefault: () => event.preventDefault?.(),
          stopPropagation: () => {
            stopped = true;
            event.stopPropagation?.();
          },
          stopImmediatePropagation: () => {
            stopped = true;
            event.stopImmediatePropagation?.();
          },
        } as Event;
        for (const listener of listeners.get(type) ?? []) listener(synthetic);
        if (!stopped)
          (
            element.parentElement as
              | (HTMLElement & { emit?: (type: string, event?: Event) => void })
              | null
          )?.emit?.(type, synthetic);
      },
      focus: () => {
        Reflect.set(document, 'activeElement', element);
        focusin?.({ target: element } as unknown as Event);
      },
      select: vi.fn(),
      scrollBy: vi.fn(),
      scrollIntoView: vi.fn(),
      remove: () => {
        if (element.contains(document.activeElement as Node))
          Reflect.set(document, 'activeElement', null);
        const index = bodyChildren.indexOf(element as unknown as HTMLElement);
        if (index >= 0) bodyChildren.splice(index, 1);
        Reflect.set(element, 'isConnected', false);
      },
    };
    element.ownerDocument = document;
    return element as unknown as HTMLElement & {
      emit(type: string, event?: Partial<Event>): void;
    };
  };
  document = {
    defaultView: null,
    activeElement: null,
    createElement: (tag: string) => createElement(tag),
    createElementNS: (_namespace: string, tag: string) => createElement(tag),
    createTextNode: (textContent: string) => ({ nodeType: 3, textContent, parentElement: null }),
    head: { appendChild: (node: HTMLElement) => bodyChildren.push(node) },
    body: {
      append: (...nodes: HTMLElement[]) => bodyChildren.push(...nodes),
      appendChild: (node: HTMLElement) => bodyChildren.push(node),
    },
    documentElement: {
      append: (...nodes: HTMLElement[]) => bodyChildren.push(...nodes),
      appendChild: (node: HTMLElement) => bodyChildren.push(node),
    },
    addEventListener: (type: string, listener: EventListener) => {
      if (type === 'keydown') keydown = listener;
      if (type === 'focusin') focusin = listener;
    },
    removeEventListener: (type: string, listener: EventListener) => {
      if (type === 'keydown' && keydown === listener) keydown = undefined;
      if (type === 'focusin' && focusin === listener) focusin = undefined;
    },
    getElementById: () => null,
    querySelector: () => null,
    querySelectorAll: () => [],
  } as unknown as Document;
  const window = {
    document,
    innerWidth: 1200,
    Zotero_Tabs: nativeTabs({
      _tabs: [{ id: 'tab-b', type: 'library', title: 'Reader B' }],
      selectedID: 'tab-b',
    }),
    focus: vi.fn(),
    addEventListener: () => {},
    removeEventListener: () => {},
    getComputedStyle: () => ({ visibility: 'visible' }),
    setInterval: () => 0,
    clearInterval: () => {},
    setTimeout,
    clearTimeout,
  } as unknown as MainWindow;
  Reflect.set(document, 'defaultView', window);
  return { window, bodyChildren, keydown: (event) => keydown?.(event) };
}

describe('current Zotero collection APIs', () => {
  function focusHarness(
    initialFocused: number | undefined,
    initialSelection: readonly number[],
    inItems = false,
  ) {
    let focused = initialFocused;
    const selected = new Set(initialSelection);
    const select = vi.fn((index: number) => {
      focused = index;
      selected.clear();
      selected.add(index);
    });
    const moveFocused = vi.fn((index: number) => {
      focused = index;
    });
    const collectionTree = {
      focus: () => {
        focused = 0;
      },
      _onSelection: moveFocused,
    };
    const view: TreeView = {
      tree: collectionTree,
      rowCount: 6,
      selection: {
        get count() {
          return selected.size;
        },
        get focused() {
          return focused;
        },
        selected,
        select,
      },
      getRow: vi.fn().mockReturnValue({ id: 'row' }),
      isContainer: vi.fn().mockReturnValue(true),
      isContainerOpen: vi.fn().mockReturnValue(true),
      toggleOpenState: vi.fn(),
      ensureRowIsVisible: vi.fn(),
    };
    const document = {
      activeElement: inItems ? ({ id: 'item-tree-main-default' } as Element) : null,
      getElementById: vi.fn(),
      querySelector: vi.fn(),
    } as unknown as Document;
    const window = {
      document,
      ZoteroPane: libraryPane({
        collectionsView: view,
        itemsView: { domEl: document.activeElement },
      }),
      setTimeout: vi.fn().mockReturnValue(1),
      clearTimeout: vi.fn(),
    } as unknown as MainWindow;
    const session = {
      activePanel: 'items',
      window,
      status: { textContent: '', style: {} },
      cleanup: { add: vi.fn() },
    } as unknown as MainWindowSession;
    const navigation = new MainNavigation(logger, vi.fn());
    const library = libraryNavigation(window, session, navigation);

    return {
      window,
      session,
      navigation,
      library,
      selected,
      select,
      moveFocused,
      view,
    };
  }

  it('moves h from items to the selected collection without collapsing it', () => {
    const h = focusHarness(0, [4], true);

    h.library.collapseTree();

    expect(h.view.toggleOpenState).not.toHaveBeenCalled();
    expect(h.view.selection?.focused).toBe(4);
    expect([...h.selected]).toEqual([4]);
    expect(h.select).not.toHaveBeenCalled();
    expect(h.moveFocused).toHaveBeenCalledWith(4, false, false, true, false);
    expect(h.session.activePanel).toBe('collections');
  });

  it('collapses the focused collection only when h starts in the collection tree', () => {
    const h = focusHarness(4, [4]);

    h.library.collapseTree();

    expect(h.view.toggleOpenState).toHaveBeenCalledWith(4);
    expect(h.view.selection?.focused).toBe(4);
    expect([...h.selected]).toEqual([4]);
  });

  it('restores a multi-scope collection cursor without changing the selected scopes', () => {
    const h = focusHarness(4, [1, 2]);

    h.navigation.focusPanel(h.window, h.session, 'collections');

    expect(h.view.selection?.focused).toBe(4);
    expect([...h.selected]).toEqual([1, 2]);
    expect(h.select).not.toHaveBeenCalled();
    expect(h.moveFocused).toHaveBeenCalledWith(4, false, false, true, false);
  });

  it('restores collections focus immediately when the native widget defers focus', () => {
    const h = focusHarness(4, [4], true);
    const renderedTree = {
      id: 'collection-tree',
      focus: () => Reflect.set(h.window.document, 'activeElement', renderedTree),
    };
    const nativeFocus = () => {
      h.window.setTimeout(() => renderedTree.focus(), 0);
    };
    Reflect.set(h.view.tree!, '_topDiv', renderedTree);
    Reflect.set(h.view.tree!, 'focus', nativeFocus);
    h.view.focus = nativeFocus;

    h.navigation.focusPanel(h.window, h.session, 'collections');

    expect(h.window.document.activeElement).toBe(renderedTree);
    expect(h.navigation.panel(h.window, h.session)).toBe('collections');
    expect(h.view.selection?.focused).toBe(4);
    expect([...h.selected]).toEqual([4]);
  });

  it('uses the first collection row as the safe focus fallback without a selection', () => {
    const h = focusHarness(undefined, []);

    h.navigation.focusPanel(h.window, h.session, 'collections');

    expect(h.select).toHaveBeenCalledWith(0);
    expect([...h.selected]).toEqual([0]);
    expect(h.view.selection?.focused).toBe(0);
    expect(h.view.ensureRowIsVisible).toHaveBeenCalledWith(0);
  });

  it('reads the first native collection, never the detached cursor or the removed singular API', () => {
    const collection = { id: 42 } as Zotero.Collection;
    const another = { id: 99 } as Zotero.Collection;
    let selected = [collection];
    const pane = libraryPane({
      getSelectedCollection() {
        throw new Error('Single-collection API cannot represent ScopeSet');
      },
      getSelectedCollections: () => selected,
      collectionsView: {
        selection: {
          focused: 7,
          get count() {
            return selected.length;
          },
        },
      },
    });
    const window = { ZoteroPane: pane } as unknown as MainWindow;
    expect(mainSelectedCollection(window)).toBe(collection);
    expect(mainSelectedCollection(window)?.id).toBe(42);
    selected = [another, collection];
    expect(mainSelectedCollection(window)).toBe(another);
    selected = [];
    expect(mainSelectedCollection(window)).toBeUndefined();
  });

  it('navigates a collection tree whose React tree object has no contains method', () => {
    let selected = 2;
    const active = { id: 'collection-tree-row-2' } as Element;
    const view: TreeView = {
      tree: { focus: () => {} },
      domEl: { contains: (node: unknown) => node === active } as HTMLElement,
      rowCount: 6,
      selection: {
        count: 1,
        focused: selected,
        select: (index) => {
          selected = index;
        },
      },
      ensureRowIsVisible: () => {},
    };
    const window = {
      document: {
        activeElement: active,
        getElementById: () => null,
        querySelector: () => null,
      },
      ZoteroPane: libraryPane({ collectionsView: view }),
    } as unknown as MainWindow;
    const session = { activePanel: 'items' } as MainWindowSession;
    const navigation = libraryNavigation(window, session);

    navigation.navigate(1, 1);

    expect(selected).toBe(3);
    expect(session.activePanel).toBe('collections');
  });

  it('preserves a native multi-scope selection while moving only ScopeCursor', () => {
    let focused = 2;
    const selected = new Set([1, 2]);
    const select = vi.fn();
    const moveFocused = vi.fn((index: number) => {
      focused = index;
    });
    const active = { id: 'collection-tree-row-2' } as Element;
    const view = {
      tree: { focus: () => {}, _onSelection: moveFocused },
      domEl: { contains: (node: unknown) => node === active } as HTMLElement,
      rowCount: 6,
      selection: {
        count: 2,
        selected,
        get focused() {
          return focused;
        },
        select,
      },
      ensureRowIsVisible: vi.fn(),
    } as unknown as TreeView;
    const window = {
      document: {
        activeElement: active,
        getElementById: () => null,
        querySelector: () => null,
      },
      ZoteroPane: libraryPane({ collectionsView: view }),
    } as unknown as MainWindow;
    const session = { activePanel: 'items' } as MainWindowSession;
    const navigation = libraryNavigation(window, session);

    navigation.navigate(1, 1);

    expect(select).not.toHaveBeenCalled();
    expect(moveFocused).toHaveBeenCalledWith(3, false, false, true, false);
    expect([...selected]).toEqual([1, 2]);
    expect(focused).toBe(3);
  });

  it('moves item Cursor with one select-only native anchor', () => {
    const active = { id: 'item-tree-main-default-row-2' } as Element;
    let focused = 2;
    let selected = new Set([1, 2, 4]);
    const select = vi.fn((index: number) => {
      focused = index;
      selected = new Set([index]);
    });
    const ensureRowIsVisible = vi.fn();
    const itemsView = {
      domEl: active,
      rowCount: 6,
      selection: {
        get focused() {
          return focused;
        },
        select,
      },
      ensureRowIsVisible,
    };
    const window = {
      document: {
        activeElement: active,
        getElementById: () => null,
        querySelector: () => null,
      },
      ZoteroPane: libraryPane({ itemsView }),
    } as unknown as MainWindow;
    const session = { activePanel: 'items' } as MainWindowSession;
    const navigation = libraryNavigation(window, session);

    navigation.navigate(1, 1, true);

    expect(select).toHaveBeenCalledWith(3, true);
    expect([...selected]).toEqual([3]);
    expect(focused).toBe(3);
    expect(ensureRowIsVisible).toHaveBeenCalledWith(3);
  });

  it('uses Zotero repeat debouncing and native selection scrolling for held j/k', () => {
    const active = { id: 'collection-tree-row-2' } as Element;
    const select = vi.fn();
    const ensureRowIsVisible = vi.fn();
    const view: TreeView = {
      tree: { focus: () => {} },
      domEl: { contains: (node: unknown) => node === active } as HTMLElement,
      rowCount: 6,
      selection: { count: 1, focused: 2, select },
      ensureRowIsVisible,
    };
    const window = {
      document: {
        activeElement: active,
        getElementById: () => null,
        querySelector: () => null,
      },
      ZoteroPane: libraryPane({ collectionsView: view }),
    } as unknown as MainWindow;
    const session = { activePanel: 'items' } as MainWindowSession;
    const navigation = libraryNavigation(window, session);

    navigation.navigate(1, 1, true);

    expect(select).toHaveBeenCalledWith(3, true);
    expect(ensureRowIsVisible).not.toHaveBeenCalled();
    expect(session.activePanel).toBe('collections');
  });
});

describe('main item trash and restore', () => {
  it('restores the valid Neo Trash targets and retries only failed items instead of using native Undo', async () => {
    const originalZotero = Reflect.get(globalThis, 'Zotero');
    const active = { id: 'item-tree-row-1' } as Element;
    const itemsRoot = { contains: (node: unknown) => node === active } as HTMLElement;
    const persisted = new Map([
      [41, false],
      [42, false],
      [99, true],
    ]);
    let failFirst = true;
    const selected = [41, 42].map((id) => {
      const item = {
        id,
        libraryID: 1,
        deleted: false,
        saveTx: async () => {
          if (id === 41 && failFirst) {
            item.deleted = persisted.get(id)!;
            throw new Error('test storage failure');
          }
          persisted.set(id, item.deleted);
        },
      };
      return item as unknown as Zotero.Item;
    });
    const rows = selected.map((ref) => ({ isObjectRow: true, ref }));
    const trashTx = vi.fn(async (ids: readonly number[]) => {
      for (const item of selected) {
        if (!ids.includes(item.id)) continue;
        item.deleted = true;
        persisted.set(item.id, true);
      }
    });
    const undo = vi.fn(async () => {
      persisted.set(99, false);
      return true;
    });
    const confirm = vi.fn(() => true);
    const window = {
      confirm,
      document: {
        activeElement: active,
        getElementById: () => null,
        querySelector: () => null,
      },
      ZoteroPane: libraryPane({
        itemsView: {
          domEl: itemsRoot,
          rowCount: rows.length,
          getRow: (index: number) => rows[index],
          getRowIndexByID: (id: number) => {
            const index = rows.findIndex((row) => row.ref.id === id);
            return index < 0 ? false : index;
          },
        },
      }),
    } as unknown as MainWindow;
    const selection = new SelectionStore();
    for (const item of selected) selection.add({ libraryID: item.libraryID, itemID: item.id });
    const session = {
      window: { setTimeout: vi.fn(() => 1), clearTimeout: vi.fn() },
      activePanel: 'items',
      status: { textContent: '', style: {} },
      cleanup: { add: () => {} },
    } as unknown as MainWindowSession;
    const navigation = libraryNavigation(window, session);
    try {
      Reflect.set(globalThis, 'Zotero', {
        Items: { trashTx, get: (id: number) => selected.find((item) => item.id === id) ?? false },
        UndoHistory: { getUndoAction: () => ({ action: 'undo-action-trash' }), undo },
      });

      await expect(navigation.trashSelectedItems(selection)).resolves.toBe(true);
      expect(trashTx).toHaveBeenCalledWith([41, 42]);
      expect(selection.empty).toBe(true);
      await navigation.restoreLastTrashedItems();
      expect(session.status.textContent).toBe('→ Items restored: 1 · Skipped 1 (1 failed)');
      expect(persisted.get(41)).toBe(true);
      expect(selected[0]!.deleted).toBe(true);
      expect(persisted.get(42)).toBe(false);

      failFirst = false;
      await navigation.restoreLastTrashedItems();
      expect(session.status.textContent).toBe('✓ Items restored: 1');

      expect(persisted).toEqual(
        new Map([
          [41, false],
          [42, false],
          [99, true],
        ]),
      );
      await navigation.restoreLastTrashedItems();
      expect(session.status.textContent).toBe('→ No items restored');
      Reflect.set(window.document, 'activeElement', { id: 'zotero-item-pane' });
      await navigation.trashSelectedItems(selection);
      expect(trashTx).toHaveBeenCalledTimes(1);
    } finally {
      if (originalZotero === undefined) Reflect.deleteProperty(globalThis, 'Zotero');
      else Reflect.set(globalThis, 'Zotero', originalZotero);
    }
  });

  it('counts only unique still-deleted Restore targets and preserves failed persistence', async () => {
    const originalZotero = Reflect.get(globalThis, 'Zotero');
    let fail = false;
    const failure = new Error('restore persistence failed');
    const persisted = new Map([
      [41, true],
      [42, false],
    ]);
    const pending = {
      id: 41,
      deleted: true,
      saveTx: async () => {
        if (fail) {
          pending.deleted = persisted.get(41)!;
          throw failure;
        }
        persisted.set(41, pending.deleted);
      },
    };
    const available = {
      id: 42,
      deleted: false,
      saveTx: async () => {
        persisted.set(42, available.deleted);
      },
    };
    const items = new Map([
      [41, pending],
      [42, available],
    ]);
    const navigation = new LibraryNavigation({
      window: {} as MainWindow,
      logger,
      status: () => {},
      panel: () => 'items',
      focusPanel: () => true,
      isCurrent: () => true,
    });
    try {
      Reflect.set(globalThis, 'Zotero', { Items: { get: (id: number) => items.get(id) } });
      expect(await navigation.restoreTrashedItems([41, 41, 42, 404, -1])).toEqual({
        outcome: { done: 1, unchanged: 1, unavailable: 2, failed: 0 },
        retries: [],
      });
      expect(persisted).toEqual(
        new Map([
          [41, false],
          [42, false],
        ]),
      );
      pending.deleted = true;
      persisted.set(41, true);
      fail = true;
      await expect(navigation.restoreTrashedItems([41])).resolves.toEqual({
        outcome: { done: 0, unchanged: 0, unavailable: 0, failed: 1 },
        retries: [41],
      });
      expect(pending.deleted).toBe(true);
      expect(persisted.get(41)).toBe(true);
    } finally {
      if (originalZotero === undefined) Reflect.deleteProperty(globalThis, 'Zotero');
      else Reflect.set(globalThis, 'Zotero', originalZotero);
    }
  });
});
describe('directional pane focus', () => {
  it('uses Ctrl-h/j/k/l defaults to select the nearest visible pane without wrapping', () => {
    let active: Element | null = null;
    const pane = (left: number, top: number, right: number, bottom: number) => {
      const element = {
        hidden: false,
        getAttribute: () => null,
        getBoundingClientRect: () => ({
          left,
          top,
          right,
          bottom,
          width: right - left,
          height: bottom - top,
        }),
        contains: (node: unknown) => node === element,
        querySelector: () => null,
        focus: () => {
          active = element as unknown as Element;
        },
      };
      return element as unknown as HTMLElement;
    };
    const collections = pane(0, 0, 100, 300);
    const items = pane(150, 0, 350, 180);
    const details = pane(150, 220, 350, 420);
    const context = pane(400, 220, 600, 420);
    active = collections;
    const document = {
      get activeElement() {
        return active;
      },
      getElementById: (id: string) => (id === 'zotero-context-pane' ? context : null),
      querySelector: () => null,
    } as unknown as Document;
    const window = {
      document,
      ZoteroPane: libraryPane(
        {
          collectionsView: { domEl: collections },
          itemsView: { domEl: items },
        },
        (id) => (id === 'zotero-item-pane' ? details : null),
      ),
      ZoteroContextPane: { focus: () => context.focus() },
    } as unknown as MainWindow;
    const session = { activePanel: 'collections' } as MainWindowSession;
    const navigation = new MainNavigation(logger, () => {});

    expect(DEFAULT_BINDINGS).toMatchObject({
      'main-normal:<C-h>': 'focusReaderSplitLeft',
      'main-normal:<C-j>': 'focusReaderSplitDown',
      'main-normal:<C-k>': 'focusReaderSplitUp',
      'main-normal:<C-l>': 'focusReaderSplitRight',
    });
    expect(navigation.focusDirection(window, session, 'right')).toBe(true);
    expect(active).toBe(items);
    expect(navigation.focusDirection(window, session, 'down')).toBe(true);
    expect(active).toBe(details);
    expect(navigation.focusDirection(window, session, 'right')).toBe(true);
    expect(active).toBe(context);
    expect(navigation.focusDirection(window, session, 'left')).toBe(true);
    expect(active).toBe(details);
    expect(navigation.focusDirection(window, session, 'up')).toBe(true);
    expect(active).toBe(items);
    expect(navigation.focusDirection(window, session, 'up')).toBe(false);
    expect(active).toBe(items);
  });

  it.each(['main', 'reader'] as const)(
    'leaves native editing alone in a %s note and claims Ctrl-h only after focus moves',
    (surface) => {
      const host = pickerMainWindow();
      const { window } = host;
      let editorKeydown: EventListener | undefined;
      const editorDocument = {
        body: { isContentEditable: true },
        defaultView: null,
        addEventListener: (type: string, listener: EventListener) => {
          if (type === 'keydown') editorKeydown = listener;
        },
        removeEventListener: (type: string, listener: EventListener) => {
          if (type === 'keydown' && editorKeydown === listener) editorKeydown = undefined;
        },
      } as unknown as Document;
      const editor = { document: editorDocument } as Window;
      Reflect.set(editorDocument, 'defaultView', editor);
      const frame = Object.assign(window.document.createElement('iframe'), {
        contentWindow: editor,
        getBoundingClientRect: () => ({
          left: 400,
          right: 600,
          top: 0,
          bottom: 300,
          width: 200,
          height: 300,
        }),
      });
      const text = {
        nodeType: 1,
        tagName: 'DIV',
        localName: 'div',
        ownerDocument: editorDocument,
        isContentEditable: true,
        blur: vi.fn(),
      };
      const destination = Object.assign(window.document.createElement('div'), {
        getBoundingClientRect: () => ({
          left: 0,
          right: 200,
          top: 0,
          bottom: 300,
          width: 200,
          height: 300,
        }),
      });
      let canFocus = false;
      const focus = { focusedWindow: editor };
      const readerWindow = {} as Window;
      const focusPane = vi.fn(() => {
        if (!canFocus) return;
        if (surface === 'reader') focus.focusedWindow = readerWindow;
        else Reflect.set(window.document, 'activeElement', destination);
      });
      Reflect.set(destination, 'focus', focusPane);
      Reflect.set(window.document, 'activeElement', frame);
      Reflect.set(window.document, 'querySelectorAll', () => (surface === 'main' ? [frame] : []));
      Reflect.set(window, 'ZoteroContextPane', {
        context: { activeEditor: { _iframe: frame } },
      });
      if (surface === 'main')
        Reflect.set(
          window,
          'ZoteroPane',
          libraryPane({ itemsView: { domEl: destination } }, undefined, 'tab-b'),
        );
      vi.stubGlobal('Services', { focus });
      vi.stubGlobal('Zotero', {
        initialized: false,
        Reader: {
          _readers: [],
          getByTabID: () => (surface === 'reader' ? { focus: focusPane } : null),
        },
      });
      const forwardKey = vi.fn();
      const controller = createController({
        preferences: defaultPreferences,
        logger,
        reader: {
          rescan: () => {},
          deactivateInactive: () => {},
          forwardKey,
          captureJumpLocation: () => null,
          restoreJumpLocation: async () => null,
        },
      });

      const press = (fields: Partial<KeyboardEvent>) => {
        const preventDefault = vi.fn();
        const stopPropagation = vi.fn();
        const event = {
          ...fields,
          target: text,
          currentTarget: editorDocument,
          preventDefault,
          stopPropagation,
        } as unknown as KeyboardEvent;
        host.keydown(event);
        editorKeydown?.(event);
        return { preventDefault, stopPropagation };
      };
      try {
        controller.addWindow(window);
        expect(editorKeydown).toBeDefined();
        for (const fields of [
          { key: 'i' },
          { key: 'j' },
          { key: ' ' },
          { key: ':' },
          { key: 'Escape' },
          { key: 'z', ctrlKey: true },
          { key: 'v', ctrlKey: true },
          { key: 'h', ctrlKey: true, isComposing: true },
        ]) {
          const event = press(fields);
          expect(event.preventDefault).not.toHaveBeenCalled();
          expect(event.stopPropagation).not.toHaveBeenCalled();
        }
        expect(focusPane).not.toHaveBeenCalled();
        expect(text.blur).not.toHaveBeenCalled();
        expect(forwardKey).not.toHaveBeenCalled();
        expect(press({ key: 'h', ctrlKey: true }).preventDefault).not.toHaveBeenCalled();
        expect(focusPane).toHaveBeenCalledOnce();
        canFocus = true;
        const moved = press({ key: 'h', ctrlKey: true });
        if (surface === 'reader') expect(focus.focusedWindow).toBe(readerWindow);
        else expect(window.document.activeElement).toBe(destination);
        expect(moved.preventDefault).toHaveBeenCalledOnce();
        expect(moved.stopPropagation).toHaveBeenCalledOnce();
        // The old listener can still run before a rescan notices a new editor document.
        Reflect.set(editor, 'document', {});
        expect(press({ key: 'h', ctrlKey: true }).preventDefault).not.toHaveBeenCalled();
        expect(focusPane).toHaveBeenCalledTimes(2);
      } finally {
        controller.shutdown();
        vi.unstubAllGlobals();
      }
      expect(editorKeydown).toBeUndefined();
    },
  );
});

describe('Main startup focus handoff', () => {
  it('marks the explicit Space-f-q Quick Search focus as intentional', () => {
    const originalZotero = Reflect.get(globalThis, 'Zotero');
    const originalServices = Reflect.get(globalThis, 'Services');
    Reflect.set(globalThis, 'Services', { focus: { focusedWindow: null } });
    Reflect.set(globalThis, 'Zotero', { initialized: false });
    const mark = vi.spyOn(MainFocusOwnership.prototype, 'markQuickSearchIntent');
    const host = pickerMainWindow();
    Reflect.set(host.window, 'Zotero_Tabs', nativeTabs({ selectedID: 'tab-library' }));
    const select = vi.fn();
    Reflect.set(
      host.window,
      'ZoteroPane',
      libraryPane({}, (id) =>
        id === 'zotero-tb-search' ? { searchTextbox: { select, value: '' } } : null,
      ),
    );
    const controller = createController();
    try {
      controller.addWindow(host.window);
      for (const key of [' ', 'f', 'q']) {
        host.keydown({
          key,
          ctrlKey: false,
          metaKey: false,
          altKey: false,
          shiftKey: false,
          preventDefault: vi.fn(),
          stopPropagation: vi.fn(),
        } as unknown as KeyboardEvent);
      }
      expect(select).toHaveBeenCalledOnce();
      expect(mark).toHaveBeenCalledOnce();
    } finally {
      controller.shutdown();
      mark.mockRestore();
      if (originalZotero === undefined) Reflect.deleteProperty(globalThis, 'Zotero');
      else Reflect.set(globalThis, 'Zotero', originalZotero);
      if (originalServices === undefined) Reflect.deleteProperty(globalThis, 'Services');
      else Reflect.set(globalThis, 'Services', originalServices);
    }
  });

  it('leaves Escape in the native Zotero 11 query textbox for query completion and clearing', () => {
    const host = settingsMainHost();
    const textbox = Object.assign(host.window.document.createElement('input'), { blur: vi.fn() });
    const search = { searchTextbox: textbox, contains: (node: unknown) => node === textbox };
    Reflect.set(
      host.window,
      'ZoteroPane',
      libraryPane({}, (id) => (id === 'zotero-tb-search' ? search : null), 'tab-b'),
    );
    try {
      textbox.focus();
      const escape = host.press('Escape', textbox);
      expect(escape.preventDefault).not.toHaveBeenCalled();
      expect(escape.stopPropagation).not.toHaveBeenCalled();
      expect(textbox.blur).not.toHaveBeenCalled();
    } finally {
      host.controller.shutdown();
    }
  });
});

function settingsMainHost(
  initial: Record<string, boolean | number | string> = {},
  commands?: ControllerFixture['commands'],
) {
  vi.stubGlobal('Services', { focus: { focusedWindow: null } });
  const host = pickerMainWindow();
  const values = new Map<string, boolean | number | string>(Object.entries(initial));
  const writes: Array<[string, boolean | number | string]> = [];
  const observers = new Map<string, Set<() => void>>();
  const external = (key: string, value: boolean | number | string) => {
    values.set(key, value);
    for (const listener of [...(observers.get(key) ?? [])]) listener();
  };
  const controller = createController({
    preferences: {
      has: (key: string) => values.has(key),
      get: (key: string, fallback: boolean | number | string) => values.get(key) ?? fallback,
      set: (key: string, value: boolean | number | string) => {
        values.set(key, value);
        writes.push([key, value]);
        for (const listener of [...(observers.get(key) ?? [])]) listener();
      },
      clear: (key: string) => {
        values.delete(key);
        for (const listener of [...(observers.get(key) ?? [])]) listener();
      },
      observe: (key: string, listener: () => void) => {
        const group = observers.get(key) ?? new Set<() => void>();
        group.add(listener);
        observers.set(key, group);
        return () => group.delete(listener);
      },
    },
    logger,
    commands,
    reader: {
      rescan: () => {},
      deactivateInactive: () => {},
      forwardKey: () => {},
      captureJumpLocation: () => null,
      restoreJumpLocation: async () => null,
    },
  } as ControllerFixture);
  controller.addWindow(host.window);
  const press = (
    key: string,
    target?: EventTarget,
    options: Partial<KeyboardEvent> = {},
  ): KeyboardEvent => {
    const event = {
      key,
      target,
      ctrlKey: false,
      metaKey: false,
      altKey: false,
      shiftKey: false,
      preventDefault: vi.fn(),
      stopPropagation: vi.fn(),
      stopImmediatePropagation: vi.fn(),
      ...options,
    } as unknown as KeyboardEvent;
    host.keydown(event);
    return event;
  };
  const native = () => {
    const root = host.bodyChildren.find((child) => child.id === 'zotero-neo-settings-center');
    const view = [...nativeHosts].reverse().find((entry) => entry.root === root && !entry.disposed);
    if (!view) throw new Error('Expected Settings native host');
    return view;
  };
  const model = () => native().model as SettingsReactModel;
  const dispatch = (
    command: SettingsReactCommand extends infer C
      ? C extends { generation: number }
        ? Omit<C, 'generation'>
        : never
      : never,
  ) => {
    native().dispatch({ ...command, generation: model().generation } as SettingsReactCommand);
  };
  const drawer = () => host.bodyChildren.find((child) => child.id === 'zotero-neo-settings-center');
  const backdrop = () =>
    host.bodyChildren.find((child) => child.id === 'zotero-neo-settings-backdrop');
  return {
    ...host,
    controller,
    press,
    drawer,
    backdrop,
    values,
    writes,
    native,
    model,
    dispatch,
    external,
  };
}

describe('startup module configuration', () => {
  it('keeps core Main input and Settings available with every legacy module request off', () => {
    const disabled = Object.fromEntries(
      Object.keys(BUILTIN_MODULES).map((id) => [`modules.${id}.enabled`, false]),
    );
    const host = settingsMainHost({
      ...disabled,
      bindings: JSON.stringify({ 'main-normal:qq': 'scrollDown' }),
    });
    try {
      const event = host.press('j');
      expect(event.preventDefault).toHaveBeenCalled();
      expect(host.press('q').preventDefault).not.toHaveBeenCalled();
      expect(host.press('q').preventDefault).not.toHaveBeenCalled();
      expect(host.controller.openSettings(host.window)).toBe(true);
      expect(host.drawer()?.id).toBe('zotero-neo-settings-center');
    } finally {
      host.controller.shutdown();
    }
  });
});

describe('Main Add by Identifier', () => {
  it('opens the native capability once from a counted shortcut and from the command palette', async () => {
    const open = vi.spyOn(mainToolkit, 'openMainIdentifierLookup').mockReturnValue(true);
    const host = settingsMainHost();
    host.values.set('bindings', JSON.stringify({ 'main-normal:q': 'mainAddByIdentifier' }));
    Reflect.set(host.window, 'Zotero_Tabs', nativeTabs({ selectedID: 'tab-library' }));
    try {
      host.press('7');
      host.press('q');
      expect(open).toHaveBeenCalledExactlyOnceWith(host.window);

      host.press(':');
      await vi.waitFor(() =>
        expect(host.bodyChildren.some((node) => node.id === 'zv-picker-overlay')).toBe(true),
      );
      const overlay = host.bodyChildren.find((node) => node.id === 'zv-picker-overlay')!;
      const view = nativeHosts.find(
        (entry) => entry.root.parentElement === overlay && !entry.disposed,
      )!;
      await vi.waitFor(() => expect((view.model as PickerReactModel).loading).toBe(false));
      const input = view.parts.get('query') as HTMLInputElement & { emit(type: string): void };
      input.value = 'identifier';
      input.emit('input');
      await vi.waitFor(() => expect((view.model as PickerReactModel).rows).toHaveLength(1));
      host.press('Enter', input);
      await vi.waitFor(() => expect(open).toHaveBeenCalledTimes(2));
      expect(open).toHaveBeenLastCalledWith(host.window);
      expect(host.bodyChildren.some((node) => node.id === 'zv-picker-overlay')).toBe(false);
    } finally {
      host.controller.shutdown();
      open.mockRestore();
    }
  });

  it('requires the exact attached owner even when another or only one window remains', () => {
    const open = vi.spyOn(mainToolkit, 'openMainIdentifierLookup').mockReturnValue(true);
    const host = settingsMainHost();
    const other = pickerMainWindow();
    host.controller.addWindow(other.window);
    try {
      host.controller.windowCommand(other.window, 'mainAddByIdentifier', 1);
      expect(open).toHaveBeenCalledExactlyOnceWith(other.window);
      host.controller.removeWindow(other.window);
      host.controller.windowCommand(other.window, 'mainAddByIdentifier', 1);
      host.controller.windowCommand(null, 'mainAddByIdentifier', 1);
      expect(open).toHaveBeenCalledOnce();
      host.controller.windowCommand(host.window, 'mainAddByIdentifier', 1);
      expect(open).toHaveBeenCalledTimes(2);
      expect(open).toHaveBeenLastCalledWith(host.window);
    } finally {
      host.controller.shutdown();
      open.mockRestore();
    }
  });

  it('clears pending Neo input and leaves native keys, IME and Escape entirely untouched', () => {
    vi.useFakeTimers();
    const ownsInput = vi.spyOn(mainToolkit, 'mainIdentifierLookupOwnsInput').mockReturnValue(false);
    const open = vi.spyOn(mainToolkit, 'openMainIdentifierLookup').mockReturnValue(true);
    const host = settingsMainHost();
    const next = vi.fn();
    const previous = vi.fn();
    host.values.set(
      'bindings',
      JSON.stringify({ 'main-normal:x': 'nextTab', 'main-normal:xy': 'previousTab' }),
    );
    Reflect.set(
      host.window,
      'Zotero_Tabs',
      nativeTabs({
        selectedID: 'zotero-pane',
        _tabs: [],
        selectNext: next,
        selectPrev: previous,
      }),
    );
    const input = host.window.document.createElement('textarea');
    const blur = vi.fn();
    Reflect.set(input, 'blur', blur);
    try {
      host.press('x');
      vi.advanceTimersByTime(KEY_GUIDE_CONFIG.defaultDelayMs);
      host.controller.windowCommand(host.window, 'mainAddByIdentifier', 1);
      expect(host.bodyChildren.some((node) => node.id === 'zotero-neo-key-guide')).toBe(false);
      vi.advanceTimersByTime(KEY_GUIDE_CONFIG.idleTimeoutMs);
      expect(next).not.toHaveBeenCalled();
      host.press('5');
      host.press('x');
      vi.advanceTimersByTime(KEY_GUIDE_CONFIG.defaultDelayMs);
      expect(host.bodyChildren.some((node) => node.id === 'zotero-neo-key-guide')).toBe(true);
      ownsInput.mockReturnValue(true);
      Reflect.set(host.window.document, 'activeElement', input);
      for (const [key, options] of [
        ['Escape', {}],
        ['Enter', {}],
        ['Enter', { shiftKey: true }],
        ['j', {}],
        ['Process', { keyCode: 229 }],
        ['Escape', { isComposing: true }],
      ] as const) {
        const event = host.press(key, input, options);
        expect(event.preventDefault).not.toHaveBeenCalled();
        expect(event.stopPropagation).not.toHaveBeenCalled();
        expect(event.stopImmediatePropagation).not.toHaveBeenCalled();
      }
      expect(blur).not.toHaveBeenCalled();
      expect(host.bodyChildren.some((node) => node.id === 'zotero-neo-key-guide')).toBe(false);
      vi.advanceTimersByTime(KEY_GUIDE_CONFIG.idleTimeoutMs);
      expect(next).not.toHaveBeenCalled();
      expect(previous).not.toHaveBeenCalled();
      ownsInput.mockReturnValue(false);
      Reflect.set(host.window.document, 'activeElement', null);
      host.press('y');
      expect(previous).not.toHaveBeenCalled();
    } finally {
      host.controller.shutdown();
      ownsInput.mockRestore();
      open.mockRestore();
      vi.useRealTimers();
    }
  });
});

describe('Main retirement ownership', () => {
  it('retires every Main window after a live Selection style removal failure', () => {
    vi.useFakeTimers();
    const host = settingsMainHost();
    const other = pickerMainWindow();
    host.controller.addWindow(other.window);
    host.controller.openSettings(host.window);
    host.controller.openSettings(other.window);
    const style = host.bodyChildren.find((node) => node.id === 'zotero-neo-main-item-state-style')!;
    const remove = style.remove;
    const failure = new Error('live Selection style removal failed');
    Reflect.set(style, 'remove', () => {
      throw failure;
    });
    try {
      let observed: unknown;
      try {
        host.controller.shutdown();
      } catch (error) {
        observed = error;
      }
      expect(observed).toBe(failure);
      expect(host.drawer()).toBeUndefined();
      expect(other.bodyChildren.some((node) => node.id === 'zotero-neo-settings-center')).toBe(
        false,
      );
      expect(host.controller.openSettings()).toBe(false);
      const event = { key: 'H' } as KeyboardEvent & { _zvMainHandled?: boolean };
      host.keydown(event);
      other.keydown(event);
      expect(event._zvMainHandled).toBeUndefined();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      Reflect.set(style, 'remove', remove);
      style.remove();
      host.controller.shutdown();
      vi.useRealTimers();
    }
  });

  it('leaves replacement input and Reader activation untouched by retired Main callbacks', () => {
    vi.useFakeTimers();
    vi.stubGlobal('Services', { focus: { focusedWindow: null } });
    const host = pickerMainWindow();
    const listeners = new Map<string, EventListener[]>();
    const add = host.window.document.addEventListener.bind(host.window.document);
    Reflect.set(
      host.window.document,
      'addEventListener',
      (type: string, listener: EventListener) => {
        const entries = listeners.get(type) ?? [];
        entries.push(listener);
        listeners.set(type, entries);
        add(type, listener);
      },
    );
    Reflect.set(host.window.document, 'removeEventListener', () => {
      throw new Error('listener removal failed');
    });
    const scans: Array<() => void> = [];
    Reflect.set(host.window, 'setInterval', (callback: () => void) => {
      scans.push(callback);
      return scans.length;
    });
    let previousTabs = 0;
    Reflect.set(
      host.window,
      'Zotero_Tabs',
      nativeTabs({
        _tabs: [{ id: 'library', title: 'Library', type: 'library' }],
        selectedID: 'library',
        selectPrev: () => {
          previousTabs += 1;
        },
      }),
    );
    let readerScans = 0;
    let readerDeactivations = 0;
    const dependencies = {
      preferences: defaultPreferences,
      logger,
      reader: {
        rescan: () => {
          readerScans += 1;
        },
        deactivateInactive: () => {
          readerDeactivations += 1;
        },
        forwardKey: () => {},
        captureJumpLocation: () => null,
        restoreJumpLocation: async () => null,
      },
    } as ControllerFixture;
    const retired = createController(dependencies);
    const current = createController(dependencies);
    try {
      retired.addWindow(host.window);
      const keydown = listeners.get('keydown')![0]!;
      const focusin = listeners.get('focusin')![0]!;
      const scan = scans[0]!;
      retired.shutdown();
      current.addWindow(host.window);
      const before = [readerScans, readerDeactivations];
      scan();
      focusin({ target: null } as unknown as Event);
      expect([readerScans, readerDeactivations]).toEqual(before);
      const event = {
        key: 'H',
        ctrlKey: false,
        metaKey: false,
        altKey: false,
        preventDefault: vi.fn(),
        stopPropagation: vi.fn(),
      } as unknown as KeyboardEvent & { _zvMainHandled?: boolean };
      keydown(event);
      expect(event._zvMainHandled).toBeUndefined();
      expect(event.preventDefault).not.toHaveBeenCalled();
      host.keydown(event);
      expect(previousTabs).toBe(1);
    } finally {
      retired.shutdown();
      current.shutdown();
      vi.useRealTimers();
    }
  });

  it('keeps newer Main feedback visible through an older deadline and cancels it on disposal', () => {
    vi.useFakeTimers();
    const host = pickerMainWindow();
    const session = new MainWindowSession(
      host.window,
      defaultPreferences,
      new BuiltinModuleRuntime(defaultPreferences, logger, OPTIONAL_MODULE_DEFAULTS),
    );
    const navigation = new MainNavigation(logger, () => {});
    try {
      navigation.status(session, 'A', 2000);
      vi.advanceTimersByTime(1900);
      navigation.status(session, 'B', 2000);
      vi.advanceTimersByTime(100);
      expect(nativeNotices.get(session.status)?.visible).toBe(true);
      vi.advanceTimersByTime(1900);
      expect(nativeNotices.get(session.status)?.visible).toBe(false);
      navigation.status(session, 'C', 2000);
      session.dispose();
      expect(vi.getTimerCount()).toBe(0);
      expect(host.bodyChildren).not.toContain(session.status);
    } finally {
      session.dispose();
      vi.useRealTimers();
    }
  });
});

describe('Main Current Item Notes target', () => {
  it('freezes Main Cursor notes independently of native and persistent Selection', async () => {
    vi.useFakeTimers();
    const host = settingsMainHost();
    const sources: PickerProvider[] = [];
    const open = vi
      .spyOn(FuzzyPicker.prototype, 'open')
      .mockImplementation(async (_window, _session, _scope, options) => {
        if (options?.source) sources.push(options.source);
      });
    const papers = [1, 2, 3].map(
      (id) =>
        ({
          id,
          libraryID: 1,
          isAttachment: () => false,
          isNote: () => false,
          getNotes: () => [id + 10],
          getDisplayTitle: () => `Paper ${id}`,
        }) as unknown as Zotero.Item,
    );
    const notes = [11, 12, 13].map(
      (id) =>
        ({
          id,
          libraryID: 1,
          parentItemID: id - 10,
          isNote: () => true,
          getNote: () => `<p>Note ${id}</p>`,
          getNoteTitle: () => `Note ${id}`,
        }) as unknown as Zotero.Item,
    );
    const items = new Map([...papers, ...notes].map((item) => [item.id, item]));
    vi.stubGlobal('Zotero', {
      locale: 'en-US',
      Items: {
        get: (id: number | number[]) =>
          Array.isArray(id) ? id.map((entry) => items.get(entry)) : items.get(id),
      },
    });
    const active = host.window.document.createElementNS('http://www.w3.org/1999/xhtml', 'div');
    let focused = 2;
    const selection = {
      get focused() {
        return focused;
      },
      select: (row: number) => {
        focused = row;
      },
    };
    Reflect.set(host.window.document, 'activeElement', active);
    Reflect.set(
      host.window,
      'Zotero_Tabs',
      nativeTabs({
        _tabs: [{ id: 'library', type: 'library' }],
        selectedID: 'library',
      }),
    );
    Reflect.set(
      host.window,
      'ZoteroPane',
      libraryPane(
        {
          getSelectedItems: () => [papers[0], papers[2]],
          itemsView: {
            rowCount: papers.length,
            selection,
            domEl: { contains: (node: unknown) => node === active },
            getRow: (row: number) => ({ isObjectRow: true, ref: papers[row] }),
            getRowIndexByID: (id: number) => id - 1,
          },
        },
        undefined,
        'library',
      ),
    );
    try {
      host.press('s', active);
      focused = 1;
      for (const key of [' ', 'f', 'n']) host.press(key, active);
      const source = sources[0];
      if (!source) throw new Error('Notes candidates were not opened');
      focused = 0;
      expect((await source.load()).map((item) => item.id)).toEqual([12]);
      expect(
        (await source.alternateSource!.provider().alternateSource!.provider().load()).map(
          (item) => item.id,
        ),
      ).toEqual([12]);
    } finally {
      open.mockRestore();
      host.controller.shutdown();
      vi.useRealTimers();
    }
  });

  it('opens a note in the owning detached Reader window without requiring a Library tab', async () => {
    const host = settingsMainHost();
    vi.stubGlobal('Zotero', { initialized: false, Libraries: { userLibraryID: 1 } });
    const tabs = nativeTabs({
      selectedID: 'reader-tab',
      _tabs: [{ id: 'reader-tab', type: 'reader' }],
    });
    const openNote = vi.fn(async () => {
      tabs._tabs.push({ id: 'note-tab', type: 'note' });
      tabs.select('note-tab');
    });
    Reflect.set(host.window, 'Zotero_Tabs', tabs);
    Reflect.set(host.window, 'ZoteroPane', { libraryView: null, openNote });
    let picker: PickerOpenOptions | undefined;
    const open = vi
      .spyOn(FuzzyPicker.prototype, 'open')
      .mockImplementation(async (_window, session, _scope, options) => {
        picker = options;
        session.picker.options = options;
      });
    try {
      host.controller.openNotesPicker(host.window, undefined);
      const confirm = picker?.confirm;
      if (!confirm) throw new Error('Notes picker was not admitted');
      await confirm({ id: 42, title: 'Note', search: 'note' }, false);
      expect(openNote).toHaveBeenCalledExactlyOnceWith(42, { openInWindow: false });
      expect(tabs.selectedID).toBe('note-tab');
      expect(tabs._tabs.map(({ type }) => type)).toEqual(['reader', 'note']);
    } finally {
      open.mockRestore();
      host.controller.shutdown();
    }
  });
});

describe('Main Settings Center shell', () => {
  it('opens once, remembers its section and restores focus on backdrop close', async () => {
    const host = settingsMainHost();
    const prior = host.window.document.createElementNS('http://www.w3.org/1999/xhtml', 'button');
    host.window.document.body?.append(prior);
    prior.focus();
    try {
      host.press(' ');
      host.press('p');
      host.press('s');
      const panel = host.drawer();
      const view = host.native();
      await view.ready;
      expect(host.window.document.activeElement).toBe(view.parts.get('heading'));
      host.dispatch({ type: 'section', section: 'Reader' });
      expect(host.controller.openSettings(host.window)).toBe(true);
      expect(host.drawer()).toBe(panel);
      const backdrop = host.backdrop() as HTMLElement & {
        emit(type: string, event?: Partial<Event>): void;
        listenerCount(type: string): number;
      };
      backdrop.emit('click', { target: panel });
      expect(host.drawer()).toBe(panel);
      backdrop.emit('click');
      expect(host.drawer()).toBeUndefined();
      expect(host.backdrop()).toBeUndefined();
      expect(view.disposed).toBe(true);
      expect(backdrop.listenerCount('click')).toBe(0);
      expect(host.window.document.activeElement).toBe(prior);
      host.controller.openSettings(host.window);
      expect(host.model().section).toBe('Reader');
    } finally {
      host.controller.shutdown();
    }
  });

  it('saves Prefix Guide controls live and clamps the delay', () => {
    const host = settingsMainHost();
    try {
      host.controller.openSettings(host.window);
      host.dispatch({ type: 'section', section: 'Keybindings' });
      host.dispatch({ type: 'keybindings', command: { type: 'guide-enabled', value: false } });
      host.dispatch({
        type: 'keybindings',
        command: { type: 'guide-number', setting: 'delayMs', value: 9000 },
      });
      expect(host.values.get('keyGuide.enabled')).toBe(false);
      expect(host.values.get('keyGuide.delayMs')).toBe(KEY_GUIDE_CONFIG.maxDelayMs);
      const page = host.model().page;
      expect(page.kind === 'keybindings' && page.model.guide.delayMs).toBe(
        KEY_GUIDE_CONFIG.maxDelayMs,
      );
      host.external('keyGuide.enabled', true);
      const updated = host.model().page;
      expect(updated.kind === 'keybindings' && updated.model.guide.enabled).toBe(true);
    } finally {
      host.controller.shutdown();
    }
  });

  it('changes the leader in settings and shows the effective default keyboard shortcuts', () => {
    const host = settingsMainHost({ bindings: '{"main-normal:<Space>ff":null}' });
    try {
      host.controller.openSettings(host.window);
      host.dispatch({ type: 'section', section: 'Keybindings' });
      host.dispatch({ type: 'keybindings', command: { type: 'leader', value: ';' } });
      expect(host.values.get(LEADER_PREFERENCE_KEY)).toBe(';');
      expect(host.values.get('bindings')).toBe('{"main-normal:<Space>ff":null}');
      const page = host.model().page;
      if (page.kind !== 'keybindings') throw new Error('Expected Keybindings');
      const main = page.model.catalog.filter(({ context }) => context === 'main-normal');
      expect(main.find(({ action }) => action === 'findCollectionItems')).toMatchObject({
        keys: [';fc'],
        source: 'default',
      });
      expect(main.find(({ action }) => action === 'findAllItems')?.keys).not.toContain(';ff');
      host.dispatch({ type: 'keybindings', command: { type: 'leader', value: '<Esc>' } });
      expect(host.values.get(LEADER_PREFERENCE_KEY)).toBe(';');
    } finally {
      host.controller.shutdown();
    }
  });

  it('switches workspace language live and keeps Advanced writes active', () => {
    const host = settingsMainHost({ language: 'en' });
    try {
      host.controller.openSettings(host.window);
      host.dispatch({ type: 'section', section: 'Advanced' });
      const english = host.model();
      host.dispatch({ type: 'form', command: { type: 'value', id: 'language', value: 'zh-CN' } });
      expect(host.values.get('language')).toBe('zh-CN');
      expect(host.model().language).toBe('zh-CN');
      expect(host.model().sections.find((section) => section.id === 'Advanced')?.label).not.toBe(
        english.sections.find((section) => section.id === 'Advanced')?.label,
      );
      host.dispatch({ type: 'form', command: { type: 'value', id: 'tagSeparator', value: '::' } });
      expect(host.values.get('tags.separator')).toBe('::');
      host.dispatch({ type: 'form', command: { type: 'value', id: 'tagSeparator', value: '' } });
      expect(host.values.get('tags.separator')).toBe('');
      host.dispatch({ type: 'form', command: { type: 'value', id: 'language', value: 'en' } });
      expect(host.model().language).toBe('en');
    } finally {
      host.controller.shutdown();
    }
  });

  it('keeps unexpected outside focus when closed by the view', () => {
    const host = settingsMainHost();
    const outside = host.window.document.createElementNS('http://www.w3.org/1999/xhtml', 'button');
    host.window.document.body?.append(outside);
    try {
      host.controller.openSettings(host.window);
      outside.focus();
      host.dispatch({ type: 'close' });
      expect(host.window.document.activeElement).toBe(outside);
      expect(host.backdrop()).toBeUndefined();
    } finally {
      host.controller.shutdown();
    }
  });

  it('discards unadded themes on close, backdrop, and Escape', () => {
    const host = settingsMainHost();
    try {
      for (const method of ['close', 'backdrop', 'Escape'] as const) {
        host.controller.openSettings(host.window);
        host.dispatch({ type: 'appearance', command: { type: 'create' } });
        const editing = host.model().page;
        expect(editing.kind === 'appearance' && editing.model.view).toBe('editor');
        expect(host.values.has('appearance.interaction.customThemes')).toBe(false);
        if (method === 'close') host.dispatch({ type: 'close' });
        else if (method === 'backdrop')
          (host.backdrop() as HTMLElement & { emit(type: string): void }).emit('click');
        else host.press('Escape');
        expect(host.drawer()).toBeUndefined();
        expect(host.values.has('appearance.interaction.customThemes')).toBe(false);
        host.controller.openSettings(host.window);
        const page = host.model().page;
        expect(page.kind === 'appearance' && page.model.view).toBe('library');
        host.dispatch({ type: 'close' });
      }
    } finally {
      host.controller.shutdown();
    }
  });

  it('fences outside Main input, lets inside input through, and respects composing Escape', () => {
    const host = settingsMainHost();
    try {
      host.controller.openSettings(host.window);
      const outside = host.window.document.createElementNS(
        'http://www.w3.org/1999/xhtml',
        'button',
      );
      host.window.document.body?.append(outside);
      for (const key of ['v', 'j', ':'])
        expect(host.press(key, outside).preventDefault).toHaveBeenCalledOnce();
      expect(host.bodyChildren.some((node) => node.id === 'zv-picker-overlay')).toBe(false);
      const inside = host.native().parts.get('heading')!;
      expect(host.press('a', inside).preventDefault).not.toHaveBeenCalled();
      expect(
        host.press('Escape', inside, { isComposing: true, keyCode: 229 }).preventDefault,
      ).not.toHaveBeenCalled();
      expect(host.drawer()).toBeDefined();
      const escape = host.press('Escape', outside);
      expect(escape.preventDefault).toHaveBeenCalledOnce();
      expect(host.drawer()).toBeUndefined();
    } finally {
      host.controller.shutdown();
    }
  });

  it('traps modal Tab in both directions but leaves the recorder and composition in control', () => {
    const host = settingsMainHost();
    try {
      host.controller.openSettings(host.window);
      const panel = host.drawer()! as HTMLElement & {
        emit(type: string, event: Partial<KeyboardEvent>): void;
      };
      const first = host.window.document.createElementNS('http://www.w3.org/1999/xhtml', 'button');
      const details = host.window.document.createElementNS(
        'http://www.w3.org/1999/xhtml',
        'details',
      );
      const disclosure = host.window.document.createElementNS(
        'http://www.w3.org/1999/xhtml',
        'summary',
      );
      const last = host.window.document.createElementNS('http://www.w3.org/1999/xhtml', 'button');
      details.append(disclosure, last);
      panel.append(first, details);
      const preventDefault = vi.fn();
      disclosure.focus();
      panel.emit('keydown', { key: 'Tab', target: disclosure, preventDefault });
      expect(preventDefault).toHaveBeenCalledOnce();
      expect(host.window.document.activeElement).toBe(first);
      preventDefault.mockClear();
      panel.emit('keydown', { key: 'Tab', shiftKey: true, target: first, preventDefault });
      expect(preventDefault).toHaveBeenCalledOnce();
      expect(host.window.document.activeElement).toBe(disclosure);
      preventDefault.mockClear();
      details.setAttribute('open', '');
      last.focus();
      panel.emit('keydown', { key: 'Tab', target: last, preventDefault });
      expect(preventDefault).toHaveBeenCalledOnce();
      expect(host.window.document.activeElement).toBe(first);
      preventDefault.mockClear();
      panel.emit('keydown', { key: 'Tab', shiftKey: true, target: first, preventDefault });
      expect(preventDefault).toHaveBeenCalledOnce();
      expect(host.window.document.activeElement).toBe(last);
      preventDefault.mockClear();
      disclosure.focus();
      panel.emit('keydown', { key: 'Tab', target: disclosure, preventDefault });
      expect(preventDefault).not.toHaveBeenCalled();
      expect(host.window.document.activeElement).toBe(disclosure);
      const recorder = host.window.document.createElementNS(
        'http://www.w3.org/1999/xhtml',
        'div',
      ) as HTMLElement;
      recorder.setAttribute('tabindex', '0');
      recorder.setAttribute('data-neo-ui-key-scope', 'recorder');
      panel.append(recorder);
      recorder.focus();
      panel.emit('keydown', { key: 'Escape', target: recorder, preventDefault });
      expect(preventDefault).not.toHaveBeenCalled();
      expect(host.drawer()).toBe(panel);
      panel.emit('keydown', { key: 'Tab', target: recorder, preventDefault });
      expect(preventDefault).toHaveBeenCalledOnce();
      expect(host.window.document.activeElement).toBe(first);

      recorder.setAttribute('data-neo-ui-record-next', '');
      recorder.focus();
      preventDefault.mockClear();
      panel.emit('keydown', { key: 'Tab', target: recorder, preventDefault });
      panel.emit('keydown', { key: 'Escape', target: recorder, preventDefault });
      expect(preventDefault).not.toHaveBeenCalled();
      expect(host.window.document.activeElement).toBe(recorder);
      expect(host.drawer()).toBe(panel);

      first.focus();
      panel.emit('keydown', { key: 'Tab', shiftKey: true, target: recorder, preventDefault });
      expect(preventDefault).toHaveBeenCalledOnce();
      expect(host.window.document.activeElement).toBe(recorder);

      const nested = host.window.document.createElementNS('http://www.w3.org/1999/xhtml', 'input');
      recorder.append(nested);
      nested.focus();
      preventDefault.mockClear();
      panel.emit('keydown', { key: 'Tab', target: nested, preventDefault });
      expect(preventDefault).toHaveBeenCalledOnce();
      expect(host.window.document.activeElement).toBe(first);
      preventDefault.mockClear();
      panel.emit('keydown', { key: 'Escape', target: first, isComposing: true, preventDefault });
      expect(preventDefault).not.toHaveBeenCalled();
      expect(host.drawer()).toBe(panel);
      panel.emit('keydown', { key: 'Escape', target: first, preventDefault });
      expect(preventDefault).toHaveBeenCalledOnce();
      expect(host.drawer()).toBeUndefined();
    } finally {
      host.controller.shutdown();
    }
  });

  it('retains a saved custom editor and palette mode across navigation and close', () => {
    const host = settingsMainHost();
    try {
      host.controller.openSettings(host.window);
      host.dispatch({ type: 'appearance', command: { type: 'create' } });
      host.dispatch({ type: 'appearance', command: { type: 'mode', value: 'dark' } });
      host.dispatch({
        type: 'appearance',
        command: { type: 'hex', key: 'yellow', value: '#123456' },
      });
      host.dispatch({ type: 'appearance', command: { type: 'add' } });
      expect(host.values.get('appearance.interaction.customThemes')).toBeDefined();
      const library = host.model().page;
      if (library.kind !== 'appearance') throw new Error('Expected Appearance');
      const custom = library.model.themes.find((theme) => theme.custom)!;
      host.dispatch({ type: 'appearance', command: { type: 'edit', id: custom.id } });
      host.dispatch({ type: 'section', section: 'Interaction' });
      host.dispatch({ type: 'section', section: 'Appearance' });
      let page = host.model().page;
      expect(page.kind === 'appearance' && page.model.editor?.hex.dark.yellow).toBe('#123456');
      host.dispatch({ type: 'close' });
      host.controller.openSettings(host.window);
      page = host.model().page;
      expect(page.kind === 'appearance' && page.model.editor?.mode).toBe('dark');
      expect(page.kind === 'appearance' && page.model.editor?.hex.dark.yellow).toBe('#123456');
    } finally {
      host.controller.shutdown();
    }
  });

  it('rejects stale shortcut saves and keeps confirmed changes across navigation and language changes', () => {
    const host = settingsMainHost();
    try {
      host.controller.openSettings(host.window);
      host.dispatch({ type: 'section', section: 'Keybindings' });
      host.dispatch({
        type: 'keybindings',
        command: { type: 'record', context: 'main-normal', action: 'mainNavDown', previous: 'j' },
      });
      const stale = host.model().generation;
      const token = recordableKey({
        key: 'F8',
        ctrlKey: false,
        altKey: false,
        metaKey: false,
        shiftKey: false,
      });
      if (!token) throw new Error('F8 should be recordable');
      host.dispatch({ type: 'keybindings', command: { type: 'record-key', token } });
      host
        .native()
        .dispatch({ generation: stale, type: 'keybindings', command: { type: 'save-edit' } });
      expect(host.values.has('bindings')).toBe(false);
      host.dispatch({ type: 'keybindings', command: { type: 'save-edit' } });
      expect(JSON.parse(String(host.values.get('bindings')))).toMatchObject({
        'main-normal:j': null,
        'main-normal:<F8>': 'mainNavDown',
      });
      host.dispatch({ type: 'section', section: 'Advanced' });
      host.dispatch({ type: 'form', command: { type: 'value', id: 'language', value: 'zh-CN' } });
      host.dispatch({ type: 'section', section: 'Keybindings' });
      const page = host.model().page;
      if (page.kind !== 'keybindings') throw new Error('Expected Keybindings');
      expect(
        page.model.catalog.find(
          ({ context, action }) => context === 'main-normal' && action === 'mainNavDown',
        ),
      ).toMatchObject({ keys: ['<F8>'] });
      const retired = host.native();
      const generation = host.model().generation;
      host.dispatch({ type: 'close' });
      host.controller.openSettings(host.window);
      retired.dispatch({ generation, type: 'section', section: 'Advanced' });
      expect(host.model().section).toBe('Keybindings');
    } finally {
      host.controller.shutdown();
    }
  });

  it('saves module requests immediately', () => {
    const host = settingsMainHost();
    try {
      host.controller.openSettings(host.window);
      host.dispatch({ type: 'section', section: 'Modules' });
      host.dispatch({
        type: 'form',
        command: { type: 'value', id: 'modules.request.reader-hints', value: false },
      });
      expect(host.values.get('modules.reader-hints.enabled')).toBe(false);
    } finally {
      host.controller.shutdown();
    }
  });

  it('fences pending input and retires a loading view before readiness', async () => {
    setDeferredSettings(true);
    const host = settingsMainHost();
    const prior = host.window.document.createElementNS('http://www.w3.org/1999/xhtml', 'button');
    host.window.document.body?.append(prior);
    prior.focus();
    try {
      host.controller.openSettings(host.window);
      const view = host.native();
      view.dispatch({ generation: host.model().generation, type: 'section', section: 'Advanced' });
      expect(host.model().section).toBe('Appearance');
      expect(host.press('j', prior).preventDefault).toHaveBeenCalledOnce();
      host.press('Escape', prior);
      expect(view.disposed).toBe(true);
      expect(host.drawer()).toBeUndefined();
      view.resolve();
      await expect(view.ready).rejects.toThrow('retired before mount');
      await Promise.resolve();
      expect(view.mounted).toBe(false);
      expect(host.window.document.activeElement).toBe(prior);
    } finally {
      host.controller.shutdown();
    }
  });

  it('rejects ambiguous ownerless opens and uses only an attached owner or sole fallback', () => {
    vi.stubGlobal('Services', { focus: { focusedWindow: null } });
    const first = pickerMainWindow();
    const second = pickerMainWindow();
    const controller = createController();
    expect(controller.openSettings()).toBe(false);
    controller.addWindow(first.window);
    controller.addWindow(second.window);
    expect(controller.openSettings()).toBe(false);
    expect(controller.openSettings({} as Window)).toBe(false);
    expect(controller.openSettings(second.window)).toBe(true);
    expect(first.bodyChildren.some((node) => node.id === 'zotero-neo-settings-center')).toBe(false);
    expect(second.bodyChildren.some((node) => node.id === 'zotero-neo-settings-center')).toBe(true);
    controller.removeWindow(second.window);
    expect(controller.openSettings(second.window)).toBe(false);
    expect(first.bodyChildren.some((node) => node.id === 'zotero-neo-settings-center')).toBe(false);
    expect(controller.openSettings()).toBe(true);
    expect(first.bodyChildren.some((node) => node.id === 'zotero-neo-settings-center')).toBe(true);
    controller.shutdown();
    expect(first.bodyChildren.some((node) => node.id === 'zotero-neo-settings-center')).toBe(false);
  });

  it('opens Neo Settings through the named Reader operation without switching tabs', () => {
    vi.stubGlobal('Services', { focus: { focusedWindow: null } });
    const host = settingsMainHost();
    Reflect.set(
      host.window,
      'Zotero_Tabs',
      nativeTabs({
        _tabs: [{ id: 'reader-tab', title: 'Reader', type: 'reader' }],
        selectedID: 'reader-tab',
      }),
    );
    try {
      host.controller.windowCommand(host.window, 'openNeoSettings', 1);
      expect(host.drawer()?.id).toBe('zotero-neo-settings-center');
      expect(host.window.Zotero_Tabs?.selectedID).toBe('reader-tab');
    } finally {
      host.controller.shutdown();
    }
  });

  it('includes the canonical Neo Settings action in Main Command Palette candidates', async () => {
    const commands = createCommandsProvider({
      mode: 'main',
      bindingMode: 'main-normal',
      actions: ['openNeoSettings'],
      bindings: resolveBindings(''),
      language: 'en',
      execute: () => {},
    });
    expect(await commands.load()).toContainEqual(
      expect.objectContaining({
        id: 'openNeoSettings',
        title: 'Neo: Settings',
        meta: '<Space>ps',
      }),
    );
  });
});

describe('Open Zotero Bases', () => {
  const pluginID = 'zotero-bases@zhongyangchuwu.github.io';
  const getAddonByID = vi.fn();
  const active = { id: pluginID, type: 'extension', isActive: true };
  const bases: { api?: unknown } = {};
  let originalChromeUtils: PropertyDescriptor | undefined;
  let originalZotero: PropertyDescriptor | undefined;

  beforeEach(() => {
    originalChromeUtils = Object.getOwnPropertyDescriptor(globalThis, 'ChromeUtils');
    originalZotero = Object.getOwnPropertyDescriptor(globalThis, 'Zotero');
    Reflect.set(globalThis, 'ChromeUtils', {
      importESModule: () => ({ AddonManager: { getAddonByID } }),
    });
    Reflect.set(globalThis, 'Zotero', { ...originalZotero?.value, ZoteroBases: bases });
    getAddonByID.mockReset().mockResolvedValue(active);
    bases.api = undefined;
  });

  afterEach(() => {
    if (originalChromeUtils) Object.defineProperty(globalThis, 'ChromeUtils', originalChromeUtils);
    else Reflect.deleteProperty(globalThis, 'ChromeUtils');
    if (originalZotero) Object.defineProperty(globalThis, 'Zotero', originalZotero);
    else Reflect.deleteProperty(globalThis, 'Zotero');
  });

  describe.each(['en', 'zh-CN'] as const)('default shortcut in %s', (language) => {
    it.each([
      {
        state: 'missing',
        en: '→ Install Zotero Bases with <Space>pp, then i',
        zh: '→ 按 <Space>pp，再按 i 安装 Zotero Bases',
      },
      {
        state: 'disabled',
        en: '→ Enable Zotero Bases in Plugin Manager (<Space>pp)',
        zh: '→ 在 Plugin Manager（<Space>pp）中启用 Zotero Bases',
      },
      {
        state: 'no API',
        en: '→ Update Zotero Bases in Plugin Manager (<Space>pp)',
        zh: '→ 在 Plugin Manager（<Space>pp）中更新 Zotero Bases',
      },
      {
        state: 'wrong version',
        en: '→ Update Zotero Bases in Plugin Manager (<Space>pp)',
        zh: '→ 在 Plugin Manager（<Space>pp）中更新 Zotero Bases',
      },
      {
        state: 'rejected',
        en: 'Could not open Zotero Bases',
        zh: '无法打开 Zotero Bases',
      },
      { state: 'available', en: null, zh: null },
    ])('handles $state', async ({ state, en, zh }) => {
      const open = vi.fn(async () => {
        if (state === 'rejected') throw new Error('Bases launch rejected');
      });
      if (state === 'missing') getAddonByID.mockResolvedValue(null);
      if (state === 'disabled') getAddonByID.mockResolvedValue({ ...active, isActive: false });
      if (state !== 'no API') bases.api = { version: state === 'wrong version' ? 2 : 1, open };
      const host = settingsMainHost({ [LANGUAGE_PREFERENCE_KEY]: language });
      try {
        for (const key of [' ', 'o', 'b'])
          expect(host.press(key).preventDefault).toHaveBeenCalledOnce();

        expect(getAddonByID).toHaveBeenCalledExactlyOnceWith(pluginID);
        if (state === 'available') {
          await vi.waitFor(() =>
            expect(open).toHaveBeenCalledExactlyOnceWith({ window: host.window }),
          );
          expect(nativeNotices.size).toBe(0);
        } else {
          await vi.waitFor(() =>
            expect([...nativeNotices.values()]).toContainEqual({
              text: language === 'en' ? en : zh,
              visible: true,
              kind: state === 'rejected' ? 'error' : 'info',
            }),
          );
          if (state === 'rejected')
            expect(open).toHaveBeenCalledExactlyOnceWith({ window: host.window });
          else expect(open).not.toHaveBeenCalled();
        }
      } finally {
        host.controller.shutdown();
      }
    });
  });

  it.each([
    { language: 'en', title: 'Open Zotero Bases', unbound: 'Unbound' },
    { language: 'zh-CN', title: '打开 Zotero Bases', unbound: '未绑定' },
  ])(
    'finds and executes the unbound action in $language palette',
    async ({ language, title, unbound }) => {
      const open = vi.fn(async () => {});
      bases.api = { version: 1, open };
      const host = settingsMainHost({
        [LANGUAGE_PREFERENCE_KEY]: language,
        bindings: '{"main-normal:<Space>ob":null}',
      });
      try {
        host.press(':');
        const findPicker = () =>
          nativeHosts.find((entry) => entry.root.parentElement?.id === 'zv-picker-overlay');
        await vi.waitFor(() => expect(findPicker()?.parts.has('query')).toBe(true));
        const picker = findPicker()!;
        const input = picker.parts.get('query') as HTMLInputElement & { emit(type: string): void };
        input.value = title;
        input.emit('input');
        await vi.waitFor(() => {
          const model = picker.model as PickerReactModel;
          expect(model.previewTitle).toBe(title);
          expect(model.rows[model.selected]?.columns?.[2]?.text).toBe(unbound);
          expect(model.panes).toBe(1);
        });

        host.press('Enter', picker.parts.get('results'));
        await vi.waitFor(() =>
          expect(open).toHaveBeenCalledExactlyOnceWith({ window: host.window }),
        );
        expect(picker.disposed).toBe(true);
      } finally {
        host.controller.shutdown();
      }
    },
  );

  it('routes the installed command once and shows one Bases opener in the Main palette', async () => {
    const commands = createEcosystemCommands();
    const run = vi.fn();
    const remove = commands.registerCommand({
      id: 'bases.open',
      title: 'Open Zotero Bases Board',
      surfaces: ['main'],
      defaultBinding: '<leader>ob',
      run,
    });
    const host = settingsMainHost({ language: 'en' }, commands);
    try {
      expect(commands.isBindingClaimed('bases.open', host.window)).toBe(true);
      for (const key of [' ', 'o', 'b'])
        expect(host.press(key).preventDefault).toHaveBeenCalledOnce();
      expect(run).toHaveBeenCalledExactlyOnceWith({
        window: host.window,
        surface: 'main',
        count: 0,
      });
      expect(getAddonByID).not.toHaveBeenCalled();

      host.press(':');
      const findPicker = () =>
        nativeHosts.find(
          (entry) => !entry.disposed && entry.root.parentElement?.id === 'zv-picker-overlay',
        );
      await vi.waitFor(() => expect(findPicker()?.parts.has('query')).toBe(true));
      const picker = findPicker()!;
      const input = picker.parts.get('query') as HTMLInputElement & { emit(type: string): void };
      input.value = 'Open Zotero Bases';
      input.emit('input');
      await vi.waitFor(() => {
        const model = picker.model as PickerReactModel;
        expect(model.previewTitle).toBe('Open Zotero Bases Board');
        expect(model.rows.some((row) => row.columns?.[0]?.text === 'Open Zotero Bases')).toBe(
          false,
        );
      });
      host.press('Enter', picker.parts.get('results'));
      await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(2));
      host.press(':');
      await vi.waitFor(() => expect(findPicker()?.parts.has('query')).toBe(true));
      const reopened = findPicker()!;
      const query = reopened.parts.get('query') as HTMLInputElement & { emit(type: string): void };
      query.value = 'Open Zotero Bases';
      query.emit('input');
      await vi.waitFor(() =>
        expect((reopened.model as PickerReactModel).previewTitle).toBe('Open Zotero Bases Board'),
      );
      remove();
      expect(commands.isBindingClaimed('bases.open', host.window)).toBe(false);
      await vi.waitFor(() => {
        const model = reopened.model as PickerReactModel;
        expect(model.count).toMatch(/^0\/[1-9]\d*$/);
        expect(model.rows).toEqual([]);
      });
    } finally {
      host.controller.shutdown();
      commands.dispose();
    }
  });
});

describe('Main command palette', () => {
  it('runs Open Jump Trail from the command palette even when both shortcuts are unbound', async () => {
    const host = settingsMainHost({
      [LANGUAGE_PREFERENCE_KEY]: 'en',
      bindings: '{"main-normal:<Space>j":null,"main-normal:<M-Up>":null}',
    });
    try {
      host.press(':');
      const findPicker = () =>
        nativeHosts.find((entry) => entry.root.parentElement?.id === 'zv-picker-overlay');
      await vi.waitFor(() => expect(findPicker()?.parts.has('query')).toBe(true));
      const picker = findPicker()!;
      const query = picker.parts.get('query') as HTMLInputElement & { emit(type: string): void };
      query.value = 'Open Jump Trail';
      query.emit('input');
      await vi.waitFor(() => {
        const model = picker.model as PickerReactModel;
        expect(model.previewTitle).toBe('Open Jump Trail');
        expect(model.rows[model.selected]?.columns?.at(-1)?.text).toBe('Unbound');
      });
      host.press('Enter', picker.parts.get('results'));
      await vi.waitFor(() => {
        expect(picker.disposed).toBe(true);
        expect(host.bodyChildren.some((node) => node.classList.contains('neo-jump-trail'))).toBe(
          true,
        );
      });
    } finally {
      host.controller.shutdown();
    }
  });

  it('opens through the canonical ActionId path in the owner window', async () => {
    vi.stubGlobal('Services', { focus: { focusedWindow: null } });
    const host = pickerMainWindow();
    const controller = createController();
    controller.addWindow(host.window);

    const colon = {
      key: ':',
      ctrlKey: false,
      metaKey: false,
      altKey: false,
      preventDefault: vi.fn(),
      stopPropagation: vi.fn(),
    } as unknown as KeyboardEvent;
    host.keydown(colon);
    await vi.waitFor(() =>
      expect(host.bodyChildren.some((child) => child.id === 'zv-picker-overlay')).toBe(true),
    );
    controller.shutdown();
  });

  it.each([
    new Error('missing Reader view'),
    Object.create(null, {
      toString: {
        value: () => {
          throw new Error('dead error wrapper');
        },
      },
      stack: {
        get: () => {
          throw new Error('dead stack wrapper');
        },
      },
    }),
  ])(
    'keeps Main shortcuts attached when Reader rescan fails during startup (%#)',
    async (failure) => {
      vi.stubGlobal('Services', { focus: { focusedWindow: null } });
      const host = pickerMainWindow();
      const debug = vi.fn();
      const controller = createController({
        preferences: defaultPreferences,
        logger: { debug, diagnostic: vi.fn() },
        reader: {
          start: () => {},
          shutdown: () => {},
          rescan: () => {
            throw failure;
          },
          deactivateInactive: () => {},
          forwardKey: () => {},
          captureJumpLocation: () => null,
          restoreJumpLocation: async () => null,
        },
      } as ControllerFixture);

      controller.addWindow(host.window);

      host.keydown({
        key: ':',
        ctrlKey: false,
        metaKey: false,
        altKey: false,
        preventDefault: vi.fn(),
        stopPropagation: vi.fn(),
      } as unknown as KeyboardEvent);

      await vi.waitFor(() =>
        expect(host.bodyChildren.some((child) => child.id === 'zv-picker-overlay')).toBe(true),
      );
      controller.shutdown();
    },
  );

  it('persists the original failure stack once per episode and records recovery', () => {
    vi.stubGlobal('Services', { focus: { focusedWindow: null } });
    const host = pickerMainWindow();
    let scan!: () => void;
    Reflect.set(host.window, 'setInterval', (callback: () => void) => {
      scan = callback;
      return 0;
    });
    Reflect.set(host.window, 'setTimeout', () => 0);
    const debug = vi.fn();
    const diagnostic = vi.fn();
    const original = new TypeError('native Reader boundary failure');
    const failure = new Error('Reader injection context', { cause: original });
    let failed = true;
    const controller = createController({
      preferences: defaultPreferences,
      logger: { debug, diagnostic },
      reader: {
        start: () => {},
        shutdown: () => {},
        rescan: () => {
          if (failed) throw failure;
        },
        deactivateInactive: () => {},
        forwardKey: () => {},
        captureJumpLocation: () => null,
        restoreJumpLocation: async () => null,
      },
    } as ControllerFixture);
    try {
      controller.addWindow(host.window);
      expect(debug.mock.calls.map(([message]) => message).join('\n')).toContain(original.stack);
      expect(diagnostic.mock.calls.map(([message]) => message).join('\n')).toContain(
        original.stack,
      );
      const firstFailureRecords = diagnostic.mock.calls.length;
      scan();
      scan();
      expect(diagnostic).toHaveBeenCalledTimes(firstFailureRecords);
      failed = false;
      scan();
      expect(diagnostic).toHaveBeenCalledTimes(firstFailureRecords + 1);
      scan();
      expect(diagnostic).toHaveBeenCalledTimes(firstFailureRecords + 1);
      failed = true;
      scan();
      expect(diagnostic).toHaveBeenCalledTimes(firstFailureRecords + 2);
    } finally {
      controller.shutdown();
    }
  });
});

describe('Main tab picker routing', () => {
  it('opens the Tabs picker from the Main owner binding', async () => {
    vi.stubGlobal('Services', { focus: { focusedWindow: null } });
    const host = pickerMainWindow();
    Reflect.set(
      host.window,
      'Zotero_Tabs',
      nativeTabs({
        _tabs: [
          { id: 'library', title: 'Library', type: 'library' },
          { id: 'reader', title: 'Reader', type: 'reader' },
        ],
        selectedID: 'library',
      }),
    );
    const controller = createController();
    controller.addWindow(host.window);

    const press = (key: string): void =>
      host.keydown({
        key,
        ctrlKey: false,
        metaKey: false,
        altKey: false,
        shiftKey: false,
        preventDefault: vi.fn(),
        stopPropagation: vi.fn(),
        stopImmediatePropagation: vi.fn(),
      } as unknown as KeyboardEvent);

    press(' ');
    press(',');
    await vi.waitFor(() =>
      expect(host.bodyChildren.some((child) => child.id === 'zv-picker-overlay')).toBe(true),
    );
    const view = nativeHosts.find((entry) => entry.root.parentElement?.id === 'zv-picker-overlay');
    expect((view?.model as PickerReactModel).title).toBe('Tabs');
    controller.shutdown();
  });
});

describe('Reader to Main integration', () => {
  it('preserves counted history, active split ownership, and picker chaining', async () => {
    vi.stubGlobal('Services', { focus: { focusedWindow: null } });
    vi.stubGlobal('Components', { utils: { isDeadWrapper: () => false } });
    const owner = pickerMainWindow();
    const other = pickerMainWindow();
    const tabs = nativeTabs({
      _tabs: [
        { id: 'first-tab', title: 'First' },
        { id: 'second-tab', title: 'Second' },
        { id: 'reader-tab', title: 'Reader', type: 'reader' },
        { id: 'fourth-tab', title: 'Fourth' },
        { id: 'fifth-tab', title: 'Fifth' },
      ],
      selectedID: 'first-tab',
      select(id: string) {
        this.selectedID = id;
      },
    });
    Reflect.set(owner.window, 'Zotero_Tabs', tabs);
    Reflect.set(
      other.window,
      'Zotero_Tabs',
      nativeTabs({
        _tabs: [{ id: 'other-tab', title: 'Other', type: 'library' }],
        selectedID: 'other-tab',
      }),
    );

    const primary = {
      document: owner.window.document,
      innerWidth: 800,
      innerHeight: 600,
      focus: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      setInterval: () => 0,
      clearInterval: () => {},
      requestAnimationFrame: () => 0,
      cancelAnimationFrame: () => {},
      getSelection: () => ({ isCollapsed: true }),
    } as unknown as PdfWindow;
    const secondary = {
      ...primary,
      focus: vi.fn(),
    } as unknown as PdfWindow;
    const primaryOriginal = vi.fn();
    const secondaryOriginal = vi.fn();
    const zoomIn = vi.fn(function (this: InternalReaderRuntime) {
      expect(this._lastViewPrimary).toBe(false);
    });
    const internal = {
      _primaryView: { _iframeWindow: primary, _onKeyDown: primaryOriginal },
      _secondaryView: { _iframeWindow: secondary, _onKeyDown: secondaryOriginal },
      _lastViewPrimary: false,
      zoomIn,
    } as unknown as InternalReaderRuntime;
    const reader = {
      _instanceID: 'reader-owner',
      itemID: 17,
      _window: owner.window,
      _iframeWindow: owner.window,
      _internalReader: internal,
    } as unknown as ReaderRuntime;
    const readerService = {
      _readers: [reader],
      registerEventListener: vi.fn(() => Symbol('reader-listener')),
      unregisterEventListener: vi.fn(),
      getByTabID: vi.fn((tabID: string) => (tabID === 'reader-tab' ? reader : null)),
    };
    Reflect.set(globalThis, 'Zotero', {
      Reader: readerService,
      Items: { get: () => false, getAll: async () => [] },
      Libraries: { userLibraryID: 1 },
      locale: 'en-US',
    });

    const preferences = defaultPreferences;
    const modules = new BuiltinModuleRuntime(preferences, logger, OPTIONAL_MODULE_DEFAULTS);
    const readerController = new ReaderController({
      modules,
      preferences,
      logger,
      get main(): MainWindowControllerApi {
        return main;
      },
    });
    const main = createController({ preferences, logger, reader: readerController }, modules);
    readerController.start('zotero-neo@zotero-neo');
    main.addWindow(owner.window);
    main.addWindow(other.window);

    const overlayFor = (host: { bodyChildren: HTMLElement[] }): HTMLElement | null =>
      host.bodyChildren.find((child) => child.id === 'zv-picker-overlay') ?? null;
    const pickerParts = (host: { bodyChildren: HTMLElement[] }) => {
      const overlay = overlayFor(host);
      const view = [...nativeHosts]
        .reverse()
        .find((entry) => entry.root.parentElement === overlay && !entry.disposed);
      if (!view) throw new Error('Expected picker native host');
      return {
        input: view.parts.get('query') as HTMLInputElement & { emit(type: string): void },
        results: view.parts.get('results')!,
        model: view.model as PickerReactModel,
      };
    };
    const key = (
      value: string,
      target: EventTarget | null = null,
      ctrlKey = false,
    ): KeyboardEvent =>
      ({
        key: value,
        target,
        ctrlKey,
        shiftKey: value === 'L',
        metaKey: false,
        altKey: false,
        preventDefault: vi.fn(),
        stopPropagation: vi.fn(),
        stopImmediatePropagation: vi.fn(),
      }) as unknown as KeyboardEvent;
    const selectCommand = async (query: string, action: ActionId): Promise<HTMLElement> => {
      const parts = pickerParts(owner);
      const title = t(`action.${action}`, 'en');
      parts.input.value = query;
      parts.input.emit('input');
      await vi.waitFor(() => {
        const model = pickerParts(owner).model;
        expect(model.loading).toBe(false);
        expect(model.rows.some((row) => row.columns?.[0]?.text === title)).toBe(true);
      });
      const model = pickerParts(owner).model;
      const target = model.rows.findIndex((row) => row.columns?.[0]?.text === title);
      const direction = model.selected < target ? 'ArrowDown' : 'ArrowUp';
      // A query can retain another matching command; select the intended visible result explicitly.
      for (let step = 0; step < Math.abs(target - model.selected); step++)
        owner.keydown(key(direction, parts.results));
      expect(pickerParts(owner).model.previewTitle).toBe(title);
      return parts.results;
    };

    const traverse = (direction: 'o' | 'i') => {
      owner.keydown(key('2'));
      owner.keydown(key(direction, null, true));
    };
    for (let index = 0; index < 4; index++) owner.keydown(key('L'));
    expect(tabs.selectedID).toBe('fifth-tab');
    traverse('o');
    await vi.waitFor(() => expect(tabs.selectedID).toBe('reader-tab'));
    traverse('i');
    await vi.waitFor(() => expect(tabs.selectedID).toBe('fifth-tab'));
    traverse('o');
    await vi.waitFor(() => expect(tabs.selectedID).toBe('reader-tab'));
    traverse('o');
    await vi.waitFor(() => expect(tabs.selectedID).toBe('first-tab'));
    traverse('i');
    await vi.waitFor(() => expect(tabs.selectedID).toBe('reader-tab'));

    owner.keydown(key(':'));
    await vi.waitFor(() => expect(overlayFor(owner)).not.toBeNull());
    await vi.waitFor(() => expect(pickerParts(owner).model.rows.length).toBeGreaterThan(0));
    const readerCommands = await selectCommand('Zoom in', 'zoomIn');
    owner.keydown(key('Enter', readerCommands));
    await vi.waitFor(() => expect(zoomIn).toHaveBeenCalledOnce());
    expect(overlayFor(owner)).toBeNull();
    expect(overlayFor(other)).toBeNull();

    owner.keydown(key(':'));
    await vi.waitFor(() => expect(overlayFor(owner)).not.toBeNull());
    await vi.waitFor(() => expect(pickerParts(owner).model.rows.length).toBeGreaterThan(0));
    const mainCommands = await selectCommand('all items', 'findAllItems');
    owner.keydown(key('Enter', mainCommands));
    await vi.waitFor(() => expect(pickerParts(owner).model.title).toBe('My Library'));
    expect(overlayFor(other)).toBeNull();

    main.removeWindow(owner.window);
    expect(overlayFor(owner)).toBeNull();
    owner.keydown(key(':'));
    await Promise.resolve();
    expect(overlayFor(owner)).toBeNull();
    expect(overlayFor(other)).toBeNull();

    readerController.shutdown();
    main.shutdown();
  });
});
describe('Main H/L tab defaults', () => {
  it('switches tabs with H/L and leaves retired J/K native', () => {
    const host = pickerMainWindow();
    const previous = vi.fn();
    const next = vi.fn();
    Reflect.set(
      host.window,
      'Zotero_Tabs',
      nativeTabs({
        _tabs: [{ id: 'library', title: 'Library', type: 'library' }],
        selectedID: 'library',
        selectPrev: previous,
        selectNext: next,
      }),
    );
    const controller = createController();
    controller.addWindow(host.window);

    const press = (key: string): KeyboardEvent => {
      const event = {
        key,
        ctrlKey: false,
        metaKey: false,
        altKey: false,
        preventDefault: vi.fn(),
        stopPropagation: vi.fn(),
      } as unknown as KeyboardEvent;
      host.keydown(event);
      return event;
    };
    press('H');
    press('L');
    const oldPrevious = press('J');
    const oldNext = press('K');
    controller.shutdown();

    expect(previous).toHaveBeenCalledOnce();
    expect(next).toHaveBeenCalledOnce();
    expect(oldPrevious.preventDefault).not.toHaveBeenCalled();
    expect(oldNext.preventDefault).not.toHaveBeenCalled();
  });
});
describe('repeated tab switching', () => {
  it('applies every rapid tab-switch command instead of time-deduplicating it', () => {
    let selectedIndex = 0;
    const status = statusElement();
    const document = {
      body: { append: () => {} },
      documentElement: { append: () => {} },
      createElementNS: () => status,
      addEventListener: () => {},
      removeEventListener: () => {},
    };
    let timer = 0;
    const window = {
      document,
      Zotero_Tabs: nativeTabs({
        selectedID: 'tab-library',
        selectNext: () => {
          selectedIndex += 1;
        },
      }),
      addEventListener: () => {},
      removeEventListener: () => {},
      setInterval: () => ++timer,
      clearInterval: () => {},
      setTimeout: () => ++timer,
      clearTimeout: () => {},
    } as unknown as MainWindow;
    const controller = createController();
    controller.addWindow(window);

    controller.windowCommand(window, 'nextTab', 1);
    controller.windowCommand(window, 'nextTab', 1);
    controller.shutdown();

    expect(selectedIndex).toBe(2);
  });

  it('routes Reader actions to the attached owner and never falls back after detach', () => {
    let firstCount = 0;
    let secondCount = 0;
    let timer = 0;
    const document = {
      body: { append: () => {} },
      documentElement: { append: () => {} },
      createElementNS: () => statusElement(),
      addEventListener: () => {},
      removeEventListener: () => {},
    };
    const makeWindow = (selectNext: () => void): MainWindow =>
      ({
        document,
        Zotero_Tabs: nativeTabs({ selectedID: 'tab-library', selectNext }),
        addEventListener: () => {},
        removeEventListener: () => {},
        setInterval: () => ++timer,
        clearInterval: () => {},
        setTimeout: () => ++timer,
        clearTimeout: () => {},
      }) as unknown as MainWindow;
    const first = makeWindow(() => {
      firstCount += 1;
    });
    const second = makeWindow(() => {
      secondCount += 1;
    });
    const controller = createController();
    controller.addWindow(first);
    controller.addWindow(second);

    controller.windowCommand(second, 'nextTab', 1);
    controller.removeWindow(second);
    controller.windowCommand(second, 'nextTab', 1);
    controller.windowCommand(null, 'nextTab', 1);
    controller.shutdown();

    expect(firstCount).toBe(0);
    expect(secondCount).toBe(1);
  });
});

describe('main pending-prefix key guide', () => {
  describe('main engine dispatch', () => {
    it('waits for ambiguous custom bindings, leaves unavailable focus native, and consumes Space as leader', () => {
      vi.useFakeTimers();
      let keydown: EventListener | undefined;
      let next = 0;
      let previous = 0;
      const document = {
        activeElement: { localName: 'div', tagName: 'DIV' },
        body: { append: () => {}, appendChild: () => {} },
        documentElement: { append: () => {}, appendChild: () => {} },
        createElementNS: () => statusElement(),
        createElement: () => ({
          ...statusElement(),
          append: () => {},
          appendChild: () => {},
          replaceChildren: () => {},
        }),
        getElementById: () => null,
        querySelector: () => null,
        addEventListener: (type: string, listener: EventListener) => {
          if (type === 'keydown') keydown = listener;
        },
        removeEventListener: () => {},
      };
      const window = {
        document,
        Zotero_Tabs: nativeTabs({
          selectedID: 'tab-library',
          selectNext: () => (next += 1),
          selectPrev: () => (previous += 1),
        }),
        addEventListener: () => {},
        removeEventListener: () => {},
        setInterval: () => 0,
        clearInterval: () => {},
        setTimeout,
        clearTimeout,
      } as unknown as MainWindow;
      const controller = createController({
        preferences: {
          ...defaultPreferences,
          get: (key, fallback) =>
            key === 'bindings'
              ? JSON.stringify({
                  'main-normal:x': 'nextTab',
                  'main-normal:xy': 'previousTab',
                  'main-normal:q': 'focusReaderSplitLeft',
                  'main-normal:f': 'nextTab',
                  'main-normal:ff': 'previousTab',
                })
              : fallback,
        },
        logger,
        reader: {
          start: () => {},
          shutdown: () => {},
          rescan: () => {},
          deactivateInactive: () => {},
          forwardKey: () => {},
          captureJumpLocation: () => null,
          restoreJumpLocation: async () => null,
        },
      } as ControllerFixture);
      controller.addWindow(window);
      const press = (key: string) => {
        const preventDefault = vi.fn();
        const stopPropagation = vi.fn();
        keydown?.({
          key,
          ctrlKey: false,
          metaKey: false,
          altKey: false,
          preventDefault,
          stopPropagation,
        } as unknown as KeyboardEvent);
        return { preventDefault, stopPropagation };
      };

      const pending = press('x');
      expect(pending.preventDefault).toHaveBeenCalledOnce();
      expect(next).toBe(0);
      press('z');
      vi.advanceTimersByTime(1_000);
      expect(next).toBe(0);
      press('x');
      press('y');
      expect(previous).toBe(1);
      const unavailable = press('q');
      expect(unavailable.preventDefault).not.toHaveBeenCalled();
      expect(unavailable.stopPropagation).not.toHaveBeenCalled();
      const leaderSpace = press(' ');
      expect(leaderSpace.preventDefault).toHaveBeenCalledOnce();
      expect(leaderSpace.stopPropagation).toHaveBeenCalledOnce();
      press('Escape');

      press('f');
      vi.advanceTimersByTime(KEY_GUIDE_CONFIG.idleTimeoutMs);
      expect(next).toBe(1);

      press('f');
      press('z');
      vi.advanceTimersByTime(KEY_GUIDE_CONFIG.idleTimeoutMs);
      expect(next).toBe(1);

      press('f');
      press('Escape');
      vi.advanceTimersByTime(KEY_GUIDE_CONFIG.idleTimeoutMs);
      expect(next).toBe(1);

      press('f');
      press('Backspace');
      vi.advanceTimersByTime(KEY_GUIDE_CONFIG.idleTimeoutMs);
      expect(next).toBe(1);
      press('f');
      controller.shutdown();
      vi.advanceTimersByTime(KEY_GUIDE_CONFIG.idleTimeoutMs);
      expect(next).toBe(1);
      vi.useRealTimers();
    });
  });

  it('renders a delayed guide from main bindings and cancels it on Escape', () => {
    vi.useFakeTimers();
    let keydown: EventListener | undefined;
    const children: HTMLElement[] = [];
    const element = () => {
      const attributes = new Map<string, string>();
      const childNodes: HTMLElement[] = [];
      const node = {
        id: '',
        ownerDocument: null as unknown as Document,
        textContent: '',
        style: {
          cssText: '',
          display: '',
          background: '',
          color: '',
          colorScheme: '',
          getPropertyValue: () => '',
          setProperty: () => {},
        },
        append: (...nodes: HTMLElement[]) => childNodes.push(...nodes),
        appendChild: (child: HTMLElement) => childNodes.push(child),
        replaceChildren: (...nodes: HTMLElement[]) =>
          childNodes.splice(0, childNodes.length, ...nodes),
        getAttribute: (name: string) => attributes.get(name) ?? null,
        setAttribute: (name: string, value: string) => attributes.set(name, value),
        remove: () => {
          const index = children.indexOf(node as unknown as HTMLElement);
          if (index >= 0) children.splice(index, 1);
        },
      };
      return node;
    };
    const active = { localName: 'div', tagName: 'DIV' } as unknown as Element;
    const document = {
      activeElement: active,
      body: {
        append: (...nodes: HTMLElement[]) => children.push(...nodes),
        appendChild: (node: HTMLElement) => children.push(node),
      },
      documentElement: {
        append: (...nodes: HTMLElement[]) => children.push(...nodes),
        appendChild: (node: HTMLElement) => children.push(node),
      },
      createElementNS: () => statusElement(),
      createElement: () => element(),
      getElementById: () => null,
      querySelector: () => null,
      addEventListener: (type: string, listener: EventListener) => {
        if (type === 'keydown') keydown = listener;
      },
      removeEventListener: () => {},
    };
    const window = {
      document,
      addEventListener: () => {},
      removeEventListener: () => {},
      setInterval: () => 1,
      clearInterval: () => {},
      setTimeout,
      clearTimeout,
    } as unknown as MainWindow;
    const controller = createController({
      preferences: {
        ...defaultPreferences,
        get: (key, fallback) => (key === 'keyGuide.fontSizePx' ? 18 : fallback),
      },
      logger,
      reader: {
        start: () => {},
        shutdown: () => {},
        rescan: () => {},
        deactivateInactive: () => {},
        forwardKey: () => {},
        captureJumpLocation: () => null,
        restoreJumpLocation: async () => null,
      },
    } as ControllerFixture);
    controller.addWindow(window);

    const press = (key: string): void =>
      keydown?.({
        key,
        ctrlKey: false,
        metaKey: false,
        altKey: false,
        preventDefault: () => {},
        stopPropagation: () => {},
      } as KeyboardEvent);
    press(' ');
    vi.advanceTimersByTime(KEY_GUIDE_CONFIG.defaultDelayMs);
    expect(children.some((child) => child.id === 'zotero-neo-key-guide')).toBe(true);
    expect(
      nativeGuides.get(children.find((child) => child.id === 'zotero-neo-key-guide')!)?.fontSizePx,
    ).toBe(18);

    press('Escape');
    expect(children.some((child) => child.id === 'zotero-neo-key-guide')).toBe(false);
    controller.shutdown();
    vi.useRealTimers();
  });
});
describe('Reader Show in Library and owner routing', () => {
  it('shows the Reader parent item without borrowing Main selection and keeps owner-bound pickers', async () => {
    const originalServices = Reflect.get(globalThis, 'Services');
    const originalZotero = Reflect.get(globalThis, 'Zotero');
    Reflect.set(globalThis, 'Services', { focus: { focusedWindow: null } });
    const first = pickerMainWindow();
    const second = pickerMainWindow();
    const paper = {
      id: 81,
      libraryID: 1,
      isAttachment: () => false,
      isNote: () => false,
    } as Zotero.Item;
    const attachment = {
      id: 82,
      libraryID: 1,
      parentItemID: paper.id,
      isAttachment: () => true,
      isNote: () => false,
    } as Zotero.Item;
    const other = { id: 83, libraryID: 1 } as Zotero.Item;
    const selectItems = vi.fn(async (_ids: number[]) => true);
    Reflect.set(
      second.window,
      'Zotero_Tabs',
      nativeTabs({
        selectedID: 'reader-tab',
        _tabs: [
          { id: 'reader-tab', title: 'Reader', type: 'reader' },
          { id: 'tab-library', title: 'Library', type: 'library' },
        ],
      }),
    );
    Reflect.set(
      second.window,
      'ZoteroPane',
      libraryPane({
        getSelectedItems: () => [other],
        selectItems,
      }),
    );

    const readerDocument = {
      defaultView: null as Window | null,
      getElementById: () => null,
      querySelector: () => null,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    } as unknown as Document;
    const pdfWindow = {
      document: readerDocument,
      focus: () => {},
      addEventListener: () => {},
      removeEventListener: () => {},
      setInterval: () => 0,
      clearInterval: () => {},
      requestAnimationFrame: (callback: FrameRequestCallback) => {
        callback(0);
        return 0;
      },
      cancelAnimationFrame: () => {},
    } as unknown as PdfWindow;
    const readerWindow = { document: readerDocument } as unknown as Window;
    Reflect.set(readerDocument, 'defaultView', pdfWindow);
    const reader = {
      _instanceID: 'reader-show-library',
      itemID: attachment.id,
      _window: second.window,
      _iframeWindow: readerWindow,
      _internalReader: { _primaryView: { _iframeWindow: pdfWindow } },
    } as ReaderRuntime;
    Reflect.set(globalThis, 'Zotero', {
      Items: {
        get: (id: number) =>
          id === attachment.id
            ? attachment
            : id === paper.id
              ? paper
              : id === other.id
                ? other
                : false,
      },
      Reader: {
        _readers: [reader],
        getByTabID: (tabID: string) => (tabID === 'reader-tab' ? reader : null),
      },
      locale: 'en-US',
      initialized: false,
    });

    const dependencies = {
      preferences: defaultPreferences,
      logger,
      reader: {
        start: () => {},
        shutdown: () => {},
        rescan: () => {},
        deactivateInactive: () => {},
        forwardKey: () => {},
        captureJumpLocation: () => null,
        restoreJumpLocation: async () => null,
      },
    } as ControllerFixture;
    const modules = new BuiltinModuleRuntime(
      dependencies.preferences,
      logger,
      OPTIONAL_MODULE_DEFAULTS,
    );
    const main = createController(dependencies, modules);
    main.addWindow(first.window);
    main.addWindow(second.window);
    const firstBodyCount = first.bodyChildren.length;
    const readerBodyCount = second.bodyChildren.length;

    const readerSession = new ReaderSession({
      host: {
        modules,
        preferences: dependencies.preferences,
        logger,
        main,
      },
      reader,
      firstPdfWindow: pdfWindow,
      bindings: () => resolveBindings('{"reader-normal:x":"showInLibrary"}'),
      release: () => {},
      jumpHost: new ReaderJumpHostAdapter(),
    } as unknown as ConstructorParameters<typeof ReaderSession>[0]);
    const press = (key: string): void =>
      readerSession.focusAndHandle({
        key,
        ctrlKey: false,
        metaKey: false,
        altKey: false,
        shiftKey: false,
        target: null,
        preventDefault: () => {},
        stopImmediatePropagation: () => {},
      } as unknown as KeyboardEvent);

    try {
      press('x');
      await vi.waitFor(() => expect(selectItems).toHaveBeenCalledWith([paper.id]));
      expect(selectItems).toHaveBeenCalledTimes(1);
      expect(selectItems).not.toHaveBeenCalledWith([other.id]);

      press(' ');
      press(',');
      await vi.waitFor(() => expect(second.bodyChildren.length).toBeGreaterThan(readerBodyCount));
      expect(first.bodyChildren).toHaveLength(firstBodyCount);

      main.removeWindow(second.window);
      main.windowCommand(null, 'switchTab', 1);
      expect(first.bodyChildren).toHaveLength(firstBodyCount);
    } finally {
      readerSession.dispose();
      main.shutdown();
      if (originalServices === undefined) Reflect.deleteProperty(globalThis, 'Services');
      else Reflect.set(globalThis, 'Services', originalServices);
      if (originalZotero === undefined) Reflect.deleteProperty(globalThis, 'Zotero');
      else Reflect.set(globalThis, 'Zotero', originalZotero);
    }
  });
});

describe('Main jump history integration', () => {
  function historyHost() {
    const host = pickerMainWindow();
    const tabs = nativeTabs({
      selectedID: 'source-tab',
      _tabs: [{ id: 'source-tab' }, { id: 'zotero-pane', type: 'library' }],
      select(id: string) {
        if (this._tabs.some((tab) => tab.id === id)) this.selectedID = id;
      },
    });
    const selectItem = vi.fn<(ids: number[]) => boolean | Promise<boolean>>();
    Reflect.set(host.window, 'Zotero_Tabs', tabs);
    Reflect.set(
      host.window,
      'ZoteroPane',
      libraryPane(
        {
          collectionsView: {
            selection: { count: 0, focused: 0, selected: new Set<number>() },
          },
          itemsView: { selection: {} },
          selectItems: selectItem,
          getSelectedItems: () => [],
        },
        undefined,
        'zotero-pane',
      ),
    );
    return { host, tabs, selectItem };
  }

  function historyController(logger: MainWindowControllerDependencies['logger']) {
    return createController({
      preferences: defaultPreferences,
      logger,
      reader: {
        rescan: () => {},
        deactivateInactive: () => {},
        forwardKey: () => {},
        captureJumpLocation: () => null,
        restoreJumpLocation: async () => null,
      },
    } as ControllerFixture);
  }

  it('previews history in Main, jumps directly, and retires the overlay on native tab changes', async () => {
    const h = historyHost();
    const { window, bodyChildren } = h.host;
    const inventory = [
      { id: 'source-tab', title: 'First' },
      { id: 'tab-a', title: 'Second' },
      { id: 'tab-b', title: 'Third' },
    ];
    h.tabs._tabs = inventory;
    const originalZotero = Reflect.get(globalThis, 'Zotero');
    Reflect.set(globalThis, 'Zotero', {
      Reader: { _readers: [], getByTabID: () => null },
      locale: 'en-US',
    });
    const tabEvents = new EventTarget();
    const add = window.document.addEventListener.bind(window.document);
    const remove = window.document.removeEventListener.bind(window.document);
    Reflect.set(window.document, 'addEventListener', (type: string, listener: EventListener) => {
      if (type === 'tab-selection-change') tabEvents.addEventListener(type, listener);
      else add(type, listener);
    });
    Reflect.set(window.document, 'removeEventListener', (type: string, listener: EventListener) => {
      if (type === 'tab-selection-change') tabEvents.removeEventListener(type, listener);
      else remove(type, listener);
    });
    const overlay = () => bodyChildren.find((node) => node.classList.contains('neo-jump-trail'));
    const press = (key: string, modifiers: Partial<KeyboardEvent> = {}) => {
      const event = {
        key,
        target: window.document.activeElement,
        preventDefault: vi.fn(),
        stopPropagation: vi.fn(),
        ...modifiers,
      };
      h.host.keydown(event as unknown as KeyboardEvent);
      return event.preventDefault;
    };
    const controller = historyController(logger);
    try {
      controller.addWindow(window);
      press('L', { shiftKey: true });
      press('L', { shiftKey: true });
      expect(h.tabs.selectedID).toBe('tab-b');
      const native = window.document.createElement('input');
      native.focus();
      expect(press('ArrowUp', { altKey: true })).not.toHaveBeenCalled();
      expect(overlay()).toBeUndefined();
      const origin = window.document.createElement('div');
      origin.focus();
      expect(press('ArrowUp', { altKey: true })).toHaveBeenCalled();
      expect(overlay()?.querySelector('[aria-current=true]')?.textContent).toContain('Third');
      press('k');
      press('ArrowUp');
      expect(overlay()?.querySelector('[data-trail-preview]')?.textContent).toContain('First');
      expect(h.tabs.selectedID).toBe('tab-b');
      press('Enter');
      await vi.waitFor(() => expect(h.tabs.selectedID).toBe('source-tab'));
      expect(overlay()).toBeUndefined();
      press(' ');
      press('j');
      await vi.waitFor(() =>
        expect(overlay()?.querySelector('[aria-current=true]')?.textContent).toContain('First'),
      );
      expect(overlay()?.querySelector('[data-index=\"2\"]')?.textContent).toContain('Forward');
      h.tabs.selectedID = 'tab-a';
      const event = new Event('tab-selection-change');
      Reflect.set(event, 'detail', { selected: true });
      tabEvents.dispatchEvent(event);
      expect(overlay()).toBeUndefined();
      expect(h.tabs.selectedID).toBe('tab-a');
      press('ArrowUp', { altKey: true });
      expect(overlay()).toBeDefined();
      controller.removeWindow(window);
      expect(overlay()).toBeUndefined();
    } finally {
      controller.shutdown();
      if (originalZotero === undefined) Reflect.deleteProperty(globalThis, 'Zotero');
      else Reflect.set(globalThis, 'Zotero', originalZotero);
    }
  });

  it('pins a selected Reader history location through the active Reader controller', async () => {
    const host = pickerMainWindow();
    const { window, bodyChildren } = host;
    Reflect.set(
      window,
      'Zotero_Tabs',
      nativeTabs({
        selectedID: 'reader',
        _tabs: [{ id: 'reader', type: 'reader', data: { itemID: 42 } }, { id: 'other-tab' }],
      }),
    );
    const originalZotero = Reflect.get(globalThis, 'Zotero');
    Reflect.set(globalThis, 'Zotero', {
      Reader: { _readers: [], getByTabID: () => null },
      Items: { get: () => ({ id: 42, libraryID: 1, isAttachment: () => true }) },
      locale: 'en-US',
    });
    const location = {
      kind: 'reader',
      tabID: 'reader',
      itemID: 42,
      libraryID: 1,
      position: { primary: true, pageIndex: 4, top: 60, left: 0 },
      trail: { source: 'PDF' },
    } as const;
    const pinJumpLocation = vi.fn(async () => true);
    const controller = createController({
      preferences: defaultPreferences,
      logger,
      reader: { ...noopReader, captureJumpLocation: () => location, pinJumpLocation },
    });
    const panel = () => bodyChildren.find((node) => node.classList.contains('neo-jump-trail'));
    try {
      controller.addWindow(window);
      controller.windowCommand(window, 'jump-trail.open', 1);
      expect(panel()?.querySelector('[aria-current=true]')?.getAttribute('data-source')).toBe(
        'PDF',
      );
      host.keydown({
        key: 'p',
        target: window.document.activeElement,
        stopPropagation: () => {},
        preventDefault: () => {},
      } as unknown as KeyboardEvent);
      await vi.waitFor(() => expect(panel()).toBeUndefined());
      expect(pinJumpLocation).toHaveBeenCalledExactlyOnceWith(
        window,
        location,
        expect.any(Function),
      );
    } finally {
      controller.shutdown();
      if (originalZotero === undefined) Reflect.deleteProperty(globalThis, 'Zotero');
      else Reflect.set(globalThis, 'Zotero', originalZotero);
    }
  });

  it.each(['neo-visuals', 'zoterobases'] as const)(
    'honors only the effective exact history keys on the %s handover',
    (type) => {
      const host = settingsMainHost();
      Reflect.set(
        host.window,
        'Zotero_Tabs',
        nativeTabs({
          selectedID: 'external',
          _tabs: [{ id: 'external', type }],
        }),
      );
      const event = (key: string, modifiers: Partial<KeyboardEvent> = {}) =>
        ({
          key,
          stopPropagation: vi.fn(),
          preventDefault: vi.fn(),
          ...modifiers,
        }) as unknown as KeyboardEvent;
      const overlay = () =>
        host.bodyChildren.find((node) => node.classList.contains('neo-jump-trail'));
      try {
        const input = host.window.document.createElement('input');
        expect(
          host.controller.handleTabHistoryKey(
            host.window,
            event('ArrowUp', { altKey: true, target: input }),
            type,
          ),
        ).toBe(false);
        expect(host.controller.handleTabHistoryKey(host.window, event(' '), type)).toBe(false);
        expect(overlay()).toBeUndefined();
        expect(
          host.controller.handleTabHistoryKey(
            host.window,
            event('ArrowUp', { altKey: true }),
            type,
          ),
        ).toBe(true);
        expect(overlay()).toBeDefined();
        host.press('Escape');
        expect(overlay()).toBeUndefined();
        host.external(
          'bindings',
          '{"main-normal:<M-Up>":null,"main-normal:<F8>":"jump-trail.open"}',
        );
        expect(
          host.controller.handleTabHistoryKey(
            host.window,
            event('ArrowUp', { altKey: true }),
            type,
          ),
        ).toBe(false);
        expect(host.controller.handleTabHistoryKey(host.window, event('F8'), type)).toBe(true);
        expect(overlay()).toBeDefined();
      } finally {
        host.controller.shutdown();
      }
    },
  );

  it('starts a new tree history visit after native items/tree focus events without Neo focus commands', async () => {
    const originalZotero = Reflect.get(globalThis, 'Zotero');
    vi.stubGlobal('Services', { focus: { focusedWindow: null } });
    const h = historyHost();
    const doc = h.host.window.document;
    const focusEvents = new EventTarget();
    const add = doc.addEventListener.bind(doc);
    const remove = doc.removeEventListener.bind(doc);
    Reflect.set(doc, 'addEventListener', (type: string, listener: EventListener) => {
      if (type === 'focusin') focusEvents.addEventListener(type, listener);
      else add(type, listener);
    });
    Reflect.set(doc, 'removeEventListener', (type: string, listener: EventListener) => {
      if (type === 'focusin') focusEvents.removeEventListener(type, listener);
      else remove(type, listener);
    });
    const tree = doc.createElement('div');
    tree.id = 'collection-tree';
    const items = doc.createElement('div');
    items.id = 'item-tree-main-default';
    for (const element of [tree, items]) {
      const focus = element.focus.bind(element);
      Reflect.set(element, 'focus', () => {
        focus();
        focusEvents.dispatchEvent(new Event('focusin'));
      });
    }
    const quickSearch = { value: '', searchTextbox: { value: '' }, contains: () => false };
    Reflect.set(doc, 'getElementById', (id: string) =>
      id === tree.id
        ? tree
        : id === items.id
          ? items
          : id === 'zotero-tb-search'
            ? quickSearch
            : null,
    );
    const selected = new Set([0]);
    let focused = 0;
    const scopeRows = [{ id: 'C1' }, { id: 'C2' }, { id: 'C3' }];
    let loadedScopeRow = scopeRows[0]!;
    const select = (row: number): void => {
      focused = row;
      selected.clear();
      selected.add(row);
    };
    const paper = { id: 10, libraryID: 1 } as Zotero.Item;
    Reflect.set(globalThis, 'Zotero', {
      Reader: { _readers: [], getByTabID: () => null },
      Items: { get: () => paper },
      initialized: false,
      locale: 'en-US',
    });
    h.tabs.selectedID = 'zotero-pane';
    Reflect.set(
      h.host.window,
      'ZoteroPane',
      libraryPane(
        {
          onCollectionSelected: async () => {
            loadedScopeRow = scopeRows[focused]!;
          },
          search: async () => {},
          collectionsView: {
            rowCount: scopeRows.length,
            tree: {
              _topDiv: tree,
              _onSelection: (row: number) => {
                focused = row;
              },
            },
            selection: {
              get count() {
                return selected.size;
              },
              get focused() {
                return focused;
              },
              selected,
              select,
            },
            getRow: (row: number) => scopeRows[row],
            getRowIndexByID: (id: string) => scopeRows.findIndex((row) => row.id === id),
            ensureRowIsVisible: () => {},
          },
          itemsView: {
            get collectionTreeRows() {
              return [loadedScopeRow];
            },
            rowCount: 1,
            objectRowCount: 1,
            tree: { _topDiv: items, _onSelection: () => {} },
            selection: { focused: 0, select: () => {} },
            getRow: () => ({ isObjectRow: true, ref: paper }),
            getRowIndexByID: () => 0,
            waitForLoad: async () => {},
            setFilter: async () => {},
          },
          getSelectedItems: () => [paper],
        },
        (id) => doc.getElementById(id),
        'zotero-pane',
      ),
    );
    const controller = historyController(logger);
    const press = (key: string, ctrlKey = false): void => {
      h.host.keydown({
        key,
        ctrlKey,
        shiftKey: false,
        altKey: false,
        metaKey: false,
        target: doc.activeElement,
        preventDefault: () => {},
        stopPropagation: () => {},
        stopImmediatePropagation: () => {},
      } as unknown as KeyboardEvent);
    };
    try {
      controller.addWindow(h.host.window);
      tree.focus();
      press('j');
      expect([...selected]).toEqual([1]);
      // These deliver native focusin events to the real controller, not Neo actions.
      items.focus();
      tree.focus();
      press('j');
      expect([...selected]).toEqual([2]);
      press('Enter');
      await vi.waitFor(() => expect(doc.activeElement).toBe(items));
      press('o', true);
      await vi.waitFor(() => {
        expect([...selected]).toEqual([1]);
        expect(doc.activeElement).toBe(tree);
      });
      press('i', true);
      await vi.waitFor(() => expect(doc.activeElement).toBe(items));
      expect([...selected]).toEqual([2]);
    } finally {
      controller.shutdown();
      if (originalZotero === undefined) Reflect.deleteProperty(globalThis, 'Zotero');
      else Reflect.set(globalThis, 'Zotero', originalZotero);
    }
  });

  it('does not let a stale attachment lookup overwrite a newer H/L tab jump', async () => {
    const originalZotero = Reflect.get(globalThis, 'Zotero');
    const h = historyHost();
    h.tabs._tabs = ['source-tab', 'reader-A', 'reader-B'].map((id) => ({ id }));
    const attachment = { id: 92, libraryID: 1, isAttachment: () => true } as Zotero.Item;
    let resolveAttachment!: (item: Zotero.Item) => void;
    const lookup = vi.fn(
      () =>
        new Promise<Zotero.Item>((resolve) => {
          resolveAttachment = resolve;
        }),
    );
    const paper = {
      id: 91,
      libraryID: 1,
      isAttachment: () => false,
      isNote: () => false,
      getBestAttachment: lookup,
      getAttachments: () => [attachment.id],
    } as unknown as Zotero.Item;
    Reflect.set(globalThis, 'Zotero', {
      Items: { get: (id: number) => (id === paper.id ? paper : attachment) },
      Reader: { _readers: [], getByTabID: () => null },
      initialized: false,
      locale: 'en-US',
    });
    const pane = Reflect.get(h.host.window, 'ZoteroPane') as object;
    const items = Reflect.get(pane, 'itemsView') as object;
    Object.assign(items, {
      selection: { focused: 0 },
      getRow: () => ({ isObjectRow: true, ref: paper }),
    });
    const viewAttachment = vi.fn(() => {
      h.tabs.selectedID = 'reader-B';
    });
    Reflect.set(pane, 'viewAttachment', viewAttachment);
    const controller = historyController(logger);
    const press = (key: string, ctrlKey = false): void => {
      h.host.keydown({
        key,
        ctrlKey,
        shiftKey: key === 'L',
        altKey: false,
        metaKey: false,
        target: h.host.window.document.body,
        preventDefault: () => {},
        stopPropagation: () => {},
        stopImmediatePropagation: () => {},
      } as unknown as KeyboardEvent);
    };
    try {
      controller.addWindow(h.host.window);
      press('o');
      await vi.waitFor(() => expect(lookup).toHaveBeenCalledOnce());
      press('L');
      expect(h.tabs.selectedID).toBe('reader-A');
      resolveAttachment(attachment);
      press('o', true);
      await vi.waitFor(() => expect(h.tabs.selectedID).toBe('source-tab'));
      expect(viewAttachment).not.toHaveBeenCalled();
      press('i', true);
      await vi.waitFor(() => expect(h.tabs.selectedID).toBe('reader-A'));
    } finally {
      controller.shutdown();
      if (originalZotero === undefined) Reflect.deleteProperty(globalThis, 'Zotero');
      else Reflect.set(globalThis, 'Zotero', originalZotero);
    }
  });

  it('walks H/L tab jumps with counted Ctrl-o/Ctrl-i', async () => {
    const originalZotero = Reflect.get(globalThis, 'Zotero');
    const h = historyHost();
    h.tabs._tabs = ['source-tab', 'tab-A', 'tab-B', 'tab-C'].map((id) => ({ id }));
    Reflect.set(globalThis, 'Zotero', {
      Reader: { _readers: [], getByTabID: () => null },
      initialized: false,
      locale: 'en-US',
    });
    const controller = historyController(logger);
    const press = (key: string, ctrlKey = false): void => {
      h.host.keydown({
        key,
        ctrlKey,
        shiftKey: key === 'H' || key === 'L',
        altKey: false,
        metaKey: false,
        target: h.host.window.document.body,
        preventDefault: () => {},
        stopPropagation: () => {},
        stopImmediatePropagation: () => {},
      } as unknown as KeyboardEvent);
    };
    try {
      controller.addWindow(h.host.window);
      press('L');
      press('L');
      press('L');
      expect(h.tabs.selectedID).toBe('tab-C');
      press('2');
      press('o', true);
      await vi.waitFor(() => expect(h.tabs.selectedID).toBe('tab-A'));
      press('2');
      press('i', true);
      await vi.waitFor(() => expect(h.tabs.selectedID).toBe('tab-C'));
      press('H');
      expect(h.tabs.selectedID).toBe('tab-B');
      press('o', true);
      await vi.waitFor(() => expect(h.tabs.selectedID).toBe('tab-C'));
      press('i', true);
      await vi.waitFor(() => expect(h.tabs.selectedID).toBe('tab-B'));
    } finally {
      controller.shutdown();
      if (originalZotero === undefined) Reflect.deleteProperty(globalThis, 'Zotero');
      else Reflect.set(globalThis, 'Zotero', originalZotero);
    }
  });

  it('does not create a Back entry when Show in Library fails', async () => {
    const originalZotero = Reflect.get(globalThis, 'Zotero');
    const h = historyHost();
    const target = { id: 91, libraryID: 1 } as Zotero.Item;
    h.selectItem.mockResolvedValueOnce(false);
    Reflect.set(globalThis, 'Zotero', {
      Items: { get: (id: number) => (id === target.id ? target : false) },
      Reader: { _readers: [], getByTabID: () => null },
      locale: 'en-US',
      initialized: false,
    });
    const debug = vi.fn();
    const controller = historyController({ debug, diagnostic: vi.fn() });
    const messages: string[] = [];
    const status = vi.spyOn(MainNavigation.prototype, 'status').mockImplementation((_, text) => {
      messages.push(text);
    });

    try {
      controller.addWindow(h.host.window);
      controller.showReaderItemInLibrary(h.host.window, {
        source: 'reader',
        items: [target],
        total: 1,
        missing: 0,
      });
      await vi.waitFor(() => expect(messages).toContain('Unable to show item in Library'));
      controller.windowCommand(h.host.window, 'navigateBack', 1);
      await vi.waitFor(() => expect(messages).toContain('✗ No earlier location'));
      expect(h.selectItem).toHaveBeenCalledWith([target.id]);
      expect(h.tabs.selectedID).toBe('source-tab');
    } finally {
      controller.shutdown();
      status.mockRestore();
      if (originalZotero === undefined) Reflect.deleteProperty(globalThis, 'Zotero');
      else Reflect.set(globalThis, 'Zotero', originalZotero);
    }
  });

  it('records a successful reveal and Back restores its source tab', async () => {
    const originalZotero = Reflect.get(globalThis, 'Zotero');
    const h = historyHost();
    const target = { id: 92, libraryID: 1 } as Zotero.Item;
    h.selectItem.mockResolvedValueOnce(true);
    Reflect.set(globalThis, 'Zotero', {
      Items: { get: (id: number) => (id === target.id ? target : false) },
      Reader: { _readers: [], getByTabID: () => null },
      locale: 'en-US',
      initialized: false,
    });
    const controller = historyController({ debug: vi.fn(), diagnostic: vi.fn() });
    const messages: string[] = [];
    const status = vi.spyOn(MainNavigation.prototype, 'status').mockImplementation((_, text) => {
      messages.push(text);
    });

    try {
      controller.addWindow(h.host.window);
      controller.showReaderItemInLibrary(h.host.window, {
        source: 'reader',
        items: [target],
        total: 1,
        missing: 0,
      });
      await vi.waitFor(() => expect(messages).toContain('Shown in Library'));
      expect(h.tabs.selectedID).toBe('zotero-pane');

      controller.windowCommand(h.host.window, 'navigateBack', 1);
      await vi.waitFor(() => expect(h.tabs.selectedID).toBe('source-tab'));
      expect(messages).toContain('✓ Back');
    } finally {
      controller.shutdown();
      status.mockRestore();
      if (originalZotero === undefined) Reflect.deleteProperty(globalThis, 'Zotero');
      else Reflect.set(globalThis, 'Zotero', originalZotero);
    }
  });

  it('does not record a successful no-op reveal in the same Main location', async () => {
    const originalZotero = Reflect.get(globalThis, 'Zotero');
    const h = historyHost();
    h.tabs.selectedID = 'zotero-pane';
    const target = { id: 93, libraryID: 1 } as Zotero.Item;
    h.selectItem.mockResolvedValueOnce(true);
    Reflect.set(globalThis, 'Zotero', {
      Items: { get: (id: number) => (id === target.id ? target : false) },
      Reader: { _readers: [], getByTabID: () => null },
      locale: 'en-US',
      initialized: false,
    });
    const controller = historyController({ debug: vi.fn(), diagnostic: vi.fn() });
    const messages: string[] = [];
    const status = vi.spyOn(MainNavigation.prototype, 'status').mockImplementation((_, text) => {
      messages.push(text);
    });

    try {
      controller.addWindow(h.host.window);
      controller.showReaderItemInLibrary(h.host.window, {
        source: 'reader',
        items: [target],
        total: 1,
        missing: 0,
      });
      await vi.waitFor(() => expect(messages).toContain('Shown in Library'));
      controller.windowCommand(h.host.window, 'navigateBack', 1);
      await vi.waitFor(() => expect(messages).toContain('✗ No earlier location'));
      expect(h.tabs.selectedID).toBe('zotero-pane');
    } finally {
      controller.shutdown();
      status.mockRestore();
      if (originalZotero === undefined) Reflect.deleteProperty(globalThis, 'Zotero');
      else Reflect.set(globalThis, 'Zotero', originalZotero);
    }
  });
  it('invalidates a pending reveal when its Main window is removed', async () => {
    const originalZotero = Reflect.get(globalThis, 'Zotero');
    const h = historyHost();
    const target = { id: 94, libraryID: 1 } as Zotero.Item;
    let finishSelection!: (selected: boolean) => void;
    h.selectItem.mockImplementationOnce(
      () => new Promise<boolean>((resolve) => (finishSelection = resolve)),
    );
    Reflect.set(globalThis, 'Zotero', {
      Items: { get: (id: number) => (id === target.id ? target : false) },
      Reader: { _readers: [], getByTabID: () => null },
      locale: 'en-US',
      initialized: false,
    });
    const controller = historyController({ debug: vi.fn(), diagnostic: vi.fn() });
    const messages: string[] = [];
    const status = vi.spyOn(MainNavigation.prototype, 'status').mockImplementation((_, text) => {
      messages.push(text);
    });

    try {
      controller.addWindow(h.host.window);
      controller.showReaderItemInLibrary(h.host.window, {
        source: 'reader',
        items: [target],
        total: 1,
        missing: 0,
      });
      await vi.waitFor(() => expect(finishSelection).toBeTypeOf('function'));
      controller.removeWindow(h.host.window);
      controller.addWindow(h.host.window);
      finishSelection(true);
      h.tabs.selectedID = 'zotero-pane';
      await vi.waitFor(() => expect(h.selectItem).toHaveBeenCalledOnce());

      controller.windowCommand(h.host.window, 'navigateBack', 1);
      await vi.waitFor(() => expect(messages).toContain('✗ No earlier location'));
      expect(messages).not.toContain('Shown in Library');
    } finally {
      controller.shutdown();
      status.mockRestore();
      if (originalZotero === undefined) Reflect.deleteProperty(globalThis, 'Zotero');
      else Reflect.set(globalThis, 'Zotero', originalZotero);
    }
  });
});

describe('Main CurrentTarget routing', () => {
  it('leaves collection-tree s native instead of consuming it as ScopeSet mutation', () => {
    let keydown: EventListener | undefined;
    const active = { id: 'collection-tree-row-0', localName: 'div' } as unknown as Element;
    const collectionView: TreeView = {
      tree: { focus: () => {} },
      domEl: { contains: (node: unknown) => node === active } as HTMLElement,
      rowCount: 2,
      selection: { focused: 0, count: 1, select: vi.fn() },
    };
    const status = statusElement();
    const document = {
      activeElement: active,
      body: { append: () => {} },
      documentElement: { append: () => {} },
      createElementNS: () => status,
      getElementById: () => null,
      querySelector: () => null,
      addEventListener: (type: string, listener: EventListener) => {
        if (type === 'keydown') keydown = listener;
      },
      removeEventListener: () => {},
    } as unknown as Document;
    const window = {
      document,
      ZoteroPane: libraryPane({ collectionsView: collectionView }),
      addEventListener: () => {},
      removeEventListener: () => {},
      setInterval: () => 1,
      clearInterval: () => {},
      setTimeout: () => 1,
      clearTimeout: () => {},
    } as unknown as MainWindow;
    const controller = createController();
    controller.addWindow(window);
    const preventDefault = vi.fn();
    const stopPropagation = vi.fn();

    keydown?.({
      key: 's',
      ctrlKey: false,
      metaKey: false,
      altKey: false,
      shiftKey: false,
      preventDefault,
      stopPropagation,
    } as unknown as KeyboardEvent);

    expect(preventDefault).not.toHaveBeenCalled();
    expect(stopPropagation).not.toHaveBeenCalled();
    controller.shutdown();
  });

  it('does not inherit Normal trash in Visual mode but honors an explicit Visual override', () => {
    const originalZotero = Reflect.get(globalThis, 'Zotero');
    const host = pickerMainWindow();
    const items = [10, 11, 12].map((id) => ({ id, libraryID: 1 }) as Zotero.Item);
    const trash = vi.fn(async () => {});
    Reflect.set(globalThis, 'Zotero', {
      initialized: false,
      Items: { get: (id: number) => items.find((item) => item.id === id) ?? false, trashTx: trash },
    });
    Reflect.set(host.window, 'confirm', () => true);
    let focused = 0;
    let selected = new Set([0]);
    const active = { id: 'item-tree-row-0', localName: 'div' } as unknown as Element;
    const select = vi.fn((index: number) => {
      focused = index;
      selected = new Set([index]);
    });
    const itemsView = {
      domEl: { contains: (node: unknown) => node === active } as HTMLElement,
      rowCount: items.length,
      selection: {
        get focused() {
          return focused;
        },
        select,
      },
      getRow: (index: number) => ({ isObjectRow: true, ref: items[index] }),
      getRowIndexByID: (id: number) => {
        const index = items.findIndex((item) => item.id === id);
        return index < 0 ? false : index;
      },
      ensureRowIsVisible: vi.fn(),
    };
    Reflect.set(host.window.document, 'activeElement', active);
    Reflect.set(
      host.window,
      'ZoteroPane',
      libraryPane(
        {
          itemsView,
          getSelectedItems: () => [...selected].map((index) => items[index]!),
        },
        undefined,
        'tab-b',
      ),
    );
    const controller = createController({
      preferences: {
        ...defaultPreferences,
        get: (key, fallback) =>
          key === 'bindings' ? JSON.stringify({ 'main-select:x': 'mainTrashItems' }) : fallback,
      },
      logger,
      reader: {
        start: () => {},
        shutdown: () => {},
        rescan: () => {},
        deactivateInactive: () => {},
        forwardKey: () => {},
        captureJumpLocation: () => null,
        restoreJumpLocation: async () => null,
      },
    } as ControllerFixture);
    try {
      controller.addWindow(host.window);
      const press = (key: string) =>
        host.keydown({
          key,
          ctrlKey: false,
          metaKey: false,
          altKey: false,
          shiftKey: false,
          preventDefault: vi.fn(),
          stopPropagation: vi.fn(),
        } as unknown as KeyboardEvent);

      press('v');
      press('j');
      press('d');
      press('d');

      expect(trash).not.toHaveBeenCalled();
      press('x');
      expect(trash).toHaveBeenCalledWith([10, 11]);
    } finally {
      controller.shutdown();
      if (originalZotero === undefined) Reflect.deleteProperty(globalThis, 'Zotero');
      else Reflect.set(globalThis, 'Zotero', originalZotero);
    }
  });
});

describe('collection navigation repeat pacing', () => {
  it('keeps every repeat movement while debouncing Zotero selection work', () => {
    let keydown: EventListener | undefined;
    const selections: Array<{ index: number; shouldDebounce: boolean | undefined }> = [];
    const selection = {
      count: 1,
      focused: 0,
      select(index: number, shouldDebounce?: boolean) {
        this.focused = index;
        selections.push({ index, shouldDebounce });
      },
    };
    const active = {
      id: 'collection-tree-row-0',
      localName: 'div',
      shadowRoot: null,
    } as unknown as Element;
    const collectionView: TreeView = {
      tree: { focus: () => {} },
      domEl: { contains: (node: unknown) => node === active } as HTMLElement,
      rowCount: 20,
      selection,
      ensureRowIsVisible: () => {},
    };
    const status = statusElement();
    const document = {
      activeElement: active,
      body: { append: () => {} },
      documentElement: { append: () => {} },
      createElementNS: () => status,
      getElementById: () => null,
      querySelector: () => null,
      addEventListener: (type: string, listener: EventListener) => {
        if (type === 'keydown') keydown = listener;
      },
      removeEventListener: () => {},
    };
    let timer = 0;
    const window = {
      document,
      ZoteroPane: libraryPane({ collectionsView: collectionView }),
      addEventListener: () => {},
      removeEventListener: () => {},
      setInterval: () => ++timer,
      clearInterval: () => {},
      setTimeout: () => ++timer,
      clearTimeout: () => {},
    } as unknown as MainWindow;
    const controller = createController();
    controller.addWindow(window);
    const press = (repeat: boolean): void => {
      keydown?.({
        key: 'j',
        repeat,
        preventDefault: () => {},
        stopPropagation: () => {},
      } as KeyboardEvent);
    };

    press(false);
    press(true);
    press(true);
    press(true);
    press(true);
    press(true);
    controller.shutdown();

    expect(selections).toEqual([
      { index: 1, shouldDebounce: false },
      { index: 2, shouldDebounce: true },
      { index: 3, shouldDebounce: true },
      { index: 4, shouldDebounce: true },
      { index: 5, shouldDebounce: true },
      { index: 6, shouldDebounce: true },
    ]);
  });
});
