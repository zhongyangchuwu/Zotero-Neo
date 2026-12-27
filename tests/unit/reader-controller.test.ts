import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type {
  CommandPaletteContext,
  ReaderControllerDependencies,
  ReaderMainOperations,
} from '../../src/core/contracts';
import { BuiltinModuleRuntime } from '../../src/core/module-runtime';
import { createLibraryModule } from '../../src/modules/library';
import { createNotesModule } from '../../src/modules/notes';
import { createTagModule } from '../../src/modules/tags';
import { createCollectionsModule } from '../../src/modules/collections';
import { createExtensionsModule } from '../../src/modules/extensions';
import { createWorkspaceModule } from '../../src/modules/workspace';
import { NavigationCoordinator } from '../../src/navigation/coordinator';
import { NavigationHistoryState } from '../../src/navigation/history';
import type { NavigationIntent, NavigationPort } from '../../src/core/navigation';
import { createEcosystemCommands } from '../../src/platform/ecosystem-commands';
import { ReaderController } from '../../src/reader/controller';
import { ReaderOverlayBroker } from '../../src/reader/overlay-broker';
import { PaperWorkbench } from '../../src/reader/paper-workbench';
import { ReaderSession } from '../../src/reader/session';
import { ReaderJumpHostAdapter } from '../../src/toolkit/reader/jump-host';
import { leaseReaderPresentation } from '../../src/toolkit/reader/presentation';
import {
  DEFAULT_BINDINGS,
  DEFAULT_BINDING_SNAPSHOT,
  compileBindings,
  resolveBindings,
} from '../../src/input/bindings';
import { BindingSnapshot, type BindingMap } from '../../src/core/binding-types';
import type { AnnotationRuntime } from '../../src/reader/types';
import type {
  ReaderEventRuntime,
  ReaderLinkOverlay,
  ReaderLinkPosition,
  ReaderNativeOutlineEntry,
  TutorSave,
} from '../../src/toolkit/reader';
import type {
  InternalReaderRuntime,
  PdfWindow,
  ReaderPdfHistoryLocationRuntime,
  ReaderRuntime,
  ReaderViewRuntime,
} from '../fixtures/reader-native-types';
import { KEY_GUIDE_CONFIG } from '../../src/core/key-guide';
import type * as NativeUI from '../../src/platform/native-ui';
import type { SelectionActionsReactCommand } from '../../src/modules/reader-selection/react-model';
import type * as Tutor from '../../src/toolkit/reader/tutor';
import { appliedModuleFlags } from '../fixtures/module-flags';

const selectionMenuDispatch = new WeakMap<
  HTMLElement,
  (command: SelectionActionsReactCommand) => void
>();

// The Reader harness uses a lightweight PDF document, not Gecko's script loader.
// Keep rendering at that boundary while exercising actual Reader input ownership.
vi.mock('../../src/platform/native-ui', async (importOriginal) => {
  const actual = await importOriginal<typeof NativeUI>();
  return {
    ...actual,
    mountNativeReactView: (options: {
      surface: string;
      root: HTMLElement;
      model: { text?: string; actions?: readonly string[] };
      dispatch: (command: SelectionActionsReactCommand) => void;
    }) => {
      if (options.surface === 'reader-status') {
        const update = (model: { text?: string; visible?: boolean }) => {
          options.root.textContent = model.text ?? '';
          options.root.hidden = model.visible === false;
        };
        update(options.model);
        return {
          ready: Promise.resolve(),
          update,
          getElement: () => null,
          dispose: () => {},
        };
      }
      if (options.surface === 'key-guide' || options.surface === 'reader-sidebar') {
        return {
          ready: Promise.resolve(),
          update: () => {},
          getElement: () => null,
          dispose: () => {},
        };
      }
      if (options.surface !== 'selection-actions')
        return actual.mountNativeReactView(options as never);
      selectionMenuDispatch.set(options.root, options.dispatch);
      const update = (model: {
        stage?: string;
        actions?: readonly string[];
        resultText?: string;
      }) => {
        options.root.textContent =
          model.stage === 'result' ? (model.resultText ?? '') : (model.actions?.join('\n') ?? '');
      };
      update(options.model);
      return {
        ready: Promise.resolve(),
        update,
        getElement: () => null,
        dispose: () => {},
      };
    },
  };
});

// The Toolkit's native mount establishes this attestation after a PDF has loaded.
// Fake that boundary without replacing Neo input, geometry, or actions.
const isolatedTutorReaders = new WeakMap<ReaderRuntime, TutorSave>();
vi.mock('../../src/toolkit/reader/tutor', async (importOriginal) => ({
  ...(await importOriginal<typeof Tutor>()),
  isTutorReader: (reader: ReaderRuntime, save: TutorSave) =>
    isolatedTutorReaders.has(reader) && isolatedTutorReaders.get(reader) === save,
}));

const originalZotero = Reflect.get(globalThis, 'Zotero');
const originalServices = Reflect.get(globalThis, 'Services');
const originalComponents = Reflect.get(globalThis, 'Components');
const noopReaderMainOperations: ReaderMainOperations = {
  windowCommand: () => {},
  openNotesPicker: () => {},
  openZoteroBasesFromReader: () => {},
  navigationForReader: () => null,
  showReaderItemInLibrary: () => {},
  openReaderTagPicker: () => {},
  openReaderCollectionPicker: () => {},
  openCommandPalette: () => {},
};

beforeEach(() => {
  Reflect.set(globalThis, 'Components', { utils: { isDeadWrapper: () => false } });
});

afterEach(() => {
  if (originalZotero === undefined) Reflect.deleteProperty(globalThis, 'Zotero');
  else Reflect.set(globalThis, 'Zotero', originalZotero);
  vi.useRealTimers();
  if (originalServices === undefined) Reflect.deleteProperty(globalThis, 'Services');
  else Reflect.set(globalThis, 'Services', originalServices);
  if (originalComponents === undefined) Reflect.deleteProperty(globalThis, 'Components');
  else Reflect.set(globalThis, 'Components', originalComponents);
});

function readerComponentUtils(
  cloneInto: (value: unknown, targetWindow?: Window) => unknown = (value) => value,
  isDeadWrapper: (value: object) => boolean = () => false,
) {
  return {
    cloneInto,
    unwaiveXrays: <T>(value: T) => value,
    waiveXrays: <T>(value: T) => value,
    isDeadWrapper,
  };
}

function readerPreferences(initial: Readonly<Record<string, boolean | number | string>> = {}) {
  const values = new Map<string, boolean | number | string>(Object.entries(initial));
  const listeners = new Map<string, Set<() => void>>();
  return {
    has: (key: string) => values.has(key),
    get: <T extends boolean | number | string>(key: string, fallback: T): T =>
      (values.get(key) ?? fallback) as T,
    set: (key: string, value: boolean | number | string) => {
      values.set(key, value);
      for (const listener of listeners.get(key) ?? []) listener();
    },
    clear: (key: string) => {
      if (values.delete(key)) {
        for (const listener of listeners.get(key) ?? []) listener();
      }
    },
    observe: (key: string, listener: () => void) => {
      const group = listeners.get(key) ?? new Set<() => void>();
      listeners.set(key, group);
      group.add(listener);
      return () => {
        group.delete(listener);
      };
    },
  };
}

function createReaderRegistryHarness(
  initial: Readonly<Record<string, boolean | number | string>> = {},
) {
  const service = {
    _readers: [] as ReaderRuntime[],
    getByTabID(tabID: string) {
      return this._readers.find((reader) => reader.tabID === tabID);
    },
    _registeredListeners: [] as {
      type: string;
      handler: (event: ReaderEventRuntime) => void;
      pluginID: string;
    }[],
    registerEventListener(
      type: string,
      handler: (event: ReaderEventRuntime) => void,
      pluginID: string,
    ) {
      this._registeredListeners.push({ type, handler, pluginID });
    },
    unregisterEventListener(type: string, handler: (event: ReaderEventRuntime) => void) {
      this._registeredListeners = this._registeredListeners.filter(
        (entry) => !(entry.type === type && entry.handler === handler),
      );
    },
    dispatch(type: string, event: ReaderEventRuntime) {
      for (const entry of this._registeredListeners.filter((entry) => entry.type === type))
        entry.handler(event);
    },
  };
  Reflect.set(globalThis, 'Zotero', { Reader: service });
  const preferences = readerPreferences(initial);
  const logger = { debug: () => {}, diagnostic: () => {} };
  const dependencies: ReaderControllerDependencies = {
    preferences,
    logger,
    modules: new BuiltinModuleRuntime(preferences, logger, appliedModuleFlags(preferences)),
    main: noopReaderMainOperations,
  };
  return { service, dependencies };
}

describe('Reader failure diagnostics', () => {
  it('retains inventory failure identity without reading the failed host again', () => {
    const { service, dependencies } = createReaderRegistryHarness();
    const original = new TypeError('native inventory failure');
    const inventory = vi.fn(() => {
      throw original;
    });
    Object.defineProperty(service, '_readers', { configurable: true, get: inventory });
    const controller = new ReaderController(dependencies);
    try {
      controller.rescan({} as _ZoteroTypes.MainWindow);
      throw new Error('Expected inventory failure');
    } catch (error) {
      expect(error).toMatchObject({
        message: expect.stringContaining('stage=inventory'),
        cause: original,
      });
      expect(inventory).toHaveBeenCalledOnce();
    } finally {
      controller.shutdown();
    }
  });

  it('retains injection failure identity and the known Reader instance', () => {
    const { service, dependencies } = createReaderRegistryHarness();
    const original = new TypeError('native iframe failure');
    const reader = { _instanceID: 'fault-reader', itemID: 42 } as ReaderRuntime;
    const internalReader = vi.fn(() => {
      throw original;
    });
    Object.defineProperty(reader, '_internalReader', { get: internalReader });
    service._readers = [reader];
    const controller = new ReaderController(dependencies);
    controller.start('zotero-neo@zotero-neo');
    try {
      controller.rescan({ Zotero_Tabs: { _tabs: [] } } as unknown as _ZoteroTypes.MainWindow);
      throw new Error('Expected injection failure');
    } catch (error) {
      expect(error).toMatchObject({
        message: expect.stringContaining('stage=ensure'),
        cause: { message: expect.stringContaining('instanceID=fault-reader'), cause: original },
      });
      expect(internalReader).toHaveBeenCalledOnce();
    } finally {
      controller.shutdown();
    }
  });

  it('persists a delayed injection failure before preserving its propagation', () => {
    vi.useFakeTimers();
    const { service, dependencies } = createReaderRegistryHarness();
    const diagnostic = vi.fn();
    const original = new TypeError('delayed native iframe failure');
    const reader = { _instanceID: 'delayed-reader', itemID: 42 } as ReaderRuntime;
    let failed = false;
    Object.defineProperty(reader, '_internalReader', {
      get: () => {
        if (failed) throw original;
        return undefined;
      },
    });
    service._readers = [reader];
    const controller = new ReaderController({
      ...dependencies,
      logger: { debug: () => {}, diagnostic },
    });
    controller.start('zotero-neo@zotero-neo');
    try {
      controller.rescan({ Zotero_Tabs: { _tabs: [] } } as unknown as _ZoteroTypes.MainWindow);
      failed = true;
      try {
        vi.advanceTimersByTime(100);
        throw new Error('Expected delayed injection failure');
      } catch (error) {
        expect(error).toMatchObject({
          message: expect.stringContaining('instanceID=delayed-reader attempt=1'),
          cause: original,
        });
      }
      const report = diagnostic.mock.calls.map(([message]) => message).join('\n');
      expect(report).toContain(original.stack);
      expect(report).toContain('instanceID=delayed-reader attempt=1');
    } finally {
      controller.shutdown();
    }
  });

  it('retains disposal failure identity and the cached Reader instance', () => {
    const closed = createHistorySession();
    const { service, dependencies } = createReaderRegistryHarness();
    Reflect.set(closed.reader, '_instanceID', 'retired-reader');
    service._readers = [closed.reader];
    const controller = new ReaderController(dependencies);
    controller.start('zotero-neo@zotero-neo');
    controller.rescan(closed.ownerWindow);
    service._readers = [];
    const original = new TypeError('native disposal failure');
    const dispose = vi.spyOn(ReaderSession.prototype, 'dispose').mockImplementationOnce(() => {
      throw original;
    });
    try {
      controller.rescan(closed.ownerWindow);
      throw new Error('Expected disposal failure');
    } catch (error) {
      expect(error).toMatchObject({
        message: expect.stringContaining('stage=reconcile'),
        cause: { message: expect.stringContaining('instanceID=retired-reader'), cause: original },
      });
    } finally {
      dispose.mockRestore();
      controller.shutdown();
    }
  });
});

describe('Reader event lifecycle', () => {
  it.each(['stop', 'replace', 'replace and throw'] as const)(
    'retires late Reader subscriptions if the native registry asks to %s while attaching',
    (action) => {
      const { service, dependencies } = createReaderRegistryHarness();
      const controller = new ReaderController(dependencies);
      const register = service.registerEventListener.bind(service);
      vi.spyOn(service, 'registerEventListener').mockImplementationOnce((type, listener, id) => {
        if (action === 'stop') controller.shutdown();
        else controller.start('replacement');
        register(type, listener, id);
        if (action === 'replace and throw') throw new Error('partial subscription');
      });
      try {
        controller.start('first');
        expect(service._registeredListeners.map(({ type, pluginID }) => [type, pluginID])).toEqual(
          action === 'stop'
            ? []
            : [
                ['renderToolbar', 'replacement'],
                ['renderTextSelectionPopup', 'replacement'],
              ],
        );
        const fresh = createUnstartedHistorySession();
        try {
          Reflect.set(fresh.reader, '_instanceID', 'after-registration');
          service.dispatch('renderToolbar', { reader: fresh.reader });
          expect(fresh.bodyChildren.some((node) => node.id === 'zotero-vim-mode-indicator')).toBe(
            action !== 'stop',
          );
        } finally {
          fresh.session.dispose();
        }
      } finally {
        controller.shutdown();
      }
      expect(service._registeredListeners).toEqual([]);
    },
  );

  it('keeps stable inventory scans silent and replaces only the exact retired Reader', async () => {
    const old = createUnstartedHistorySession();
    const next = createUnstartedHistorySession();
    const { service, dependencies } = createReaderRegistryHarness();
    const gate = Promise.withResolvers<void>();
    const persistence = configureAnnotationPersistence([old, next], () => gate.promise);
    const diagnostic = vi.fn();
    const debug = vi.fn();
    const controller = new ReaderController({ ...dependencies, logger: { debug, diagnostic } });
    Reflect.set(next.reader, '_instanceID', old.reader._instanceID);
    Reflect.set(service, 'getByTabID', () => next.reader);
    service._readers = [old.reader];
    const original = old.reader._internalReader!._primaryView!._onKeyDown;
    const popup = (created: typeof old, text: string) =>
      service.dispatch('renderTextSelectionPopup', {
        reader: created.reader,
        params: {
          annotation: { text, position: { pageIndex: 0, rects: [[1, 2, 3, 4]] } },
          onAddAnnotation: () => {},
        },
      });
    controller.start('zotero-neo@zotero-neo');
    try {
      controller.rescan(old.ownerWindow);
      popup(old, 'old selection');
      debug.mockClear();
      diagnostic.mockClear();
      for (let i = 0; i < 64; i++) controller.rescan(old.ownerWindow);
      expect(debug).not.toHaveBeenCalled();
      expect(diagnostic).not.toHaveBeenCalled();
      // Tab lookup can change before inventory does. Never feed the new keys to the old session.
      const premature = readerKey('z');
      controller.forwardKey(premature.event, next.ownerWindow);
      expect(premature.preventDefault).not.toHaveBeenCalled();
      service._readers = [next.reader];
      controller.rescan(next.ownerWindow);
      expect(old.reader._internalReader!._primaryView!._onKeyDown).toBe(original);
      popup(next, 'current selection');
      service.dispatch('renderToolbar', { reader: old.reader });
      popup(old, 'stale');
      for (const key of ['z', 'y']) controller.forwardKey(readerKey(key).event, next.ownerWindow);
      controller.shutdown();
      gate.resolve();
      await settleReaderMicrotasks();
      expect(persistence.saved).toMatchObject([
        { parentID: 42, annotationText: 'current selection' },
      ]);
    } finally {
      gate.resolve();
      controller.shutdown();
      old.session.dispose();
      next.session.dispose();
    }
  });

  it('does not inject an already closed Reader tab', () => {
    const closed = createHistorySession();
    const { service, dependencies } = createReaderRegistryHarness();
    Reflect.set(closed.reader, '_instanceID', 'closed-before-injection');
    Reflect.set(closed.reader, '_isTabClosed', true);
    service._readers = [closed.reader];
    const controller = new ReaderController(dependencies);
    const view = closed.reader._internalReader!._primaryView!;
    const nativeKey = view._onKeyDown;
    controller.start('zotero-neo@zotero-neo');
    try {
      controller.rescan(closed.ownerWindow);
      expect(
        closed.bodyChildren.find((node) => node.id === 'zotero-vim-mode-indicator'),
      ).toBeUndefined();
      expect(view._onKeyDown).toBe(nativeKey);
    } finally {
      controller.shutdown();
    }
  });

  it('retires a closed Reader tab before the next pending injection attempt', () => {
    vi.useFakeTimers();
    const closed = createHistorySession();
    const reopened = createHistorySession();
    const { service, dependencies } = createReaderRegistryHarness();
    const diagnostic = vi.fn();
    const original = new TypeError('closed native PDF view');
    const internal = closed.reader._internalReader;
    let destroyed = false;
    let ready = false;
    Reflect.set(closed.reader, '_instanceID', 'closed-during-injection');
    Reflect.set(closed.reader, '_isTabClosed', false);
    Reflect.set(reopened.reader, '_instanceID', 'reopened-after-pending-close');
    Object.defineProperty(closed.reader, '_internalReader', {
      get: () => {
        if (destroyed) throw original;
        return ready ? internal : undefined;
      },
    });
    service._readers = [closed.reader];
    const controller = new ReaderController({
      ...dependencies,
      logger: { debug: () => {}, diagnostic },
    });
    controller.start('zotero-neo@zotero-neo');
    try {
      controller.rescan(closed.ownerWindow);
      Reflect.set(closed.reader, '_isTabClosed', true);
      destroyed = true;
      vi.advanceTimersByTime(100);

      destroyed = false;
      ready = true;
      service._readers = [closed.reader, reopened.reader];
      controller.rescan(reopened.ownerWindow);
      vi.advanceTimersByTime(400);
      expect(
        closed.bodyChildren.find((node) => node.id === 'zotero-vim-mode-indicator'),
      ).toBeUndefined();
      expect(
        reopened.bodyChildren.find((node) => node.id === 'zotero-vim-mode-indicator'),
      ).toBeDefined();
      expect(
        diagnostic.mock.calls.some(([message]) => /Reader injection failed/i.test(message)),
      ).toBe(false);
    } finally {
      controller.shutdown();
    }
  });

  it('ignores a retired retry when a replacement Reader is waiting under the same instance ID', () => {
    vi.useFakeTimers();
    const first = createUnstartedHistorySession();
    const replacement = createUnstartedHistorySession();
    const { service, dependencies } = createReaderRegistryHarness();
    const controller = new ReaderController(dependencies);
    const timeout = vi.spyOn(globalThis, 'setTimeout');
    const replacementInternal = replacement.reader._internalReader;
    for (const { reader } of [first, replacement]) {
      Reflect.set(reader, '_instanceID', 'reused-pending-id');
      Reflect.set(reader, '_internalReader', undefined);
    }
    controller.start('zotero-neo@zotero-neo');
    try {
      service._readers = [first.reader];
      controller.rescan(first.ownerWindow);
      const retry = timeout.mock.calls.find(([, delay]) => delay === 100)?.[0];
      if (typeof retry !== 'function') throw new Error('Expected a pending Reader retry');
      service._readers = [];
      controller.rescan(first.ownerWindow);
      service._readers = [replacement.reader];
      controller.rescan(replacement.ownerWindow);

      const retired = vi.fn(() => {
        throw new TypeError("can't access dead object");
      });
      Object.defineProperty(first.reader, '_internalReader', { get: retired });
      retry();
      expect(retired).not.toHaveBeenCalled();

      Reflect.set(replacement.reader, '_internalReader', replacementInternal);
      vi.advanceTimersByTime(100);
      expect(replacement.bodyChildren.some((node) => node.id === 'zotero-vim-mode-indicator')).toBe(
        true,
      );
    } finally {
      controller.shutdown();
      timeout.mockRestore();
      first.session.dispose();
      replacement.session.dispose();
    }
  });

  it.each(['restart', 'replacement'] as const)(
    'retires native selection callbacks across %s without changing the saved selection',
    async (operation) => {
      const created = createHistorySession();
      const { service, dependencies } = createReaderRegistryHarness();
      const persistence = configureAnnotationPersistence([created]);
      service._readers = [created.reader];
      Reflect.set(service, 'getByTabID', () => created.reader);
      const retired = new ReaderController(dependencies);
      retired.start('zotero-neo@zotero-neo');
      retired.rescan(created.ownerWindow);
      const queued = service._registeredListeners.find(
        (entry) => entry.type === 'renderTextSelectionPopup',
      )!.handler;
      const oldParams = {
        annotation: { text: 'old selection', position: { pageIndex: 0, rects: [[1, 2, 3, 4]] } },
        onAddAnnotation: () => {},
      };
      service.dispatch('renderTextSelectionPopup', { reader: created.reader, params: oldParams });
      retired.shutdown();

      const current = operation === 'restart' ? retired : new ReaderController(dependencies);
      try {
        current.start('zotero-neo@zotero-neo');
        current.rescan(created.ownerWindow);
        const newParams = {
          annotation: {
            text: 'current selection',
            position: { pageIndex: 1, rects: [[11, 12, 13, 14]] },
          },
          onAddAnnotation: () => {},
        };
        service.dispatch('renderTextSelectionPopup', { reader: created.reader, params: newParams });
        queued({ reader: created.reader, params: oldParams });
        current.forwardKey(readerKey('z').event, created.ownerWindow);
        current.forwardKey(readerKey('y').event, created.ownerWindow);
        await settleReaderMicrotasks();
        expect(persistence.saved).toMatchObject([
          {
            parentID: created.reader.itemID,
            annotationText: 'current selection',
            annotationPosition: JSON.stringify(newParams.annotation.position),
          },
        ]);
      } finally {
        current.shutdown();
        created.session.dispose();
      }
    },
  );

  it('retires a closed Reader on its own final pagehide, before the owner poll', () => {
    vi.useFakeTimers();
    const { JSDOM } = require('jsdom') as {
      JSDOM: new (html: string) => { window: Window & typeof globalThis };
    };
    const outer = new JSDOM('<!doctype html>').window;
    const { reader, session, ownerWindow, diagnostics } = createUnstartedHistorySession();
    const highlights = new Map<string, Set<Range>>();
    Object.assign(outer, {
      CSS: { highlights },
      Highlight: Set,
      requestAnimationFrame: () => 1,
      cancelAnimationFrame: vi.fn(),
    });
    Object.assign(ownerWindow, { setInterval, clearInterval });
    Reflect.set(reader, '_iframeWindow', outer);
    const hide = (target: EventTarget, persisted = false) =>
      target.dispatchEvent(
        Object.assign(new outer.Event('pagehide', { bubbles: true }), { persisted }),
      );
    const mounted = () => highlights.has('zotero-neo-comment-link');
    try {
      session.start();
      expect(mounted()).toBe(true);
      hide(outer.document);
      expect(session.isCurrent()).toBe(true);
      Reflect.set(reader, '_isTabClosed', true);
      hide(outer.document, true);
      hide(outer.document.body);
      expect(mounted()).toBe(true);

      hide(outer.document);
      // The WindowProxy can still pass isDeadWrapper when the native call no longer works.
      const late = vi.spyOn(outer, 'removeEventListener').mockImplementation(() => {
        throw new TypeError("can't access dead object");
      });
      vi.advanceTimersByTime(250);
      expect(diagnostics).toEqual([]);
      session.dispose();
      expect(mounted()).toBe(false);
      expect(late).not.toHaveBeenCalled();
    } finally {
      vi.restoreAllMocks();
      session.dispose();
      outer.close();
    }
  });

  it('retires a Reader after Zotero destroys its outer document', () => {
    const created = createUnstartedHistorySession();
    created.session.start();
    const document = created.readerWindow.document;
    const remove = vi.spyOn(document, 'removeEventListener').mockImplementation(() => {
      throw new Error('cannot access dead object');
    });
    Reflect.set(globalThis, 'Components', {
      utils: readerComponentUtils(undefined, (object) => object === document),
    });
    created.session.dispose();
    expect(remove).not.toHaveBeenCalled();
  });

  it.each(['disposed', 'detached', 'reattached'] as const)(
    'keeps native keys unclaimed by a %s PDF listener after removal fails',
    (retirement) => {
      vi.useFakeTimers();
      const created = createUnstartedHistorySession();
      const replacement = createHistorySession();
      attachNativeReaderHistory(created);
      const listeners: EventListener[] = [];
      vi.spyOn(created.pdfWindow, 'addEventListener').mockImplementation((type, listener) => {
        if (type === 'keydown') listeners.push(listener as EventListener);
      });
      const original = new Error('live PDF listener removal failure');
      let failRemoval = true;
      vi.spyOn(created.pdfWindow, 'removeEventListener').mockImplementation((type) => {
        if (type === 'keydown' && failRemoval) throw original;
      });
      created.session.start();
      const retired = listeners[0]!;
      const liveKey = readerKey('j');
      retired(liveKey.event);
      expect(liveKey.preventDefault).toHaveBeenCalledOnce();
      const internal = created.reader._internalReader!;
      const originalView = internal._primaryView;
      try {
        if (retirement === 'disposed') {
          expect(() => created.session.dispose()).toThrow(original);
          failRemoval = false;
        } else {
          Reflect.set(internal, '_primaryView', replacement.reader._internalReader!._primaryView);
          expect(() => created.intervalTasks[0]!()).toThrow(original);
          failRemoval = false;
          created.intervalTasks[0]!();
          if (retirement === 'reattached') {
            Reflect.set(internal, '_primaryView', originalView);
            created.intervalTasks[0]!();
            const currentKey = readerKey('j');
            listeners[1]!(currentKey.event);
            expect(currentKey.preventDefault).toHaveBeenCalledOnce();
          }
        }
        const nativeKey = readerKey('j');
        retired(nativeKey.event);
        expect(nativeKey.preventDefault).not.toHaveBeenCalled();
        expect(nativeKey.stopImmediatePropagation).not.toHaveBeenCalled();
      } finally {
        failRemoval = false;
        created.session.dispose();
      }
    },
  );

  it.each(['indicator', 'secondary view'] as const)(
    'restores live Reader native keys after a dead %s wrapper',
    (deadOwner) => {
      const closed = createHistorySession();
      const live = createHistorySession();
      const secondary = deadOwner === 'secondary view' ? createHistorySession() : null;
      if (secondary)
        Reflect.set(closed.reader._internalReader!, '_secondaryView', {
          _iframeWindow: secondary.pdfWindow,
        });
      const { service, dependencies } = createReaderRegistryHarness();
      Reflect.set(closed.reader, '_instanceID', 'closed-reader');
      Reflect.set(live.reader, '_instanceID', 'live-reader');
      const nativeKey = vi.fn();
      const view = live.reader._internalReader!._primaryView!;
      Reflect.set(view, '_onKeyDown', nativeKey);
      let deadTarget: object | undefined;
      Reflect.set(globalThis, 'Components', {
        utils: readerComponentUtils(undefined, (value) => value === deadTarget),
      });
      service._readers = [closed.reader, live.reader];
      const controller = new ReaderController(dependencies);
      controller.start('zotero-neo@zotero-neo');
      controller.rescan({ Zotero_Tabs: { _tabs: [] } } as unknown as _ZoteroTypes.MainWindow);
      deadTarget =
        secondary?.pdfWindow ??
        closed.bodyChildren.find((node) => node.id === 'zotero-vim-mode-indicator');
      if (!deadTarget) throw new Error('Expected native cleanup target');
      const method = secondary ? 'removeEventListener' : 'remove';
      Reflect.set(deadTarget, method, () => {
        throw new TypeError("can't access dead object");
      });
      try {
        controller.shutdown();
        const event = readerKey('j').event;
        view._onKeyDown!(event);
        expect(nativeKey).toHaveBeenCalledExactlyOnceWith(event);
        expect(live.bodyChildren.some((node) => node.id === 'zotero-vim-mode-indicator')).toBe(
          false,
        );
      } finally {
        Reflect.set(deadTarget, method, () => {});
        controller.shutdown();
      }
    },
  );

  it('retires input from the source window when Zotero moves a loaded Reader tab', () => {
    const windowCommand = vi.fn();
    const palette = vi.fn<ReaderMainOperations['openCommandPalette']>();
    const created = createUnstartedHistorySession({}, { windowCommand }, DEFAULT_BINDINGS, palette);
    created.session.dispose();
    const { service } = createReaderRegistryHarness();
    const { controller, ownerWindow, reader, pdfWindow } = created;
    const targetTab = 'moved-reader-tab';
    const targetWindow = {
      Zotero_Tabs: { selectedID: targetTab },
    } as unknown as _ZoteroTypes.MainWindow;
    const targetScope = created.modules.createScope({
      kind: 'main',
      identity: targetWindow,
      isCurrent: () => true,
    });
    targetScope.activate('library', (scope) => scope.guard(() => {}));
    Reflect.set(reader, '_instanceID', 'transferred-reader');
    service._readers = [reader];
    const nativeKey = vi.fn();
    const view = reader._internalReader!._primaryView!;
    view._onKeyDown = nativeKey;
    const listen = vi.spyOn(pdfWindow, 'addEventListener');

    try {
      controller.start('zotero-neo@zotero-neo');
      controller.rescan(ownerWindow);
      controller.forwardKey(readerKey(':').event, ownerWindow);
      const [, oldPalette] = palette.mock.calls[0]!;
      const oldKeyListener = listen.mock.calls.find(([type]) => type === 'keydown')?.[1];
      if (typeof oldKeyListener !== 'function') throw new Error('Expected Reader key listener');
      for (const key of ' f') controller.forwardKey(readerKey(key).event, ownerWindow);

      // ReaderTab.moveToWindow keeps the native Reader, its view and document in place.
      Reflect.set(reader, '_window', targetWindow);
      Reflect.set(reader, 'tabID', targetTab);
      Reflect.set(Reflect.get(ownerWindow, 'Zotero_Tabs'), 'selectedID', null);
      const stale = readerKey('f');
      oldKeyListener(stale.event);
      view._onKeyDown!(stale.event);
      expect(stale.preventDefault).not.toHaveBeenCalled();
      expect(nativeKey).toHaveBeenCalledExactlyOnceWith(stale.event);
      expect(oldPalette.actionsTagsTarget?.isCurrent()).toBe(false);

      controller.deactivateInactive(targetWindow, targetTab);
      controller.forwardKey(readerKey('f').event, targetWindow);
      expect(windowCommand).not.toHaveBeenCalled();
      for (const key of ' ff') controller.forwardKey(readerKey(key).event, targetWindow);
      expect(windowCommand).toHaveBeenCalledExactlyOnceWith(targetWindow, 'findAllItems', 1);
    } finally {
      controller.shutdown();
      targetScope.dispose();
      listen.mockRestore();
    }
  });

  it('retires the remaining Reader when an earlier live cleanup fails during shutdown', () => {
    const first = createHistorySession();
    const second = createHistorySession();
    const { service, dependencies } = createReaderRegistryHarness();
    Reflect.set(first.reader, '_instanceID', 'first-reader');
    Reflect.set(second.reader, '_instanceID', 'second-reader');
    const nativeKey = vi.fn();
    const view = second.reader._internalReader!._primaryView!;
    view._onKeyDown = nativeKey;
    service._readers = [first.reader, second.reader];
    const controller = new ReaderController(dependencies);
    controller.start('zotero-neo@zotero-neo');
    controller.rescan({ Zotero_Tabs: { _tabs: [] } } as unknown as _ZoteroTypes.MainWindow);
    const indicator = first.bodyChildren.find((node) => node.id === 'zotero-vim-mode-indicator')!;
    const original = new Error('first Reader live cleanup failure');
    vi.mocked(indicator.remove).mockImplementationOnce(() => {
      throw original;
    });
    let failure: unknown;
    try {
      controller.shutdown();
    } catch (error) {
      failure = error;
    }
    expect(failure).toBe(original);
    const event = readerKey('j').event;
    view._onKeyDown!(event);
    expect(nativeKey).toHaveBeenCalledExactlyOnceWith(event);
    expect(second.bodyChildren.some((node) => node.id === 'zotero-vim-mode-indicator')).toBe(false);
    controller.shutdown();
    indicator.remove();
  });

  it('disposes sessions that disappear from Zotero Reader inventory', () => {
    const addWindowListener = vi.fn();
    const removeWindowListener = vi.fn();
    const addDocumentListener = vi.fn();
    const removeDocumentListener = vi.fn();
    const originalOnKeyDown = vi.fn();
    const originalTextFocused = vi.fn(() => false);
    const pdfWindow = {
      document: {
        getElementById: () => null,
        querySelector: () => null,
        addEventListener: addDocumentListener,
        removeEventListener: removeDocumentListener,
        documentElement: { removeAttribute: vi.fn() },
      },
      addEventListener: addWindowListener,
      removeEventListener: removeWindowListener,
      setInterval: vi.fn(() => 1),
      focus: vi.fn(),
    } as unknown as PdfWindow;
    const primaryView = {
      _iframeWindow: pdfWindow,
      _onKeyDown: originalOnKeyDown,
      _textAnnotationFocused: originalTextFocused,
    } as ReaderViewRuntime;
    const reader = {
      _instanceID: 'reader-1',
      itemID: 42,
      _iframeWindow: {
        document: {
          documentElement: {},
          getElementById: () => null,
          querySelector: () => null,
          addEventListener: () => {},
          removeEventListener: () => {},
          createElement: () => ({
            ownerDocument: { defaultView: null },
            style: {},
            remove: () => {},
          }),
        },
      },
      _internalReader: { _primaryView: primaryView },
    } as unknown as ReaderRuntime;
    const readerService = {
      _readers: [reader] as ReaderRuntime[],
      registerEventListener: () => {},
      unregisterEventListener: () => {},
      getByTabID: () => null,
    };
    Reflect.set(globalThis, 'Zotero', { Reader: readerService });
    const preferences = readerPreferences();
    const logger = { debug: () => {}, diagnostic: () => {} };
    const dependencies: ReaderControllerDependencies = {
      preferences,
      logger,
      modules: new BuiltinModuleRuntime(preferences, logger, appliedModuleFlags(preferences)),
      main: noopReaderMainOperations,
    };
    const controller = new ReaderController(dependencies);
    const window = { Zotero_Tabs: { _tabs: [] } } as unknown as _ZoteroTypes.MainWindow;

    controller.start('zotero-neo@zotero-neo');
    controller.rescan(window);
    expect(primaryView._onKeyDown).not.toBe(originalOnKeyDown);
    expect(primaryView._textAnnotationFocused).toBe(originalTextFocused);

    readerService._readers = [];
    controller.rescan(window);

    expect(primaryView._onKeyDown).toBe(originalOnKeyDown);
    expect(primaryView._textAnnotationFocused).toBe(originalTextFocused);
    expect(removeWindowListener).toHaveBeenCalled();
    expect(removeDocumentListener).toHaveBeenCalled();
    controller.shutdown();
  });

  it('releases a destroyed Reader view before Main activation and keeps the live Reader keys', () => {
    const closed = createHistorySession();
    const live = createHistorySession();
    const { service, dependencies } = createReaderRegistryHarness();
    const closedView = closed.reader._internalReader!._primaryView!;
    const closedPresentation = closed.reader._internalReader!;
    const closedWindow = closed.reader._iframeWindow!;
    const liveView = live.reader._internalReader!._primaryView!;
    const nativeNavigate = vi.fn(() => Promise.resolve());
    const nativeKey = vi.fn();
    Reflect.set(closedView, 'navigate', nativeNavigate);
    Reflect.set(liveView, '_onKeyDown', nativeKey);
    Reflect.set(closed.reader, '_instanceID', 'closed-reader');
    Reflect.set(live.reader, '_instanceID', 'live-reader');
    Reflect.set(closed.reader, '_window', live.ownerWindow);
    service._readers = [closed.reader, live.reader];
    const controller = new ReaderController(dependencies);
    let destroyed = false;
    Object.defineProperty(closedPresentation, '_primarySDTView', {
      get: () => {
        if (destroyed) throw new TypeError("can't access dead object");
        return undefined;
      },
    });
    Object.defineProperty(closedView, '_iframeWindow', {
      configurable: true,
      get: () => {
        if (destroyed) throw new TypeError("can't access dead object");
        return closed.pdfWindow;
      },
    });
    Reflect.set(globalThis, 'Components', {
      utils: readerComponentUtils(
        undefined,
        (value) =>
          destroyed &&
          (value === closedWindow || value === closedView || value === closed.pdfWindow),
      ),
    });
    try {
      controller.start('zotero-neo@zotero-neo');
      controller.rescan(live.ownerWindow);
      destroyed = true;
      // Zotero can deliver Main activation before its inventory reflects the closed tab.
      controller.deactivateInactive(live.ownerWindow, null);
      service._readers = [live.reader];

      controller.rescan(live.ownerWindow);
      controller.deactivateInactive(live.ownerWindow, null);
      expect(closedView.navigate).toBe(nativeNavigate);
      expect(liveView._onKeyDown).not.toBe(nativeKey);

      controller.shutdown();
      const event = readerKey('j').event;
      liveView._onKeyDown!(event);
      expect(nativeKey).toHaveBeenCalledExactlyOnceWith(event);
    } finally {
      destroyed = false;
      controller.shutdown();
    }
  });

  it('keeps the active Reader runtime and deactivates sibling Reader runtimes', () => {
    const ownerWindow = { Zotero_Tabs: { _tabs: [] } } as unknown as _ZoteroTypes.MainWindow;
    const pdfWindow = () =>
      ({
        document: {
          getElementById: () => null,
          querySelector: () => null,
          addEventListener: () => {},
          removeEventListener: () => {},
          documentElement: { removeAttribute: () => {} },
        },
        addEventListener: () => {},
        removeEventListener: () => {},
        setInterval: () => 1,
        focus: () => {},
      }) as unknown as PdfWindow;
    const reader = (instanceID: string, itemID: number): ReaderRuntime =>
      ({
        _instanceID: instanceID,
        itemID,
        _window: ownerWindow,
        _iframeWindow: {
          document: {
            documentElement: {},
            getElementById: () => null,
            querySelector: () => null,
            addEventListener: () => {},
            removeEventListener: () => {},
            createElement: () => ({
              ownerDocument: { defaultView: null },
              style: {},
              remove: () => {},
            }),
          },
        },
        _internalReader: { _primaryView: { _iframeWindow: pdfWindow() } },
      }) as unknown as ReaderRuntime;
    const first = reader('reader-a', 41);
    const second = reader('reader-b', 42);
    const readerService = {
      _readers: [first, second] as ReaderRuntime[],
      registerEventListener: () => {},
      unregisterEventListener: () => {},
      getByTabID: (tabID: string) => (tabID === 'reader-b-tab' ? second : null),
    };
    Reflect.set(globalThis, 'Zotero', { Reader: readerService });
    const preferences = readerPreferences();
    const logger = { debug: () => {}, diagnostic: () => {} };
    const dependencies: ReaderControllerDependencies = {
      preferences,
      logger,
      modules: new BuiltinModuleRuntime(preferences, logger, appliedModuleFlags(preferences)),
      main: noopReaderMainOperations,
    };
    const controller = new ReaderController(dependencies);
    const deactivate = vi.spyOn(ReaderSession.prototype, 'deactivateInteraction');

    try {
      controller.start('zotero-neo@zotero-neo');
      controller.rescan(ownerWindow);
      controller.deactivateInactive(ownerWindow, 'reader-b-tab');

      expect(deactivate).toHaveBeenCalledOnce();
      expect((deactivate.mock.instances[0] as ReaderSession | undefined)?.reader).toBe(first);

      controller.deactivateInactive(ownerWindow, null);
      expect(deactivate).toHaveBeenCalledTimes(3);
    } finally {
      controller.shutdown();
      deactivate.mockRestore();
    }
  });
});

let fixtureTabNumber = 0;

function createHistorySession(
  internal: InternalReaderRuntime = {},
  mainOperations: Partial<ReaderMainOperations> = {},
  bindings: BindingMap | BindingSnapshot = DEFAULT_BINDING_SNAPSHOT,
  openCommandPalette: ReaderMainOperations['openCommandPalette'] = () => {},
  preferenceValues: Readonly<Record<string, boolean | number | string>> = {},
  openReaderTagPicker: ReaderMainOperations['openReaderTagPicker'] = () => {},
  openReaderCollectionPicker: ReaderMainOperations['openReaderCollectionPicker'] = () => {},
  start = true,
) {
  const snapshot = bindings instanceof BindingSnapshot ? bindings : compileBindings(bindings);
  const debug: string[] = [];
  const diagnostics: string[] = [];
  const nodes = new Map<string, { id: string; dataset?: Record<string, string> }>();
  const intervalTasks: (() => void)[] = [];
  const animationFrameTasks: (() => void)[] = [];
  const bodyChildren: HTMLElement[] = [];
  const document = {
    defaultView: null as Window | null,
    head: {
      appendChild: (node: { id: string }) => nodes.set(node.id, node),
    },
    body: {
      appendChild: (node: HTMLElement) => bodyChildren.push(node),
    },
    documentElement: {
      clientWidth: 800,
      clientHeight: 600,
      appendChild: (node: { id: string }) => nodes.set(node.id, node),
    },
    getElementById: (id: string) => nodes.get(id) ?? null,
    querySelector: (selector: string) =>
      selector === 'style[data-zv-select-selection]'
        ? ([...nodes.values()].find((node) => node.dataset?.zvSelectSelection === '1') ?? null)
        : null,
    querySelectorAll: () => [],
    createDocumentFragment: () => {
      const childNodes: HTMLElement[] = [];
      return {
        childNodes,
        appendChild: (node: HTMLElement) => {
          childNodes.push(node);
          return node;
        },
      };
    },
    createElement: () => {
      const attributes = new Map<string, string>();
      const children: HTMLElement[] = [];
      const element = {
        id: '',
        ownerDocument: document,
        textContent: '',
        hidden: false,
        dataset: {} as Record<string, string>,
        style: {
          cssText: '',
          display: '',
          left: '',
          top: '',
          color: '',
          background: '',
          width: '',
          height: '',
          borderRadius: '',
          colorScheme: '',
          getPropertyValue: () => '',
          setProperty: () => {},
        },
        getBoundingClientRect: (): DOMRect => {
          const width = element.textContent.length * 6 + 8;
          const prompt = element.dataset.zoteroNeoHintPrompt === '1';
          const left = prompt ? 800 - width - 4 : Number.parseFloat(element.style.left) || 0;
          const top = prompt ? 4 : Number.parseFloat(element.style.top) || 0;
          return { left, top, right: left + width, bottom: top + 16, width, height: 16 } as DOMRect;
        },
        focus: vi.fn(),
        children,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        scrollIntoView: vi.fn(),
        append: (...nodes: HTMLElement[]) => children.push(...nodes),
        appendChild: (node: HTMLElement | { childNodes: HTMLElement[] }) => {
          if ('childNodes' in node)
            children.push(...(Array.from(node.childNodes) as HTMLElement[]));
          else children.push(node);
          return node;
        },
        replaceChildren: (...nodes: HTMLElement[]) => {
          children.splice(0, children.length, ...nodes);
        },
        getAttribute: (name: string) => attributes.get(name) ?? null,
        setAttribute: (name: string, value: string) => attributes.set(name, value),
        remove: vi.fn(() => {
          const index = bodyChildren.indexOf(element as unknown as HTMLElement);
          if (index >= 0) bodyChildren.splice(index, 1);
          if (nodes.get(element.id) === element) nodes.delete(element.id);
        }),
      };
      return element;
    },
    addEventListener: () => {},
    removeEventListener: () => {},
  };
  const pdfEvents = new EventTarget();
  const pdfWindow = {
    document,
    innerWidth: 800,
    innerHeight: 600,
    focus: vi.fn(),
    getSelection: () => null,
    addEventListener: pdfEvents.addEventListener.bind(pdfEvents),
    removeEventListener: pdfEvents.removeEventListener.bind(pdfEvents),
    dispatchEvent: pdfEvents.dispatchEvent.bind(pdfEvents),
    requestAnimationFrame: (task: () => void) => {
      animationFrameTasks.push(task);
      return animationFrameTasks.length;
    },
    cancelAnimationFrame: vi.fn(),
    setInterval: (task: () => void) => {
      intervalTasks.push(task);
      return 1;
    },
  } as unknown as PdfWindow;
  document.defaultView = pdfWindow;
  const readerWindow = { document } as unknown as Window;
  const cloneInto = vi.fn(<T>(value: T, _targetWindow?: Window) => value);
  Reflect.set(globalThis, 'Components', {
    utils: readerComponentUtils(cloneInto),
  });
  Reflect.set(globalThis, 'Services', {
    focus: { focusedWindow: pdfWindow },
  });
  const confirm = vi.fn(() => true);
  const tabID = `reader-test-tab-${++fixtureTabNumber}`;
  const ownerWindow = {
    confirm,
    Zotero_Tabs: { selectedID: tabID },
  } as unknown as _ZoteroTypes.MainWindow;
  const reader = {
    tabID,
    _iframeWindow: readerWindow,
    _window: ownerWindow,
    _internalReader: {
      ...internal,
      _primaryView: internal._primaryView ?? { _iframeWindow: pdfWindow },
    },
  } as ReaderRuntime;
  const preferences = readerPreferences(preferenceValues);
  const logger = {
    debug: (message: string) => debug.push(message),
    diagnostic: (message: string) => diagnostics.push(message),
  };
  const modules = new BuiltinModuleRuntime(preferences, logger, appliedModuleFlags(preferences));
  const mainScope = modules.createScope({
    kind: 'main',
    identity: ownerWindow,
    isCurrent: () => true,
  });
  const unavailable = (): never => {
    throw new Error('Unexpected Main fixture operation');
  };
  mainScope.activate('library', (owner) =>
    createLibraryModule(owner, {
      window: ownerWindow,
      logger,
      status: () => {},
      language: () => 'en',
      panel: () => 'items',
      focusPanel: () => false,
      themeRoot: () => () => {},
      leaveVisual: () => {},
      prepareQuickSearch: () => {},
      prepareIdentifierLookup: () => {},
      choose: () => null,
      selectItem: unavailable,
      executeNavigation: unavailable,
      scopeActivation: unavailable,
    }),
  );
  mainScope.activate('notes', (owner) =>
    createNotesModule(owner, {
      window: ownerWindow,
      logger,
      language: () => 'en',
      choose: () => null,
      selectNote: unavailable,
    }),
  );
  mainScope.activate('tags', (owner) =>
    createTagModule(owner, {
      logger,
      preferences,
      choose: () => null,
      status: () => {},
      readFilter: () => [],
      captureScopeTags: () => async () => [],
      applyFilter: async () => 0,
    }),
  );
  mainScope.activate('collections', (owner) =>
    createCollectionsModule(owner, {
      window: ownerWindow,
      logger,
      language: () => 'en',
      status: () => {},
      navigate: async () => {},
      choose: () => null,
      captureCurrent: () => () => true,
    }),
  );
  mainScope.activate('extensions', (owner) =>
    createExtensionsModule(owner, {
      window: ownerWindow,
      logger,
      bindings: () => snapshot,
      themeRoot: () => () => {},
      language: () => 'en',
    }),
  );
  mainScope.activate('workspace', (owner) =>
    createWorkspaceModule(owner, {
      window: ownerWindow,
      logger,
      language: () => 'en',
      status: () => {},
      choose: () => null,
      selectTab: () => false,
      cycleTab: () => false,
      closeTab: () => {},
      navigate: () => {},
      selectInLibrary: () => null,
    }),
  );
  const host: ReaderControllerDependencies = {
    preferences,
    logger,
    modules,
    main: {
      ...noopReaderMainOperations,
      ...mainOperations,
      openReaderTagPicker,
      openReaderCollectionPicker,
      openCommandPalette,
    },
  };
  const controller = new ReaderController(host);
  const session = new ReaderSession({
    host,
    reader,
    firstPdfWindow: pdfWindow,
    bindings: () => snapshot,
    release: () => {},
    jumpHost: new ReaderJumpHostAdapter(),
  } as unknown as ConstructorParameters<typeof ReaderSession>[0]);
  if (start) {
    session.start();
    session.state.indicator?.remove();
    debug.length = 0;
    diagnostics.length = 0;
  }
  const indicator = {
    style: { display: '', color: '', background: '' },
    textContent: '',
    remove: vi.fn(),
  } as unknown as HTMLElement;
  session.state.indicator = indicator;
  return {
    session,
    preferences,
    indicator,
    debug,
    diagnostics,
    pdfWindow,
    readerWindow,
    reader,
    ownerWindow,
    confirm,
    cloneInto,
    bodyChildren,
    controller,
    modules,
    mainScope,
    animationFrameTasks,
    intervalTasks,
  };
}

function createUnstartedHistorySession(...args: Parameters<typeof createHistorySession>) {
  return createHistorySession(args[0], args[1], args[2], args[3], args[4], args[5], args[6], false);
}

function pdfOverlayNodes({
  bodyChildren,
}: {
  bodyChildren: readonly HTMLElement[];
}): HTMLElement[] {
  return bodyChildren.flatMap((node) => [node, ...Array.from(node.children)] as HTMLElement[]);
}

interface AnnotationDraft extends AnnotationRuntime {
  save(): Promise<unknown>;
  libraryID: number;
  parentID: number;
  annotationIsExternal: boolean;
}

function configureAnnotationPersistence(
  readers: readonly ReaderHistoryHarness[],
  save: () => Promise<unknown> = async () => {},
) {
  const drafts: AnnotationDraft[] = [];
  const saved: AnnotationDraft[] = [];
  const attachments = readers.map((created, index) => {
    const id = 41 + index;
    Reflect.set(created.reader, 'itemID', id);
    Reflect.set(created.reader, '_instanceID', `annotation-reader-${index}`);
    const internal = created.reader._internalReader!;
    if (!internal._state) Reflect.set(internal, '_state', { readOnly: false });
    return {
      id,
      libraryID: 1,
      isAttachment: () => true,
      isEditable: () => true,
      getAnnotations: () =>
        drafts.filter(
          (draft) => draft.parentID === id && saved.some((receipt) => receipt.key === draft.key),
        ),
    };
  });
  Reflect.set(globalThis, 'Zotero', {
    Reader: Reflect.get(globalThis, 'Zotero')?.Reader,
    DB: { executeTransaction: (run: () => Promise<unknown>) => run() },
    Items: {
      get: (id: number) =>
        attachments.find((item) => item.id === id) ??
        drafts.find((item) => item.id === id) ??
        false,
      getByLibraryAndKey: (_libraryID: number, key: string) =>
        drafts.find((item) => item.key === key) ?? false,
    },
    Item: function () {
      const item: AnnotationDraft = {
        id: 100 + drafts.length,
        key: `CREATED-${drafts.length + 1}`,
        libraryID: 0,
        parentID: 0,
        annotationIsExternal: false,
        save: vi.fn(async () => {
          const receipt = await save();
          if (receipt !== undefined) return receipt;
          saved.push({ ...item });
          return item.id;
        }),
      };
      drafts.push(item);
      return item;
    },
  });
  return { drafts, saved, attachments };
}

function configureNativeCommentSurface(
  created: ReaderDocumentKeydownHarness,
  annotations: Array<{ id: string; type: string; readOnly?: boolean }>,
  selectedAnnotationIDs: string[] = [],
) {
  const internal = created.reader._internalReader!;
  const state = {
    annotations,
    selectedAnnotationIDs,
    readOnly: false,
    sidebarOpen: false,
    sidebarView: 'annotations',
    primaryViewAnnotationPopup: null as { annotation: { id: string } } | null,
    secondaryViewAnnotationPopup: null as { annotation: { id: string } } | null,
  };
  const select = vi.fn((keys: string[]) => {
    state.selectedAnnotationIDs = keys;
    state.primaryViewAnnotationPopup = null;
    state.secondaryViewAnnotationPopup = null;
  });
  const open = vi.fn(() => {
    state.primaryViewAnnotationPopup = { annotation: { id: state.selectedAnnotationIDs[0]! } };
  });
  const view = internal._primaryView!;
  const document = created.readerWindow.document;
  Reflect.set(created.readerWindow, 'getComputedStyle', () => ({}));
  Reflect.set(internal, '_state', state);
  Reflect.set(internal, 'setSelectedAnnotations', select);
  Reflect.set(view, '_openAnnotationPopup', open);
  const elements = new Map<string, HTMLElement>();
  const nativeQuery = document.querySelector.bind(document);
  Reflect.set(document, 'querySelector', (selector: string) => {
    for (const [key, input] of elements) {
      if (selector.startsWith(key + '[')) return input;
    }
    return nativeQuery(selector);
  });
  function mountInput(key: string, surface: 'primary' | 'sidebar' = 'primary') {
    const input = document.createElement('div');
    input.id = key;
    Reflect.set(input, 'tagName', 'DIV');
    Reflect.set(input, 'localName', 'div');
    Reflect.set(input, 'isContentEditable', true);
    Reflect.set(input, 'isConnected', true);
    Reflect.set(
      input,
      'focus',
      vi.fn(() => Reflect.set(document, 'activeElement', input)),
    );
    const root =
      surface === 'sidebar'
        ? `#annotations [data-sidebar-annotation-id="${key}"]`
        : '.primary-view .annotation-popup';
    elements.set(`${root} .comment .content[id="${key}"]`, input);
    return input;
  }
  return { state, select, open, mountInput };
}

function configureAnnotationSelection(
  created: ReaderHistoryHarness,
  text = 'alpha beta',
  start = 0,
  end = 5,
) {
  const document = created.pdfWindow.document;
  const node = {
    nodeType: 3,
    data: text,
    length: text.length,
    isConnected: true,
    ownerDocument: document,
  } as unknown as Text;
  const rectangle = (left: number, right: number) =>
    ({
      left,
      right,
      top: 20,
      bottom: 40,
      width: right - left,
      height: 20,
    }) as DOMRect;
  const range = () => {
    let first = start;
    let last = end;
    return {
      commonAncestorContainer: node,
      startContainer: node,
      endContainer: node,
      get startOffset() {
        return first;
      },
      get endOffset() {
        return last;
      },
      setStart: (_node: Node, offset: number) => {
        first = offset;
      },
      setEnd: (_node: Node, offset: number) => {
        last = offset;
      },
      collapse: () => {
        last = first;
      },
      getBoundingClientRect: () => rectangle(10 + first * 8, 10 + Math.max(first + 1, last) * 8),
      getClientRects: () => [
        rectangle(10 + Math.min(first, last) * 8, 10 + Math.max(first, last) * 8),
      ],
    };
  };
  let selectedRange = range();
  const selection = {
    anchorNode: node,
    focusNode: node,
    get anchorOffset() {
      return start;
    },
    get focusOffset() {
      return end;
    },
    get isCollapsed() {
      return start === end;
    },
    get rangeCount() {
      return start === end ? 0 : 1;
    },
    getRangeAt: () => selectedRange,
    toString: () => text.slice(Math.min(start, end), Math.max(start, end)),
    modify: vi.fn(() => {
      end = text.length;
      selectedRange = range();
    }),
    setBaseAndExtent: (_anchor: Node, first: number, _focus: Node, last: number) => {
      start = first;
      end = last;
      selectedRange = range();
    },
    removeAllRanges: vi.fn(() => {
      start = end;
    }),
  };
  const page = {
    dataset: { pageNumber: '1' },
    getBoundingClientRect: () => ({ left: 0, top: 0, bottom: 500 }),
  };
  const span = {
    firstChild: node,
    getBoundingClientRect: () => rectangle(10, 10 + text.length * 8),
  };
  Reflect.set(node, 'parentElement', span);
  Reflect.set(created.pdfWindow, 'getSelection', () => selection);
  Reflect.set(document, 'createRange', range);
  Reflect.set(document, 'querySelectorAll', (selector: string) =>
    selector === '.page[data-page-number]' ? [page] : selector === '.textLayer span' ? [span] : [],
  );
  Reflect.set(document.documentElement, 'setAttribute', vi.fn());
  Reflect.set(document.documentElement, 'removeAttribute', vi.fn());
  const container = {
    clientHeight: 600,
    scrollHeight: 1000,
    scrollBy: vi.fn(),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  };
  Reflect.set(created.pdfWindow, 'PDFViewerApplication', {
    pdfViewer: {
      _location: { pageNumber: 1, top: 500, left: 0 },
      container,
      currentPageNumber: 1,
      pagesCount: 2,
      _pages: [
        {
          viewport: {
            scale: 1,
            height: 500,
            convertToPdfPoint: (x: number, y: number) => [x, 500 - y],
          },
        },
      ],
    },
  });
  return { selection, node, container };
}

function configureAnnotationGeometry(
  created: ReaderHistoryHarness,
  pageIndices: readonly number[],
  fragmentsPerPage = 1,
  pageCount = 6,
) {
  const text = pageIndices.map((index) => `page ${index + 1} text`).join(' ');
  const fixture = configureAnnotationSelection(created, text, 0, text.length);
  const document = created.pdfWindow.document;
  const pages = Array.from({ length: pageCount }, (_, index) => ({
    dataset: { pageNumber: String(index + 1) },
    getBoundingClientRect: vi.fn(() => ({ left: 20, top: index * 600, bottom: index * 600 + 500 })),
  }));
  const rectangles = pageIndices.flatMap((index) =>
    Array.from({ length: fragmentsPerPage }, (_, fragment) => ({
      left: 30 + fragment * 10,
      right: 38 + fragment * 10,
      top: index * 600 + 20,
      bottom: index * 600 + 40,
      width: 8,
      height: 20,
    })),
  );
  const selected = fixture.selection.getRangeAt();
  Reflect.set(selected, 'getClientRects', () => rectangles);
  const querySelectorAll = document.querySelectorAll.bind(document);
  Reflect.set(document, 'querySelectorAll', (selector: string) =>
    selector === '.page[data-page-number]' ? pages : querySelectorAll(selector),
  );
  const pageViews = pages.map(() => ({
    viewport: {
      height: 500,
      scale: 1,
      convertToPdfPoint: (x: number, y: number) => [x, 500 - y],
    },
  }));
  Reflect.set(created.pdfWindow.PDFViewerApplication!.pdfViewer!, '_pages', pageViews);
  Reflect.set(created.pdfWindow.PDFViewerApplication!.pdfViewer!, '_pageLabels', [
    'i',
    'ii',
    'iii',
    'iv',
    'v',
    'vi',
  ]);
  return { ...fixture, text, pages, pageViews, rectangles };
}

function recordReaderDocumentEvents(document: Document) {
  const listeners = new Map<string, EventListener[]>();
  Reflect.set(document, 'addEventListener', (type: string, listener: EventListener) => {
    listeners.set(type, [...(listeners.get(type) ?? []), listener]);
  });
  Reflect.set(document, 'removeEventListener', (type: string, listener: EventListener) => {
    listeners.set(
      type,
      (listeners.get(type) ?? []).filter((current) => current !== listener),
    );
  });
  return (type: string, event: Event) => {
    for (const listener of listeners.get(type) ?? []) listener(event);
  };
}

describe('isolated Reader Tutor session', () => {
  it('isolates every pair of practice, destructive and cross-surface commands across reattachment', async () => {
    vi.useFakeTimers();
    const palette = vi.fn();
    const tags = vi.fn();
    const created = createUnstartedHistorySession(
      {},
      {},
      DEFAULT_BINDINGS,
      palette,
      {
        'scroll.mode': 'step',
      },
      tags,
    );
    created.session.dispose();
    const { controller, reader } = created;
    const { service } = createReaderRegistryHarness();
    const persistence = configureAnnotationPersistence([created]);
    const reads = vi.spyOn(Reflect.get(globalThis, 'Zotero').Items, 'get');
    const { selection, node } = configureAnnotationSelection(created);
    const emit = recordReaderDocumentEvents(created.readerWindow.document);
    const save = vi.fn<TutorSave>(() => 'LOCAL');
    isolatedTutorReaders.set(reader, save);
    service._readers = [reader];
    const alphabet = ['j', 'dd', 'zy', ':', ' ta', 'vzy', 'vzr'];
    const press = (key: string) => emit('keydown', readerKey(key).event);
    controller.start('zotero-neo@zotero-neo');
    try {
      for (const first of alphabet)
        for (const second of alphabet) {
          const detach = controller.attachTutor(reader, save);
          controller.rescan(created.ownerWindow);
          save.mockClear();
          const colors: string[] = [];
          for (const keys of [first, second]) {
            selection.setBaseAndExtent(node, 0, node, 5);
            for (const key of keys) press(key);
            await settleReaderMicrotasks();
            if (keys === 'vzy') colors.push('#ffd400');
            if (keys === 'vzr') colors.push('#ff6666');
            expect(controller.getSelection()).toBeNull();
          }
          detach();
          service.dispatch('renderToolbar', { reader });
          selection.setBaseAndExtent(node, 0, node, 5);
          for (const key of 'vzy') press(key);
          expect(
            save.mock.calls.map(([draft]) => draft.color),
            `${first}/${second}`,
          ).toEqual(colors);
          expect(persistence.drafts).toEqual([]);
          expect(reads).not.toHaveBeenCalled();
          expect(tags).not.toHaveBeenCalled();
          expect(palette).not.toHaveBeenCalled();
        }
    } finally {
      controller.shutdown();
    }
  });

  it('keeps Tutor prefixes across the ordinary idle deadline and still honors explicit cancellation', () => {
    vi.useFakeTimers();
    const created = createUnstartedHistorySession();
    created.session.dispose();
    const { controller, reader } = created;
    const { selection, node } = configureAnnotationSelection(created);
    const emit = recordReaderDocumentEvents(created.readerWindow.document);
    const press = (key: string) => emit('keydown', readerKey(key).event);
    const save = vi.fn<TutorSave>(() => 'LOCAL');
    isolatedTutorReaders.set(reader, save);
    const detach = controller.attachTutor(reader, save);
    try {
      press('v');
      press('z');
      vi.advanceTimersByTime(KEY_GUIDE_CONFIG.idleTimeoutMs * 2);
      press('Escape');
      press('r');
      expect(save).not.toHaveBeenCalled();
      selection.setBaseAndExtent(node, 0, node, 5);
      press('z');
      vi.advanceTimersByTime(KEY_GUIDE_CONFIG.idleTimeoutMs * 2);
      press('r');
      expect(save).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ text: 'alpha', color: '#ff6666' }),
      );
    } finally {
      detach();
    }
  });

  it('rejects a missing, foreign, or mismatched save capability before attaching Reader input', () => {
    const created = createUnstartedHistorySession();
    created.session.dispose();
    const { controller, reader } = created;
    const emit = recordReaderDocumentEvents(created.readerWindow.document);
    const save = vi.fn<TutorSave>(() => 'PRACTICE');
    expect(() => controller.attachTutor(reader, undefined as unknown as TutorSave)).toThrow(
      'Isolated Tutor Reader required',
    );
    expect(() => controller.attachTutor(reader, save)).toThrow('Isolated Tutor Reader required');
    isolatedTutorReaders.set(reader, save);
    expect(() => controller.attachTutor(reader, () => 'foreign')).toThrow(
      'Isolated Tutor Reader required',
    );
    const key = readerKey('v');
    emit('keydown', key.event);
    expect(key.preventDefault).not.toHaveBeenCalled();
    expect(save).not.toHaveBeenCalled();
  });

  it('starts Flash with the default Tutor key even when ordinary Visual mode is off', async () => {
    const created = createUnstartedHistorySession({}, {}, DEFAULT_BINDINGS, () => {}, {
      'mode.visual.enabled': false,
      bindings: '{"reader-select:a":null,"reader-select:<Enter>":null}',
    });
    created.session.dispose();
    configureAnnotationSelection(created, 'beta', 0, 0);
    const emit = recordReaderDocumentEvents(created.readerWindow.document);
    const save = vi.fn<TutorSave>(() => 'PRACTICE');
    isolatedTutorReaders.set(created.reader, save);
    const detach = created.controller.attachTutor(created.reader, save);
    try {
      emit('keydown', readerKey('v').event);
      const input = pdfOverlayNodes(created).find(
        (node) => node.dataset.zoteroNeoFlashInput === '1',
      );
      if (!input) throw new Error('Expected Tutor Flash query input');
      Reflect.set(input, 'value', 'beta');
      const changed = vi
        .mocked(input.addEventListener)
        .mock.calls.find(([type]) => type === 'input')?.[1];
      if (typeof changed !== 'function') throw new Error('Expected Flash input listener');
      changed({ target: input } as unknown as Event);
      emit('keydown', readerKey('Enter').event);
      const indicator = created.bodyChildren.find(
        (node) => node.id === 'zotero-vim-mode-indicator',
      );
      expect(indicator?.textContent).toContain('Enter: highlight or add a comment');
      emit('keydown', readerKey('Enter').event);
      await settleReaderMicrotasks();
      emit('keydown', readerKey('3').event);
      await settleReaderMicrotasks();
      expect(save).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          text: 'beta',
          position: JSON.stringify({ pageIndex: 0, rects: [[10, 460, 42, 480]] }),
        }),
      );
    } finally {
      detach();
    }
  });

  it('uses native movement, selected geometry, and local comment focus without crossing into ordinary Reader', async () => {
    vi.useFakeTimers();
    const navigationForReader = vi.fn(() => null);
    const openReaderTagPicker = vi.fn();
    const windowCommand = vi.fn();
    const openCommandPalette = vi.fn();
    const created = createUnstartedHistorySession(
      {},
      { navigationForReader, windowCommand },
      DEFAULT_BINDINGS,
      openCommandPalette,
      { 'mode.visual.enabled': false, 'scroll.mode': 'step' },
      openReaderTagPicker,
    );
    created.session.dispose();
    const { controller, reader, preferences } = created;
    const { service } = createReaderRegistryHarness();
    const persistence = configureAnnotationPersistence([created]);
    // A detached Reader stays isolated even if a bogus attachment ID is exposed.
    Reflect.deleteProperty(reader, 'tabID');
    const attachmentReads = vi.spyOn(Reflect.get(globalThis, 'Zotero').Items, 'get');
    const preferenceWrite = vi.spyOn(preferences, 'set');
    const preferenceClear = vi.spyOn(preferences, 'clear');
    const { selection, text, container } = configureAnnotationGeometry(created, [1], 2);
    const native = configureNativeCommentSurface(created, []);
    const trigger = vi.fn();
    Reflect.set(reader._internalReader!, '_annotationManager', {
      _lastSaveTime: 50,
      _unsavedAnnotations: new Map([['PRACTICE', 'private']]),
      _triggerSaving: trigger,
    });
    const save = vi.fn<TutorSave>(() => {
      native.state.annotations.push({ id: 'PRACTICE', type: 'highlight' });
      return 'PRACTICE';
    });
    isolatedTutorReaders.set(reader, save);
    const emit = recordReaderDocumentEvents(created.readerWindow.document);
    const press = (key: string, options?: Parameters<typeof readerKey>[1]) => {
      const command = readerKey(key, options);
      emit('keydown', command.event);
      return command;
    };
    controller.start('zotero-neo@zotero-neo');
    const detach = controller.attachTutor(reader, save);
    try {
      const outsiderAvailable = vi.fn(() => true);
      controller.registerSelectionAction({
        id: 'outsider',
        label: 'Outsider',
        isAvailable: outsiderAvailable,
        run: vi.fn(),
      });
      const onAddAnnotation = vi.fn();
      service.dispatch('renderToolbar', { reader });
      service.dispatch('renderTextSelectionPopup', {
        reader,
        params: {
          onAddAnnotation,
          annotation: { text, position: { pageIndex: 0, rects: [[1, 2, 3, 4]] } },
        },
      });
      // Authoritative ordinary inventory can be empty while the practice window is live.
      controller.rescan(created.ownerWindow);
      const indicator = created.bodyChildren.find(
        (node) => node.id === 'zotero-vim-mode-indicator',
      );
      press('j');
      expect(container.scrollBy).toHaveBeenCalledOnce();
      for (const keys of [[' ', 't', 'a'], [' ', 'p', 's'], [':'], ['m']]) {
        for (const key of keys) expect(press(key).preventDefault).toHaveBeenCalledOnce();
        expect(indicator?.textContent).toBe('This command is unavailable in Neo Tutor.');
      }
      expect(press('o', { ctrl: true }).preventDefault).toHaveBeenCalledOnce();
      expect(indicator?.textContent).toBe('This command is unavailable in Neo Tutor.');

      press('v');
      expect(controller.getSelection()).toBeNull();
      press('a');
      expect(
        pdfOverlayNodes(created).find((node) => node.dataset.zoteroNeoSelectionActions === '1')
          ?.textContent,
      ).toContain('Underline selection');
      expect(outsiderAvailable).not.toHaveBeenCalled();
      press('Escape');
      press('z');
      press('y');
      await settleReaderMicrotasks();
      expect(save).toHaveBeenCalledExactlyOnceWith({
        type: 'highlight',
        color: '#ffd400',
        text,
        position: JSON.stringify({
          pageIndex: 1,
          rects: [
            [10, 460, 18, 480],
            [20, 460, 28, 480],
          ],
        }),
        pageLabel: 'ii',
        sortIndex: '00001|000000|00020',
      });
      expect(selection.removeAllRanges).toHaveBeenCalledOnce();
      expect(onAddAnnotation).not.toHaveBeenCalled();
      expect(persistence.drafts).toEqual([]);
      expect(attachmentReads).not.toHaveBeenCalled();

      native.state.sidebarOpen = true;
      native.state.selectedAnnotationIDs = ['PRACTICE'];
      const input = native.mountInput('PRACTICE', 'sidebar');
      press('i');
      expect(created.readerWindow.document.activeElement).toBe(input);
      expect(press('k', { target: input }).preventDefault).not.toHaveBeenCalled();
      expect(openReaderTagPicker).not.toHaveBeenCalled();
      expect(windowCommand).not.toHaveBeenCalled();
      expect(openCommandPalette).not.toHaveBeenCalled();
      expect(navigationForReader).not.toHaveBeenCalled();
      expect(preferenceWrite).not.toHaveBeenCalled();
      expect(preferenceClear).not.toHaveBeenCalled();

      detach();
      expect(trigger).not.toHaveBeenCalled();
      service.dispatch('renderToolbar', { reader });
      Reflect.set(created.readerWindow.document, 'activeElement', null);
      expect(press('j').preventDefault).not.toHaveBeenCalled();
      expect(container.scrollBy).toHaveBeenCalledOnce();
    } finally {
      detach();
      controller.shutdown();
    }
  });
});

function startSingleReaderSelectionFixture(
  initial: Readonly<Record<string, boolean | number | string>> = {},
) {
  const created = createHistorySession();
  configureAnnotationSelection(created);
  const { service, dependencies } = createReaderRegistryHarness(initial);
  const persistence = configureAnnotationPersistence([created]);
  service._readers = [created.reader];
  Reflect.set(service, 'getByTabID', () => created.reader);
  const controller = new ReaderController(dependencies);
  controller.start('zotero-neo@zotero-neo');
  return { created, service, persistence, controller };
}

describe('Reader annotation creation ownership', () => {
  const nativeParams = {
    annotation: {
      text: 'alpha',
      position: { pageIndex: 1, rects: [[1, 2, 30, 40]] },
      sortIndex: 'native-sort',
      pageLabel: 'ii',
    },
    onAddAnnotation: () => {},
  };

  it.each(
    [
      { span: 'three pages', pageIndices: [0, 1, 2] },
      { span: 'two non-adjacent pages', pageIndices: [0, 2] },
    ].flatMap((fixture) =>
      (['none', 'original', 'full'] as const).map((native) => ({ ...fixture, native })),
    ),
  )(
    'rejects $span with $native native params without changing the selection',
    async ({ pageIndices, native }) => {
      const created = createHistorySession();
      const { selection, text } = configureAnnotationGeometry(created, pageIndices);
      const persistence = configureAnnotationPersistence([created]);
      executeReaderAction(created.session, 'enterVisual', created.pdfWindow);
      if (native !== 'none') {
        created.session.acceptSelectionParams({
          ...nativeParams,
          annotation: { ...nativeParams.annotation, text: native === 'full' ? text : 'page 1' },
        });
      }
      expect(created.session.selectionContext()).toEqual({
        text,
        itemID: 41,
        pageLabel: 'i',
        position: null,
      });
      executeReaderAction(created.session, 'highlightYellow', created.pdfWindow);
      await settleReaderMicrotasks();
      expect(persistence.drafts).toEqual([]);
      expect(persistence.saved).toEqual([]);
      expect(selection.toString()).toBe(text);
      expect(selection.removeAllRanges).not.toHaveBeenCalled();
      expect(created.session.mode).toBe('visual');
      expect(created.indicator.textContent).toContain(
        'Select text on one page or two adjacent pages',
      );
      expect(created.session.selectionContext()).toEqual({
        text,
        itemID: 41,
        pageLabel: 'i',
        position: null,
      });
      created.session.dispose();
    },
  );

  it.each([
    { span: 'one page', pageIndices: [1] },
    { span: 'two adjacent pages', pageIndices: [1, 2] },
  ])('saves every rectangle and the full text for $span', async ({ pageIndices }) => {
    const created = createHistorySession();
    const { selection, text } = configureAnnotationGeometry(created, pageIndices, 2);
    const persistence = configureAnnotationPersistence([created]);
    executeReaderAction(created.session, 'enterVisual', created.pdfWindow);
    const rects = [
      [10, 460, 18, 480],
      [20, 460, 28, 480],
    ];
    const position = JSON.stringify({
      pageIndex: 1,
      rects,
      ...(pageIndices.length === 2 ? { nextPageRects: rects } : {}),
    });
    expect(created.session.selectionContext()).toEqual({
      text,
      itemID: 41,
      pageLabel: 'ii',
      position,
    });
    executeReaderAction(created.session, 'highlightYellow', created.pdfWindow);
    await settleReaderMicrotasks();
    expect(persistence.saved).toMatchObject([
      {
        annotationText: text,
        annotationPosition: position,
        annotationPageLabel: 'ii',
        annotationSortIndex: '00001|000000|00020',
      },
    ]);
    expect(selection.removeAllRanges).toHaveBeenCalledOnce();
    created.session.dispose();
  });

  it('saves only selected text rectangles across pages, not intervening canvas boxes', async () => {
    const created = createHistorySession();
    const fixture = configureAnnotationGeometry(created, [0, 1]);
    const persistence = configureAnnotationPersistence([created]);
    executeReaderAction(created.session, 'enterVisual', created.pdfWindow);
    const first = { nodeType: 3, textContent: 'alpha' };
    const last = { nodeType: 3, textContent: 'beta' };
    const outside = { nodeType: 3, textContent: 'outside' };
    const nodes = [first, last, outside];
    const range = {
      commonAncestorContainer: { nodeType: 1 },
      startContainer: first,
      endContainer: last,
      startOffset: 1,
      endOffset: 3,
      comparePoint: (node: typeof first) => (node === outside ? 1 : 0),
      intersectsNode: (node: typeof first) => node !== outside,
      getClientRects: () => [
        ...fixture.rectangles,
        { left: 20, right: 620, top: 600, bottom: 1100, width: 600, height: 500 },
      ],
    };
    Reflect.set(fixture.selection, 'getRangeAt', () => range);
    Reflect.set(fixture.selection, 'toString', () => 'lpha bet');
    Reflect.set(created.pdfWindow.document, 'createTreeWalker', () => {
      let index = -1;
      return {
        set currentNode(node: typeof first) {
          index = nodes.indexOf(node);
        },
        nextNode: () => nodes[++index] ?? null,
      };
    });
    Reflect.set(created.pdfWindow.document, 'createRange', () => {
      let node = first;
      let start = 0;
      let end = 0;
      return {
        selectNodeContents: (value: typeof first) => {
          node = value;
          // A real Range resets both endpoints, including when reused across pages.
          start = 0;
          end = value.textContent.length;
        },
        setStart: (_node: typeof first, offset: number) => {
          start = offset;
        },
        setEnd: (_node: typeof first, offset: number) => {
          end = offset;
        },
        getClientRects: () => [
          {
            left: 30 + start * 8,
            right: 30 + end * 8,
            top: node === first ? 20 : 620,
            bottom: node === first ? 40 : 640,
            width: (end - start) * 8,
            height: 20,
          },
        ],
      };
    });
    const position = JSON.stringify({
      pageIndex: 0,
      rects: [[18, 460, 50, 480]],
      nextPageRects: [[10, 460, 34, 480]],
    });
    expect(created.session.selectionContext()?.position).toBe(position);
    executeReaderAction(created.session, 'highlightYellow', created.pdfWindow);
    await settleReaderMicrotasks();
    expect(persistence.saved).toMatchObject([
      { annotationText: 'lpha bet', annotationPosition: position },
    ]);
    created.session.dispose();
  });

  it('preserves viewport rotation conversion and three-decimal rounding', async () => {
    const created = createHistorySession();
    const { text, pageViews } = configureAnnotationGeometry(created, [1, 2]);
    for (const pageView of pageViews) {
      pageView.viewport.convertToPdfPoint = (x, y) => [y + 0.12345, 500 - x + 0.67891];
    }
    const persistence = configureAnnotationPersistence([created]);
    executeReaderAction(created.session, 'enterVisual', created.pdfWindow);
    const position = JSON.stringify({
      pageIndex: 1,
      rects: [[20.123, 482.679, 40.123, 490.679]],
      nextPageRects: [[20.123, 482.679, 40.123, 490.679]],
    });
    expect(created.session.selectionContext()?.position).toBe(position);
    executeReaderAction(created.session, 'underlineSelection', created.pdfWindow);
    await settleReaderMicrotasks();
    expect(persistence.saved).toMatchObject([
      { annotationText: text, annotationPosition: position },
    ]);
    created.session.dispose();
  });

  it.each([
    'missing viewport',
    'missing conversion',
    'invalid next page',
    'invalid fragment',
    'unmatched fragment',
  ] as const)('does not partially save when geometry has a %s', async (failure) => {
    const created = createHistorySession();
    const { selection, text, pageViews, rectangles } = configureAnnotationGeometry(
      created,
      [0, 1],
      2,
    );
    const persistence = configureAnnotationPersistence([created]);
    if (failure === 'missing viewport') Reflect.set(pageViews[1]!, 'viewport', undefined);
    else if (failure === 'missing conversion')
      Reflect.set(pageViews[1]!.viewport, 'convertToPdfPoint', undefined);
    else if (failure === 'invalid next page')
      pageViews[1]!.viewport.convertToPdfPoint = () => [Number.NaN, 0];
    else if (failure === 'invalid fragment')
      pageViews[0]!.viewport.convertToPdfPoint = (x, y) =>
        x >= 20 ? [Number.POSITIVE_INFINITY, y] : [x, 500 - y];
    else {
      rectangles[3]!.top = 10_000;
      rectangles[3]!.bottom = 10_020;
    }
    executeReaderAction(created.session, 'enterVisual', created.pdfWindow);
    expect(created.session.selectionContext()).toEqual({
      text,
      itemID: 41,
      pageLabel: 'i',
      position: null,
    });
    executeReaderAction(created.session, 'addNote', created.pdfWindow);
    await settleReaderMicrotasks();
    expect(persistence.drafts).toEqual([]);
    expect(persistence.saved).toEqual([]);
    expect(selection.toString()).toBe(text);
    expect(selection.removeAllRanges).not.toHaveBeenCalled();
    expect(created.session.mode).toBe('visual');
    expect(created.indicator.textContent).toContain(
      'Could not locate all the selected text on the page',
    );
    created.session.dispose();
  });

  it('saves the extended DOM text and PDF position instead of the original native selection', async () => {
    const { created, service, persistence, controller } = startSingleReaderSelectionFixture();
    try {
      controller.rescan(created.ownerWindow);
      service.dispatch('renderTextSelectionPopup', {
        reader: created.reader,
        params: nativeParams,
      });
      for (const key of ['w', 'z', 'y'])
        controller.forwardKey(readerKey(key).event, created.ownerWindow);
      await settleReaderMicrotasks();
      expect(persistence.saved).toMatchObject([
        {
          parentID: 41,
          annotationText: 'alpha beta',
          annotationPosition: JSON.stringify({ pageIndex: 0, rects: [[10, 460, 90, 480]] }),
          annotationPageLabel: '1',
        },
      ]);
    } finally {
      controller.shutdown();
      created.session.dispose();
    }
  });

  it('saves Reader B Flash text and geometry without reusing Reader A native selection', async () => {
    const first = createHistorySession();
    const second = createHistorySession();
    configureAnnotationSelection(first);
    configureAnnotationSelection(second, 'beta', 0, 0);
    const { service, dependencies } = createReaderRegistryHarness();
    const persistence = configureAnnotationPersistence([first, second]);
    service._readers = [first.reader, second.reader];
    Reflect.set(service, 'getByTabID', (tabID: string) =>
      service._readers.find((reader) => reader.tabID === tabID),
    );
    const controller = new ReaderController(dependencies);
    controller.start('zotero-neo@zotero-neo');
    try {
      controller.rescan(first.ownerWindow);
      service.dispatch('renderTextSelectionPopup', { reader: first.reader, params: nativeParams });
      controller.forwardKey(readerKey('v').event, second.ownerWindow);
      const input = pdfOverlayNodes(second).find(
        (node) => node.dataset.zoteroNeoFlashInput === '1',
      );
      if (!input) throw new Error('Expected Flash query input');
      Reflect.set(input, 'value', 'beta');
      const changed = vi
        .mocked(input.addEventListener)
        .mock.calls.find(([type]) => type === 'input')?.[1];
      if (typeof changed !== 'function') throw new Error('Expected Flash input listener');
      changed({ target: input } as unknown as Event);
      for (const key of ['Enter', 'z', 'y'])
        controller.forwardKey(readerKey(key).event, second.ownerWindow);
      await settleReaderMicrotasks();
      expect(persistence.saved).toMatchObject([
        {
          parentID: 42,
          annotationText: 'beta',
          annotationPosition: JSON.stringify({ pageIndex: 0, rects: [[10, 460, 42, 480]] }),
        },
      ]);
    } finally {
      controller.shutdown();
      first.session.dispose();
      second.session.dispose();
    }
  });

  it('retains native geometry only for its exact Reader PDF view', async () => {
    const created = createHistorySession({ _lastViewPrimary: true });
    const secondary = createHistorySession();
    configureAnnotationSelection(secondary, 'secondary selection', 0, 19);
    const persistence = configureAnnotationPersistence([created]);
    Reflect.set(created.reader._internalReader!, '_secondaryView', {
      _iframeWindow: secondary.pdfWindow,
    });
    created.session.acceptSelectionParams(nativeParams);
    Reflect.set(created.reader._internalReader!, '_lastViewPrimary', false);
    executeReaderAction(created.session, 'highlightYellow', secondary.pdfWindow);
    await settleReaderMicrotasks();
    expect(persistence.saved).toMatchObject([
      {
        parentID: 41,
        annotationText: 'secondary selection',
        annotationPosition: JSON.stringify({ pageIndex: 0, rects: [[10, 460, 162, 480]] }),
      },
    ]);
    created.session.dispose();
    secondary.session.dispose();
  });

  it('preserves the exact native text, attachment and geometry when the selection is unchanged', async () => {
    const created = createHistorySession();
    const persistence = configureAnnotationPersistence([created]);
    created.session.acceptSelectionParams(nativeParams);
    executeReaderAction(created.session, 'underlineSelection', created.pdfWindow);
    await settleReaderMicrotasks();
    expect(persistence.saved).toMatchObject([
      {
        parentID: 41,
        libraryID: 1,
        annotationType: 'underline',
        annotationText: 'alpha',
        annotationPosition: JSON.stringify(nativeParams.annotation.position),
        annotationSortIndex: 'native-sort',
        annotationPageLabel: 'ii',
      },
    ]);
    created.session.dispose();
  });

  it.each(['echo', 'move', 'reverse', 'replace', 'silent replacement', 'return'] as const)(
    'keeps comment focus only for the admitted selection across %s',
    async (change) => {
      vi.useFakeTimers();
      const saving = Promise.withResolvers<void>();
      const created = createUnstartedHistorySession({ _lastViewPrimary: true });
      const events = new EventTarget();
      const { document } = created.pdfWindow;
      Reflect.set(document, 'addEventListener', events.addEventListener.bind(events));
      Reflect.set(document, 'removeEventListener', events.removeEventListener.bind(events));
      created.session.start();
      const native = configureNativeCommentSurface(created, [
        { id: 'CREATED-1', type: 'highlight' },
      ]);
      const editor = native.mountInput('CREATED-1');
      const { selection, node } = configureAnnotationSelection(created, 'alpha alpha');
      const persistence = configureAnnotationPersistence([created], () => saving.promise);
      const notify = () => events.dispatchEvent(new Event('selectionchange'));
      executeReaderAction(created.session, 'enterVisual', created.pdfWindow);
      executeReaderAction(created.session, 'addNote', created.pdfWindow);
      const original = selection.getRangeAt();
      if (change === 'replace' || change === 'silent replacement')
        selection.setBaseAndExtent(node, 0, node, 5);
      if (change === 'move' || change === 'reverse' || change === 'return') {
        // Also exercise mutation of the same live Range, not just a new object.
        Reflect.set(selection, 'getRangeAt', () => original);
        if (change === 'reverse') selection.setBaseAndExtent(node, 5, node, 0);
        else selection.setBaseAndExtent(node, 6, node, 11);
      }
      if (change !== 'silent replacement') {
        notify();
        if (change === 'return') selection.setBaseAndExtent(node, 0, node, 5);
        notify();
      }
      saving.resolve();
      await settleReaderMicrotasks();
      vi.advanceTimersByTime(100);
      expect(persistence.saved).toMatchObject([{ parentID: 41, annotationText: 'alpha' }]);
      if (change === 'echo') {
        expect(document.activeElement).toBe(editor);
        expect(editor.focus).toHaveBeenCalledOnce();
        expect(selection.isCollapsed).toBe(true);
        expect(created.session.mode).toBe('normal');
      } else {
        expect(native.select).not.toHaveBeenCalled();
        expect(editor.focus).not.toHaveBeenCalled();
        expect(selection.toString()).toBe('alpha');
        expect(created.session.mode).toBe('visual');
      }
      created.session.dispose();
    },
  );

  it.each(['highlightYellow', 'addNote'] as const)(
    'persists pending %s without clearing or resetting a newer selection',
    async (action) => {
      vi.useFakeTimers();
      const saving = Promise.withResolvers<void>();
      const created = createHistorySession({ _lastViewPrimary: true });
      const native = configureNativeCommentSurface(created, [
        { id: 'CREATED-1', type: 'highlight' },
      ]);
      const { selection, node } = configureAnnotationSelection(created);
      const persistence = configureAnnotationPersistence([created], () => saving.promise);
      executeReaderAction(created.session, 'enterVisual', created.pdfWindow);
      executeReaderAction(created.session, action, created.pdfWindow);
      selection.setBaseAndExtent(node, 6, node, 10);
      created.session.acceptSelectionParams({
        annotation: {
          text: 'beta',
          position: { pageIndex: 0, rects: [[58, 460, 90, 480]] },
        },
      });
      created.session.focusAndHandle(readerKey('z').event);
      const focusCount = vi.mocked(created.pdfWindow.focus).mock.calls.length;
      saving.resolve();
      await settleReaderMicrotasks();
      vi.advanceTimersByTime(150);
      expect(persistence.saved).toMatchObject([
        {
          parentID: 41,
          annotationText: 'alpha',
          annotationPosition: JSON.stringify({ pageIndex: 0, rects: [[10, 460, 50, 480]] }),
        },
      ]);
      expect(selection.toString()).toBe('beta');
      expect(selection.removeAllRanges).not.toHaveBeenCalled();
      expect(created.session.mode).toBe('visual');
      expect(created.session.input.keyBuffer).toEqual(['z']);
      expect(created.session.state.nativeSelection?.params.annotation.text).toBe('beta');
      expect(native.select).not.toHaveBeenCalled();
      expect(native.open).not.toHaveBeenCalled();
      expect(created.pdfWindow.focus).toHaveBeenCalledTimes(focusCount);
      created.session.dispose();
    },
  );

  it.each(['pane change', 'deactivation'] as const)(
    'persists admitted Add note without opening or refocusing a comment after %s',
    async (change) => {
      vi.useFakeTimers();
      const saving = Promise.withResolvers<void>();
      const created = createHistorySession({ _lastViewPrimary: true });
      const native = configureNativeCommentSurface(created, [
        { id: 'CREATED-1', type: 'highlight' },
      ]);
      const secondary = createHistorySession();
      const { selection } = configureAnnotationSelection(created);
      const persistence = configureAnnotationPersistence([created], () => saving.promise);
      Reflect.set(created.reader._internalReader!, '_secondaryView', {
        _iframeWindow: secondary.pdfWindow,
      });
      executeReaderAction(created.session, 'enterVisual', created.pdfWindow);
      executeReaderAction(created.session, 'addNote', created.pdfWindow);
      if (change === 'pane change')
        Reflect.set(created.reader._internalReader!, '_lastViewPrimary', false);
      else created.session.deactivateInteraction();
      saving.resolve();
      await settleReaderMicrotasks();
      vi.advanceTimersByTime(150);
      expect(persistence.saved).toMatchObject([
        {
          parentID: 41,
          annotationText: 'alpha',
          annotationPosition: JSON.stringify({ pageIndex: 0, rects: [[10, 460, 50, 480]] }),
        },
      ]);
      expect(selection.toString()).toBe('alpha');
      expect(selection.removeAllRanges).not.toHaveBeenCalled();
      expect(created.session.mode).toBe(change === 'pane change' ? 'visual' : 'normal');
      expect(native.select).not.toHaveBeenCalled();
      expect(native.open).not.toHaveBeenCalled();
      expect(created.pdfWindow.focus).not.toHaveBeenCalled();
      expect(secondary.pdfWindow.focus).not.toHaveBeenCalled();
      created.session.dispose();
      secondary.session.dispose();
    },
  );

  it.each(['i', 'za', 'panel', 'panel click'] as const)(
    'creates through Select %s and focuses only that native comment after publication',
    async (command) => {
      vi.useFakeTimers();
      const saving = Promise.withResolvers<void>();
      const created = createHistorySession();
      const native = configureNativeCommentSurface(created, [{ id: 'OTHER', type: 'highlight' }]);
      const other = native.mountInput('OTHER');
      const persistence = configureAnnotationPersistence([created], () => saving.promise);
      configureAnnotationSelection(created);
      created.session.acceptSelectionParams(nativeParams);
      const keys =
        command === 'panel click' ? ['a'] : command === 'panel' ? ['a', '2'] : [...command];
      for (const key of keys) {
        created.session.focusAndHandle(readerKey(key).event);
        await settleReaderMicrotasks();
      }
      if (command === 'panel click') {
        const menu = created.bodyChildren.find(
          (node) => node.dataset.zoteroNeoSelectionActions === '1',
        );
        if (!menu) throw new Error('Expected the selection actions menu');
        const index = menu.textContent?.split('\n').indexOf('Highlight and add a comment') ?? -1;
        selectionMenuDispatch.get(menu)?.({ type: 'activate', index });
      }
      expect(
        created.bodyChildren.some((node) => node.dataset.zoteroNeoSelectionActions === '1'),
      ).toBe(false);
      native.state.selectedAnnotationIDs = ['OTHER'];
      saving.resolve();
      await settleReaderMicrotasks();
      expect(native.select).not.toHaveBeenCalled();
      expect(persistence.saved).toMatchObject([
        { key: 'CREATED-1', parentID: 41, annotationText: 'alpha', annotationComment: '' },
      ]);

      native.state.annotations = [
        ...native.state.annotations,
        { id: 'CREATED-1', type: 'highlight' },
      ];
      vi.advanceTimersByTime(75);
      expect(native.select).toHaveBeenCalledExactlyOnceWith(['CREATED-1']);
      expect(native.open).toHaveBeenCalledOnce();
      expect(other.focus).not.toHaveBeenCalled();
      const input = native.mountInput('CREATED-1');
      vi.advanceTimersByTime(25);
      expect(created.readerWindow.document.activeElement).toBe(input);
      expect(input.focus).toHaveBeenCalledOnce();
      expect(persistence.drafts[0]?.save).toHaveBeenCalledOnce();
      expect(created.session.mode).toBe('normal');
      created.session.dispose();
    },
  );

  it('keeps the DOM selection and Select mode when native annotation save fails', async () => {
    const created = createHistorySession();
    const { selection } = configureAnnotationSelection(created);
    const persistence = configureAnnotationPersistence([created], async () => {
      throw new Error('native save rejected');
    });
    executeReaderAction(created.session, 'enterVisual', created.pdfWindow);
    executeReaderAction(created.session, 'highlightYellow', created.pdfWindow);
    await settleReaderMicrotasks();
    expect(persistence.saved).toEqual([]);
    expect(selection.toString()).toBe('alpha');
    expect(selection.removeAllRanges).not.toHaveBeenCalled();
    expect(created.session.mode).toBe('visual');
    expect(created.indicator.textContent).toBe('Could not create the annotation');
    created.session.dispose();
  });

  it.each([false, 0, 103, true, '100', null])(
    'keeps Select after an invalid creation receipt %j',
    async (receipt) => {
      const created = createHistorySession();
      const { selection } = configureAnnotationSelection(created);
      const persistence = configureAnnotationPersistence([created], async () => receipt);
      executeReaderAction(created.session, 'enterVisual', created.pdfWindow);
      executeReaderAction(created.session, 'addNote', created.pdfWindow);
      await settleReaderMicrotasks();
      expect(persistence.drafts[0]?.save).toHaveBeenCalledOnce();
      expect(persistence.saved).toEqual([]);
      expect(selection.toString()).toBe('alpha');
      expect(selection.removeAllRanges).not.toHaveBeenCalled();
      expect(created.session.mode).toBe('visual');
      expect(created.indicator.textContent).toBe('Could not create the annotation');
      created.session.dispose();
    },
  );

  it('never combines old geometry with new text after a reentrant layout read', async () => {
    const created = createHistorySession();
    const { selection, node } = configureAnnotationSelection(created);
    const persistence = configureAnnotationPersistence([created]);
    executeReaderAction(created.session, 'enterVisual', created.pdfWindow);
    const range = selection.getRangeAt();
    const original = range.getClientRects;
    range.getClientRects = () => {
      const boxes = original();
      selection.setBaseAndExtent(node, 6, node, 10);
      return boxes;
    };
    executeReaderAction(created.session, 'highlightYellow', created.pdfWindow);
    await settleReaderMicrotasks();
    expect(persistence.drafts).toEqual([]);
    expect(selection.toString()).toBe('beta');
    expect(created.session.mode).toBe('visual');
    created.session.dispose();
  });
});

describe('Reader native geometry view recreation', () => {
  it('does not transfer cached native geometry when a view object receives a new iframe', async () => {
    const created = createHistorySession();
    const replacement = createHistorySession();
    configureAnnotationSelection(replacement, 'replacement text', 0, 16);
    const persistence = configureAnnotationPersistence([created]);
    created.session.acceptSelectionParams({
      annotation: {
        text: 'retired text',
        position: { pageIndex: 1, rects: [[1, 2, 30, 40]] },
      },
    });
    Reflect.set(
      created.reader._internalReader!._primaryView!,
      '_iframeWindow',
      replacement.pdfWindow,
    );
    executeReaderAction(created.session, 'highlightYellow', replacement.pdfWindow);
    await settleReaderMicrotasks();
    expect(persistence.saved).toMatchObject([
      {
        parentID: 41,
        annotationText: 'replacement text',
        annotationPosition: JSON.stringify({ pageIndex: 0, rects: [[10, 460, 138, 480]] }),
      },
    ]);
    created.session.dispose();
    replacement.session.dispose();
  });
});

describe('Reader native Find Enter ownership', () => {
  it.each([
    { name: 'composing Enter', isComposing: true, keyCode: 0 },
    { name: 'Enter keyCode 229', isComposing: false, keyCode: 229 },
    { name: 'committed Enter', isComposing: false, keyCode: 13 },
  ])('defers $name to native input and hands off only committed Enter', (options) => {
    vi.useFakeTimers();
    const created = createUnstartedHistorySession({ _lastViewPrimary: true });
    const emit = recordReaderDocumentEvents(created.readerWindow.document);
    const input = {
      tagName: 'INPUT',
      localName: 'input',
      isConnected: true,
      closest: (selector: string) => (selector === '.find-popup' ? {} : null),
      blur: vi.fn(),
    };
    Reflect.set(created.readerWindow.document, 'activeElement', input);
    created.session.start();
    const key = readerKey('Enter', { ...options, target: input as unknown as EventTarget });
    emit('keydown', key.event);
    vi.advanceTimersByTime(150);
    const committed = options.name === 'committed Enter';
    expect(input.blur).toHaveBeenCalledTimes(committed ? 1 : 0);
    expect(created.pdfWindow.focus).toHaveBeenCalledTimes(committed ? 1 : 0);
    expect(key.preventDefault).not.toHaveBeenCalled();
    expect(key.stopImmediatePropagation).not.toHaveBeenCalled();
    created.session.dispose();
  });

  it.each(['another input', 'another pane', 'deactivation', 'view replacement'] as const)(
    'does not blur Find or refocus a PDF when committed Enter is followed by %s',
    (change) => {
      vi.useFakeTimers();
      const created = createUnstartedHistorySession({ _lastViewPrimary: true });
      const secondary = createHistorySession();
      const emit = recordReaderDocumentEvents(created.readerWindow.document);
      const input = {
        tagName: 'INPUT',
        localName: 'input',
        isConnected: true,
        closest: () => ({}),
        blur: vi.fn(),
      };
      Reflect.set(created.readerWindow.document, 'activeElement', input);
      Reflect.set(created.reader._internalReader!, '_secondaryView', {
        _iframeWindow: secondary.pdfWindow,
      });
      created.session.start();
      emit('keydown', readerKey('Enter', { target: input as unknown as EventTarget }).event);
      if (change === 'another input') {
        Reflect.set(created.readerWindow.document, 'activeElement', {
          tagName: 'INPUT',
          localName: 'input',
        });
      } else if (change === 'another pane') {
        Reflect.set(created.reader._internalReader!, '_lastViewPrimary', false);
      } else if (change === 'view replacement') {
        Reflect.set(created.reader._internalReader!, '_primaryView', {
          _iframeWindow: created.pdfWindow,
        });
      } else created.session.deactivateInteraction();
      vi.advanceTimersByTime(150);
      expect(input.blur).not.toHaveBeenCalled();
      expect(created.pdfWindow.focus).not.toHaveBeenCalled();
      expect(secondary.pdfWindow.focus).not.toHaveBeenCalled();
      created.session.dispose();
      secondary.session.dispose();
    },
  );

  it('does not reclaim PDF focus when Find blur transfers ownership to another pane', () => {
    vi.useFakeTimers();
    const created = createUnstartedHistorySession({ _lastViewPrimary: true });
    const secondary = createHistorySession();
    const emit = recordReaderDocumentEvents(created.readerWindow.document);
    Reflect.set(created.reader._internalReader!, '_secondaryView', {
      _iframeWindow: secondary.pdfWindow,
    });
    const input = {
      tagName: 'INPUT',
      localName: 'input',
      isConnected: true,
      closest: () => ({}),
      blur: vi.fn(() => {
        Reflect.set(created.reader._internalReader!, '_lastViewPrimary', false);
        secondary.pdfWindow.focus();
      }),
    };
    Reflect.set(created.readerWindow.document, 'activeElement', input);
    created.session.start();
    emit('keydown', readerKey('Enter', { target: input as unknown as EventTarget }).event);
    vi.advanceTimersByTime(150);
    expect(input.blur).toHaveBeenCalledOnce();
    expect(created.pdfWindow.focus).not.toHaveBeenCalled();
    expect(secondary.pdfWindow.focus).toHaveBeenCalledOnce();
    created.session.dispose();
    secondary.session.dispose();
  });
});

describe('Reader per-view owner retirement', () => {
  it('does not retry an unadmitted jump on a same-window replacement', () => {
    const navigate = vi.fn();
    const created = createHistorySession({ navigate });
    const { reader, session, pdfWindow } = created;
    const internal = reader._internalReader!;
    const next = { _iframeWindow: pdfWindow, navigateToNextPage: vi.fn() };
    Object.defineProperty(internal._primaryView!, 'navigateToNextPage', {
      configurable: true,
      get() {
        Reflect.set(internal, '_primaryView', next);
        return next.navigateToNextPage;
      },
    });
    const jump = () => {
      session.focusAndHandle(readerKey('2').event);
      session.focusAndHandle(readerKey('G').event);
    };
    try {
      jump();
      expect(navigate).not.toHaveBeenCalled();
      created.intervalTasks[0]!();
      jump();
      expect(navigate).toHaveBeenCalledExactlyOnceWith({ pageIndex: 1 });
    } finally {
      session.dispose();
    }
  });

  it.each(['attachment', 'view'] as const)(
    'stops a counted page command if its %s changes during the first step',
    (change) => {
      const step = vi.fn();
      const created = createHistorySession({ navigateToNextPage: step });
      const { reader, session, pdfWindow } = created;
      const internal = reader._internalReader!;
      Reflect.set(internal._primaryView!, 'navigateToNextPage', step);
      Reflect.set(reader, 'itemID', 41);
      step.mockImplementationOnce(() => {
        if (change === 'attachment') Reflect.set(reader, 'itemID', 42);
        else
          Reflect.set(internal, '_primaryView', {
            _iframeWindow: pdfWindow,
            navigateToNextPage: step,
          });
      });
      try {
        session.focusAndHandle(readerKey('3').event);
        session.focusAndHandle(readerKey('l').event);
        expect(step).toHaveBeenCalledOnce();
        created.intervalTasks[0]!();
        session.focusAndHandle(readerKey('l').event);
        expect(step).toHaveBeenCalledTimes(2);
      } finally {
        session.dispose();
      }
    },
  );

  it('retires later view resources and pending navigation after the first selection cleanup error', async () => {
    const history = navigationHistoryPort();
    const execute = vi.spyOn(history.port, 'execute');
    const pending = Promise.withResolvers<void>();
    const created = createUnstartedHistorySession({}, { navigationForReader: () => history.port });
    attachNativeReaderHistory(created);
    configureAnnotationPersistence([created]);
    const { selection } = configureAnnotationSelection(created);
    const view = created.reader._internalReader!._primaryView!;
    const nativeNavigate = vi.fn(() => pending.promise);
    Reflect.set(view, 'navigate', nativeNavigate);
    Reflect.set(view, 'navigateToNextPage', vi.fn());
    Reflect.set(
      created.reader._internalReader!,
      'navigate',
      (location: { readonly pageIndex: number }) => view.navigate?.(location),
    );
    const media = { matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() };
    Reflect.set(created.readerWindow, 'matchMedia', () => media);
    created.session.start();
    executeReaderAction(created.session, 'firstPage', created.pdfWindow);
    expect(nativeNavigate).toHaveBeenCalledOnce();
    const navigation = execute.mock.results[0]?.value;
    if (!navigation || !('then' in navigation.result))
      throw new Error('Expected pending native navigation');
    executeReaderAction(created.session, 'enterVisual', created.pdfWindow);
    executeReaderAction(created.session, 'openSelectionActions', created.pdfWindow);
    const overlay = created.bodyChildren.find(
      (node) => node.dataset.zoteroNeoSelectionActions === '1',
    );
    if (!overlay) throw new Error('Expected view-owned Selection Actions');
    const original = new TypeError('selection marker removal failed');
    vi.mocked(created.pdfWindow.document.documentElement.removeAttribute).mockImplementationOnce(
      () => {
        throw original;
      },
    );
    Reflect.set(created.reader._internalReader!, '_primaryView', undefined);
    let failure: unknown;
    try {
      created.intervalTasks[0]?.();
    } catch (error) {
      failure = error;
    }
    expect(failure).toBe(original);
    await settleReaderMicrotasks();
    expect(created.bodyChildren).not.toContain(overlay);
    expect(media.removeEventListener).toHaveBeenCalledOnce();
    expect(view.navigate).toBe(nativeNavigate);
    await expect(navigation.result).resolves.toEqual({ kind: 'stale', recorded: false });
    expect(selection.toString()).toBe('alpha');
    pending.resolve();
    await settleReaderMicrotasks();
    expect(history.history.locations).toEqual([]);
    created.session.dispose();
  });
});

function navigationHistoryPort() {
  const history = new NavigationHistoryState();
  const intents: NavigationIntent[] = [];
  const coordinator = new NavigationCoordinator(history, {
    capture: (operation) => operation.capture?.() ?? null,
    isCurrent: () => true,
    onError: vi.fn(),
    onTraversalCommitted: vi.fn(),
  });
  const port: NavigationPort = {
    execute: (intent, operation) => {
      intents.push(intent);
      return coordinator.execute(intent, operation);
    },
    observeNativeHard: (receipt) => coordinator.observeNativeHard(receipt),
  };
  return { history, intents, port };
}

interface ReaderHistoryHarness {
  readonly reader: ReaderRuntime;
  readonly pdfWindow: PdfWindow;
  readonly ownerWindow: _ZoteroTypes.MainWindow;
}

interface ReaderDocumentKeydownHarness extends ReaderHistoryHarness {
  readonly readerWindow: Window;
  readonly session: ReaderSession;
}

function attachNativeReaderHistory(created: ReaderHistoryHarness) {
  const view = created.reader._internalReader?._primaryView;
  if (!view) throw new Error('Expected a primary Reader view');
  const container = {
    clientHeight: 100,
    scrollHeight: 2_000,
    scrollTop: 500,
    scrollBy: (_x: number, y: number) => {
      container.scrollTop += y;
    },
    scrollTo: (left: number | ScrollToOptions, top?: number) => {
      container.scrollTop = typeof left === 'number' ? (top ?? 0) : (left.top ?? 0);
    },
  };
  const page = { offsetTop: 0, offsetHeight: 1_000 };
  const viewer = {
    currentPageNumber: 1,
    _location: { pageNumber: 1, top: 500, left: 0 },
    container,
    update: vi.fn(() => {
      viewer._location = {
        pageNumber: viewer.currentPageNumber,
        top: container.scrollTop,
        left: 0,
      };
    }),
  };
  const nativeLocation = (pageIndex: number, top: number): ReaderPdfHistoryLocationRuntime => ({
    dest: [pageIndex, { name: 'XYZ' }, 0, top, null],
  });
  const nativeHistory: {
    _currentLocation: ReaderPdfHistoryLocationRuntime;
    save: (location: ReaderPdfHistoryLocationRuntime, transient?: boolean) => unknown;
  } = {
    _currentLocation: nativeLocation(0, 500),
    save: vi.fn((location) => {
      nativeHistory._currentLocation = location;
      return 'native-save';
    }),
  };
  Reflect.set(view, '_history', nativeHistory);
  Reflect.set(view, '_pushHistoryPoint', () => {
    const position = viewer._location;
    return nativeHistory.save(nativeLocation(position.pageNumber - 1, position.top), false);
  });
  Reflect.set(created.pdfWindow, 'PDFViewerApplication', { pdfViewer: viewer });
  const querySelector = created.pdfWindow.document.querySelector.bind(created.pdfWindow.document);
  Reflect.set(created.pdfWindow.document, 'querySelector', (selector: string) =>
    selector.startsWith('.page[') ? page : querySelector(selector),
  );
  Reflect.set(created.reader, 'itemID', 42);
  const attachment = { id: 42, libraryID: 1, isAttachment: () => true };
  Reflect.set(globalThis, 'Zotero', {
    Items: { get: (id: number) => (id === 42 ? attachment : false) },
  });
  return { container, nativeHistory, nativeLocation, viewer, view };
}
async function settleReaderMicrotasks(): Promise<void> {
  for (let cycle = 0; cycle < 8; cycle += 1) await Promise.resolve();
}

function readerKey(
  key: string,
  options: {
    readonly ctrl?: boolean;
    readonly target?: EventTarget | null;
    readonly isComposing?: boolean;
    readonly keyCode?: number;
  } = {},
) {
  const preventDefault = vi.fn();
  const stopImmediatePropagation = vi.fn();
  return {
    event: {
      type: 'keydown',
      key,
      ctrlKey: options.ctrl ?? false,
      isComposing: options.isComposing ?? false,
      keyCode: options.keyCode ?? 0,
      metaKey: false,
      altKey: false,
      target: options.target ?? null,
      preventDefault,
      stopImmediatePropagation,
      stopPropagation: vi.fn(),
    } as unknown as KeyboardEvent,
    preventDefault,
    stopImmediatePropagation,
    stopPropagation: vi.fn(),
  };
}

function controlKey(key: string, target: EventTarget | null = null) {
  return readerKey(key, { ctrl: true, target });
}

type SmoothMode = 'step' | 'follow' | 'trapezoid';
const smoothPreferences = (
  mode: SmoothMode,
): Readonly<Record<string, boolean | number | string>> => ({
  'scroll.mode': mode,
  'smoothScroll.followSpeed': 1200,
  'smoothScroll.initialSpeed': 900,
  'smoothScroll.maxSpeed': 2400,
  'smoothScroll.acceleration': 1000,
  'smoothScroll.deceleration': 500,
  'smoothScroll.stopOnRelease': false,
});

function smoothSession(
  mode: SmoothMode,
  internal: InternalReaderRuntime = {},
  bindings: BindingMap = DEFAULT_BINDINGS,
  mainOperations: Partial<ReaderMainOperations> = {},
) {
  const created = createHistorySession(
    internal,
    mainOperations,
    bindings,
    () => {},
    smoothPreferences(mode),
  );
  const container = { scrollBy: vi.fn() } as unknown as HTMLElement;
  Reflect.set(created.pdfWindow, 'PDFViewerApplication', { pdfViewer: { container } });
  return { ...created, container };
}

type SmoothTestSession = {
  readonly session: ReaderSession;
  readonly pdfWindow: PdfWindow;
  readonly animationFrameTasks: (() => void)[];
};

function releaseSmoothHold(created: SmoothTestSession, key: string) {
  const event = readerKey(key);
  const session = created.session as unknown as {
    handleKeyUp(event: KeyboardEvent): void;
  };
  session.handleKeyUp.call(created.session, event.event);
  return event;
}

function runSmoothFrame(created: SmoothTestSession, timestamp: number): void {
  const frame = created.animationFrameTasks.shift() as ((timestamp: number) => void) | undefined;
  frame?.(timestamp);
}

type ActionExecutorSession = {
  executeAction: (action: string, count: number, window: PdfWindow) => void;
};

function executeReaderAction(session: ReaderSession, action: string, pdfWindow: PdfWindow): void {
  const executable = session as unknown as ActionExecutorSession;
  executable.executeAction(action, 1, pdfWindow);
}
function linkPosition(rect: readonly number[], pageIndex = 0): ReaderLinkPosition {
  return { pageIndex, rects: [rect] };
}

function internalLink(
  rect: readonly number[],
  destinationPage = 1,
): Extract<ReaderLinkOverlay, { readonly type: 'internal-link' }> {
  return {
    type: 'internal-link',
    position: linkPosition(rect),
    destinationPosition: linkPosition([0, 0, 0, 0], destinationPage),
  };
}

function citationLink(
  rect: readonly number[],
  destinationPage = 1,
  destinationRect: readonly number[] = [0, 0, 0, 0],
): Extract<ReaderLinkOverlay, { readonly type: 'citation' }> {
  return {
    type: 'citation',
    position: linkPosition(rect),
    references: [{ position: linkPosition(destinationRect, destinationPage) }],
  };
}
function externalLink(
  rect: readonly number[],
  url: string,
): Extract<ReaderLinkOverlay, { readonly type: 'external-link' }> {
  return {
    type: 'external-link',
    position: linkPosition(rect),
    url,
  };
}

function configureLinkView(
  created: ReturnType<typeof createHistorySession>,
  overlays: readonly unknown[],
) {
  const view = created.reader._internalReader?._primaryView;
  if (!view) throw new Error('Expected a primary reader view');
  const navigate = vi.fn();
  const openLink = vi.fn();
  Reflect.set(view, '_pdfPages', { 0: { overlays } });
  Reflect.set(view, 'getClientRectForPopup', (position: ReaderLinkPosition) => position.rects[0]);
  Reflect.set(view, 'navigate', navigate);
  Reflect.set(view, '_onOpenLink', openLink);
  return { view, navigate, openLink };
}

function linkHintElements(created: ReturnType<typeof createHistorySession>): HTMLElement[] {
  return pdfOverlayNodes(created).filter((node) => node.dataset.zoteroNeoLinkHint === '1');
}

function linkHintRoot(created: { bodyChildren: readonly HTMLElement[] }): HTMLElement {
  return created.bodyChildren.find((node) =>
    Array.from(node.children).some(
      (child) => (child as HTMLElement).dataset.zoteroNeoLinkHint === '1',
    ),
  )!;
}

function destinationCueElement(
  created: ReturnType<typeof createHistorySession>,
): HTMLElement | null {
  return created.bodyChildren.find((node) => node.dataset.zoteroNeoDestinationCue === '1') ?? null;
}

describe('Reader extension slots', () => {
  it('arbitrates only native pointer internal links and retires each exact presentation', () => {
    const created = createUnstartedHistorySession();
    const { service, dependencies } = createReaderRegistryHarness();
    const controller = new ReaderController(dependencies);
    const { reader, pdfWindow, ownerWindow } = created;
    const position = linkPosition([4, 8, 4, 8], 2);
    const link = internalLink([3, 7, 5, 9]);
    let nativeLink: ReaderLinkOverlay = link;
    let seenContext: unknown;
    const nativeLookup = (_position: ReaderLinkPosition | null) => nativeLink;
    const tool = { type: 'pointer' };
    const primary = { _iframeWindow: pdfWindow, _tool: tool, _getSelectableOverlay: nativeLookup };
    Reflect.set(reader, '_instanceID', 'reader-overlay-slot');
    Reflect.set(reader._internalReader!, '_primaryView', primary);
    service._readers = [reader];
    const calls: string[] = [];
    controller.start('neo');
    try {
      controller.rescan(ownerWindow);
      const low = controller.registerOverlayOwner({
        id: 'demo.low',
        priority: 1,
        owns: ({ x }) => {
          calls.push('low');
          return x === 4;
        },
      });
      const wrapper = primary._getSelectableOverlay;
      const z = controller.registerOverlayOwner({
        id: 'demo.z',
        priority: 10,
        owns: () => {
          calls.push('z');
          return false;
        },
      });
      const a = controller.registerOverlayOwner({
        id: 'demo.a',
        priority: 10,
        owns: (context) => {
          calls.push('a');
          seenContext = context;
          return true;
        },
      });
      const failed = controller.registerOverlayOwner({
        id: 'demo.failed',
        priority: 20,
        owns: () => {
          calls.push('failed');
          throw new Error('broken owner');
        },
      });
      expect(primary._getSelectableOverlay).toBe(wrapper);
      expect(primary._getSelectableOverlay(position)).toBeUndefined();
      expect(calls.splice(0)).toEqual(['failed', 'a']);
      expect(seenContext).toEqual({ reader, window: pdfWindow, pageIndex: 2, x: 4, y: 8 });
      failed();
      a();
      expect(primary._getSelectableOverlay(position)).toBeUndefined();
      expect(calls.splice(0)).toEqual(['z', 'low']);
      z();
      const untouched = externalLink([3, 7, 5, 9], 'https://example.org');
      nativeLink = untouched;
      expect(primary._getSelectableOverlay(position)).toBe(untouched);
      const citation = citationLink([3, 7, 5, 9]);
      nativeLink = citation;
      expect(primary._getSelectableOverlay(position)).toBe(citation);
      nativeLink = link;
      tool.type = 'highlight';
      expect(primary._getSelectableOverlay(position)).toBe(link);
      tool.type = 'pointer';
      expect(primary._getSelectableOverlay(null)).toBe(link);
      expect(calls).toEqual([]);
      expect(primary._getSelectableOverlay(linkPosition([6, 8, 6, 8]))).toBe(link);

      const replacement = { ...primary, _getSelectableOverlay: nativeLookup };
      Reflect.set(reader._internalReader!, '_primaryView', replacement);
      expect(primary._getSelectableOverlay(position)).toBe(link);
      created.intervalTasks[0]!();
      expect(primary._getSelectableOverlay).toBe(nativeLookup);
      expect(replacement._getSelectableOverlay(position)).toBeUndefined();
      low();
      expect(replacement._getSelectableOverlay).toBe(nativeLookup);
    } finally {
      controller.shutdown();
      created.session.dispose();
    }
  });

  it('shares one wrapper with the figure workbench and restores inherited native lookup', () => {
    const broker = new ReaderOverlayBroker({ debug: () => {}, diagnostic: () => {} });
    const { reader, pdfWindow, session } = createUnstartedHistorySession();
    const link = internalLink([3, 7, 5, 9]);
    const position = linkPosition([4, 8, 4, 8]);
    class NativePdfView {
      readonly _tool = { type: 'pointer' };
      readonly _iframeWindow = pdfWindow;
      _getSelectableOverlay(_position: ReaderLinkPosition | null): ReaderLinkOverlay {
        return link;
      }
    }
    const view = new NativePdfView();
    const retire = leaseReaderPresentation(pdfWindow, view, () => true);
    const presentation = broker.attach(reader, pdfWindow, () => true);
    try {
      const figures = vi.fn(() => true);
      const releaseFigures = presentation.registerFigures(figures);
      const wrapper = view._getSelectableOverlay;
      const external = vi.fn(() => true);
      const unregister = broker.register({ id: 'refs.link', priority: 5, owns: external });
      expect(view._getSelectableOverlay).toBe(wrapper);
      expect(view._getSelectableOverlay(position)).toBeUndefined();
      expect(external).toHaveBeenCalledOnce();
      expect(figures).not.toHaveBeenCalled();
      unregister();
      expect(view._getSelectableOverlay).toBe(wrapper);
      expect(view._getSelectableOverlay(position)).toBeUndefined();
      expect(figures).toHaveBeenCalledWith(0, 4, 8);
      releaseFigures();
      expect(Object.hasOwn(view, '_getSelectableOverlay')).toBe(false);
      expect(view._getSelectableOverlay(position)).toBe(link);
    } finally {
      presentation.dispose();
      retire();
      session.dispose();
    }
  });

  it('scopes sections to a Reader and remounts them only after retiring the old document', () => {
    const { JSDOM } = require('jsdom') as {
      JSDOM: new (html: string, options: { url: string }) => { window: Window & typeof globalThis };
    };
    const html = '<div id="sidebarContainer"><div id="sidebarContent"></div></div>';
    const options = { url: 'https://reader.example.test/' };
    const first = new JSDOM(html, options).window;
    const replacement = new JSDOM(html, options).window;
    const practice = new JSDOM(html, options).window;
    const created = createUnstartedHistorySession();
    const tutor = createUnstartedHistorySession();
    const { service, dependencies } = createReaderRegistryHarness();
    const controller = new ReaderController(dependencies);
    Reflect.set(created.reader, '_instanceID', 'sidebar-reader');
    Reflect.set(tutor.reader, '_instanceID', 'sidebar-tutor');
    Reflect.set(created.readerWindow, 'document', first.document);
    Reflect.set(tutor.readerWindow, 'document', practice.document);
    service._readers = [created.reader, tutor.reader];
    const save: TutorSave = () => 'LOCAL';
    isolatedTutorReaders.set(tutor.reader, save);
    const cleaned: Document[] = [];
    const mount = vi.fn(({ root }: { root: HTMLElement; reader: object; window: Window }) => {
      const document = root.ownerDocument;
      root.textContent = 'A contributed section';
      return () => cleaned.push(document);
    });
    controller.start('neo');
    try {
      controller.attachTutor(tutor.reader, save);
      controller.rescan(created.ownerWindow);
      const failed = controller.registerSidebarSection({
        id: 'demo.broken-sidebar',
        title: 'Broken',
        mount({ root }) {
          root.textContent = 'Partial mount';
          throw new Error('broken sidebar');
        },
      });
      const dispose = controller.registerSidebarSection({
        id: 'demo.notes',
        title: 'Paper notes',
        mount,
      });
      const selector = '[data-neo-reader-section="demo.notes"]';
      expect(first.document.querySelector(`${selector} summary`)?.textContent).toBe('Paper notes');
      expect(first.document.querySelector(selector)?.textContent).toContain(
        'A contributed section',
      );
      expect(first.document.body.textContent).not.toContain('Partial mount');
      expect(practice.document.querySelector(selector)).toBeNull();
      expect(mount).toHaveBeenCalledOnce();
      const [mounted] = mount.mock.calls[0]!;
      expect(mounted.reader).toBe(created.reader);
      expect(mounted.window).toBe(created.readerWindow);
      expect(mounted.root).toBe(first.document.querySelector(`${selector} > div`));

      Reflect.set(created.reader, '_iframeWindow', replacement);
      created.intervalTasks[0]!();
      expect(cleaned).toEqual([first.document]);
      expect(first.document.querySelector('.neo-reader-sections')).toBeNull();
      expect(replacement.document.querySelector(selector)).not.toBeNull();
      created.intervalTasks[0]!();
      expect(mount).toHaveBeenCalledTimes(2);
      failed();
      dispose();
      dispose();
      expect(cleaned).toEqual([first.document, replacement.document]);
      expect(replacement.document.querySelector('.neo-reader-sections')).toBeNull();

      const release = controller.registerSidebarSection({
        id: 'demo.notes',
        title: 'Paper notes',
        mount,
      });
      replacement.document.dispatchEvent(new replacement.Event('pagehide', { bubbles: true }));
      expect(cleaned).toEqual([first.document, replacement.document, replacement.document]);
      expect(replacement.document.querySelector('.neo-reader-sections')).toBeNull();
      created.intervalTasks[0]!();
      expect(mount).toHaveBeenCalledTimes(3);
      release();
    } finally {
      controller.shutdown();
      created.session.dispose();
      tutor.session.dispose();
      first.close();
      replacement.close();
      practice.close();
    }
  });

  it('routes external commands only from an eligible live PDF view', () => {
    const created = createUnstartedHistorySession();
    const { service, dependencies } = createReaderRegistryHarness();
    const commands = createEcosystemCommands(dependencies.preferences, dependencies.logger);
    const controller = new ReaderController(dependencies, commands);
    const { reader, ownerWindow, pdfWindow } = created;
    Reflect.set(reader, '_instanceID', 'reader-commands');
    service._readers = [reader];
    controller.start('neo');
    try {
      controller.rescan(ownerWindow);
      const run = vi.fn();
      commands.registerCommand({
        id: 'demo.reader',
        title: 'External Reader command',
        surfaces: ['reader'],
        defaultBinding: '<F8>',
        run,
      });
      const dispatch = (event: KeyboardEvent) => controller.forwardKey(event, ownerWindow);
      expect(commands.isBindingClaimed('demo.reader', pdfWindow)).toBe(true);
      const composing = readerKey('F8', { isComposing: true });
      dispatch(composing.event);
      expect(composing.preventDefault).not.toHaveBeenCalled();
      expect(run).not.toHaveBeenCalled();
      const shortcut = readerKey('F8');
      dispatch(shortcut.event);
      expect(shortcut.preventDefault).toHaveBeenCalledOnce();
      expect(run).toHaveBeenCalledExactlyOnceWith({
        window: pdfWindow,
        surface: 'reader',
        count: 0,
      });
      controller.shutdown();
      expect(commands.isBindingClaimed('demo.reader', pdfWindow)).toBe(false);
      dispatch(readerKey('F8').event);
      expect(run).toHaveBeenCalledOnce();
    } finally {
      controller.shutdown();
      commands.dispose();
      created.session.dispose();
    }
  });
});

describe('Reader module configuration', () => {
  it('rolls back a Navigation acquisition failure without retiring independent Reader features', () => {
    const palettes: CommandPaletteContext[] = [];
    const created = createUnstartedHistorySession({}, {}, DEFAULT_BINDINGS, (_window, context) =>
      palettes.push(context),
    );
    created.session.dispose();
    const { service } = createReaderRegistryHarness();
    Reflect.set(created.reader, '_instanceID', 'navigation-acquisition-failure');
    Reflect.set(created.reader, 'tabID', 'navigation-acquisition-tab');
    Reflect.set(created.ownerWindow, 'Zotero_Tabs', { selectedID: 'navigation-acquisition-tab' });
    Reflect.set(service, 'getByTabID', () => created.reader);
    service._readers = [created.reader];
    const acquire = vi
      .spyOn(created.readerWindow.document, 'addEventListener')
      .mockImplementation((type) => {
        if (type === 'pointerdown') throw new Error('native sidebar acquisition failed');
      });
    const controller = created.controller;
    controller.start('zotero-neo@zotero-neo');
    try {
      controller.rescan(created.ownerWindow);
      const navigation = created.modules
        .inspect(created.ownerWindow)
        .find(({ id }) => id === 'reader-navigation');
      expect(navigation?.status).toBe('failed');
      expect(created.diagnostics.join('\n')).toContain('native sidebar acquisition failed');
      expect(
        created.modules.inspect(created.ownerWindow).find(({ id }) => id === 'reader-selection')
          ?.status,
      ).toBe('enabled');
      const native = readerKey('j');
      controller.forwardKey(native.event, created.ownerWindow);
      expect(native.preventDefault).not.toHaveBeenCalled();
      controller.forwardKey(readerKey(':').event, created.ownerWindow);
      expect(palettes[0]?.actions).not.toContain('zoomIn');
      expect(palettes[0]?.actions).toContain('followLink');
      expect(palettes[0]?.actions).toContain('toggleReaderSplitVertical');
      const attempts = acquire.mock.calls.filter(([type]) => type === 'pointerdown').length;
      controller.rescan(created.ownerWindow);
      expect(acquire.mock.calls.filter(([type]) => type === 'pointerdown')).toHaveLength(attempts);
      const insert = readerKey('i');
      controller.forwardKey(insert.event, created.ownerWindow);
      expect(insert.preventDefault).toHaveBeenCalledOnce();
    } finally {
      controller.shutdown();
      acquire.mockRestore();
    }
  });

  it('removes a provisional Reader after Base startup fails and permits a fresh native handle', () => {
    const created = createUnstartedHistorySession();
    created.session.dispose();
    const { service } = createReaderRegistryHarness();
    Reflect.set(created.reader, '_instanceID', 'base-acquisition-failure');
    service._readers = [created.reader];
    const original = new Error('native PDF acquisition failed');
    const acquire = vi.spyOn(created.pdfWindow, 'addEventListener').mockImplementationOnce(() => {
      throw original;
    });
    const controller = created.controller;
    controller.start('zotero-neo@zotero-neo');
    try {
      expect(() => controller.rescan(created.ownerWindow)).toThrow(/Reader rescan/);
      expect(
        created.modules.inspect(created.ownerWindow).find(({ id }) => id === 'reader-selection')
          ?.instances,
      ).toEqual([]);
      expect(
        created.bodyChildren.find((node) => node.id === 'zotero-vim-mode-indicator'),
      ).toBeUndefined();
      const attempts = acquire.mock.calls.length;
      controller.rescan(created.ownerWindow);
      expect(acquire).toHaveBeenCalledTimes(attempts);
      service._readers = [{ ...created.reader }];
      controller.rescan(created.ownerWindow);
      expect(
        created.modules.inspect(created.ownerWindow).find(({ id }) => id === 'reader-selection')
          ?.status,
      ).toBe('enabled');
    } finally {
      controller.shutdown();
      acquire.mockRestore();
    }
  });

  it('routes the Reader identifier action to the tab owner and rejects a closed owner', () => {
    const windowCommand = vi.fn();
    const created = createHistorySession(
      {},
      { windowCommand },
      {
        'reader-normal:x': 'mainAddByIdentifier',
      },
    );
    const key = readerKey('x');
    created.session.focusAndHandle(key.event);
    expect(key.preventDefault).toHaveBeenCalledOnce();
    expect(windowCommand).toHaveBeenCalledExactlyOnceWith(
      created.ownerWindow,
      'mainAddByIdentifier',
      1,
    );
    Reflect.set(created.ownerWindow, 'closed', true);
    const closed = readerKey('x');
    created.session.focusAndHandle(closed.event);
    expect(closed.preventDefault).not.toHaveBeenCalled();
    expect(windowCommand).toHaveBeenCalledOnce();
    created.session.dispose();
  });

  it('propagates module cleanup failure while retiring the remaining Reader owners exactly once', () => {
    const created = createUnstartedHistorySession();
    const { view } = configureLinkView(created, [internalLink([10, 10, 80, 30])]);
    const native = vi.fn();
    view._onKeyDown = native;
    created.session.start();
    created.session.focusAndHandle(readerKey('f').event);
    const root = linkHintRoot(created);
    const original = new Error('live module cleanup failed');
    vi.mocked(root.remove).mockImplementationOnce(() => {
      throw original;
    });
    expect(() => created.session.dispose()).toThrow(original);
    expect(view._onKeyDown).toBe(native);
    expect(
      created.modules.inspect(created.ownerWindow).find(({ id }) => id === 'reader-hints')
        ?.instances,
    ).toEqual([]);
    const key = readerKey('j');
    created.session.focusAndHandle(key.event);
    expect(key.preventDefault).not.toHaveBeenCalled();
    created.session.dispose();
    root.remove();
  });

  it('keeps core Reader selection, navigation and native input with legacy module requests off', () => {
    const disabled = Object.fromEntries(
      [
        'library',
        'reader-navigation',
        'reader-selection',
        'reader-annotations',
        'reader-hints',
        'workspace',
      ].map((id) => [`modules.${id}.enabled`, false]),
    );
    const created = createHistorySession({}, {}, DEFAULT_BINDINGS, () => {}, disabled);
    created.session.acceptSelectionParams({ annotation: { text: 'text' } });
    expect(created.session.mode).toBe('visual');
    expect(created.session.state.nativeSelection?.params.annotation.text).toBe('text');
    created.session.focusAndHandle(readerKey('Escape').event);
    expect(created.session.mode).toBe('normal');
    const navigation = readerKey('j');
    created.session.focusAndHandle(navigation.event);
    expect(navigation.preventDefault).toHaveBeenCalled();
    const insert = readerKey('i');
    created.session.focusAndHandle(insert.event);
    expect(insert.preventDefault).toHaveBeenCalled();
    expect(created.indicator.textContent).toBe('-- NATIVE --');
    created.session.dispose();
  });

  it('filters unavailable longer bindings before resolving an enabled exact action', () => {
    const zoomIn = vi.fn();
    const created = createHistorySession(
      { zoomIn },
      {},
      { 'reader-normal:x': 'zoomIn', 'reader-normal:xy': 'followLink' },
      () => {},
      { 'modules.reader-hints.enabled': false },
    );
    const key = readerKey('x');
    created.session.focusAndHandle(key.event);
    expect(zoomIn).toHaveBeenCalledOnce();
    expect(created.session.input.keyBuffer).toEqual([]);
    created.session.dispose();
  });
});

describe('Reader global history actions', () => {
  it('routes counted Ctrl-o and Ctrl-i to Main with the Reader owner window', () => {
    const windowCommand = vi.fn();
    const created = createHistorySession({}, { windowCommand });
    created.session.focusAndHandle(readerKey('3').event);
    const back = controlKey('o');
    created.session.focusAndHandle(back.event);
    created.session.focusAndHandle(readerKey('2').event);
    const forward = controlKey('i');
    created.session.focusAndHandle(forward.event);

    expect(windowCommand).toHaveBeenCalledWith(created.reader._window, 'navigateBack', 3);
    expect(windowCommand).toHaveBeenCalledWith(created.reader._window, 'navigateForward', 2);
    expect(back.preventDefault).toHaveBeenCalledOnce();
    expect(forward.preventDefault).toHaveBeenCalledOnce();
    created.session.dispose();
  });

  it('claims an embedded Alt+Up before native page turning only when bound in the Reader', () => {
    const windowCommand = vi.fn();
    for (const bound of [true, false]) {
      const created = createHistorySession(
        {},
        { windowCommand },
        bound ? DEFAULT_BINDING_SNAPSHOT : {},
      );
      try {
        const target = {
          tagName: 'DIV',
          localName: 'div',
          ownerDocument: created.pdfWindow.document,
        };
        const up = readerKey('ArrowUp', { target: target as unknown as EventTarget });
        Reflect.set(up.event, 'altKey', true);
        created.session.focusAndHandle(up.event);
        expect(up.stopImmediatePropagation).toHaveBeenCalledTimes(bound ? 1 : 0);
        if (bound)
          expect(windowCommand).toHaveBeenCalledWith(created.ownerWindow, 'jump-trail.open', 1);
      } finally {
        created.session.dispose();
      }
    }
    expect(windowCommand).toHaveBeenCalledOnce();
  });

  it('leaves global history chords untouched during native passthrough and in editable controls', () => {
    const windowCommand = vi.fn();
    const created = createHistorySession({}, { windowCommand });
    created.session.focusAndHandle(readerKey('i').event);
    const insert = controlKey('o');
    created.session.focusAndHandle(insert.event);

    const input = { tagName: 'INPUT', localName: 'input' } as unknown as EventTarget;
    created.session.focusAndHandle(readerKey('Escape').event);
    const editable = controlKey('o', input);
    created.session.focusAndHandle(editable.event);

    expect(windowCommand).not.toHaveBeenCalled();
    expect(insert.preventDefault).not.toHaveBeenCalled();
    expect(editable.preventDefault).not.toHaveBeenCalled();
    created.session.dispose();
  });

  it('suppresses Zotero key forwarding only for bound Reader commands', () => {
    const originalKeyDown = vi.fn();
    const created = createUnstartedHistorySession();
    const view = created.reader._internalReader?._primaryView;
    if (!view) throw new Error('Expected a primary reader view');
    view._onKeyDown = originalKeyDown;

    Reflect.set(created.reader, '_iframeWindow', undefined);
    created.session.start();

    view._onKeyDown?.(controlKey('o').event);
    view._onKeyDown?.(readerKey('f').event);
    view._onKeyDown?.(readerKey('3').event);

    created.session.focusAndHandle(readerKey(' ').event);
    view._onKeyDown?.(readerKey('t').event);
    view._onKeyDown?.(controlKey('x').event);
    view._onKeyDown?.(controlKey('h').event);
    expect(originalKeyDown).toHaveBeenCalledTimes(2);
    expect(originalKeyDown).toHaveBeenNthCalledWith(1, expect.objectContaining({ key: 'x' }));
    expect(originalKeyDown).toHaveBeenNthCalledWith(2, expect.objectContaining({ key: 'h' }));
    created.session.dispose();
  });

  it('forwards composing keys rather than claiming bound Reader shortcuts', () => {
    const originalKeyDown = vi.fn();
    const created = createUnstartedHistorySession();
    const view = created.reader._internalReader?._primaryView;
    if (!view) throw new Error('Expected Reader PDF view');
    view._onKeyDown = originalKeyDown;
    Reflect.set(created.reader, '_iframeWindow', undefined);
    created.session.start();

    view._onKeyDown?.(readerKey('j', { isComposing: true }).event);
    created.session.focusAndHandle(readerKey('i').event);
    view._onKeyDown?.(readerKey('Escape', { keyCode: 229 }).event);
    expect(originalKeyDown).toHaveBeenCalledTimes(2);
    created.session.dispose();
  });
});
describe('reader keymap forwarding', () => {
  it('consumes new tab and pan chords while forwarding retired J/K keys', () => {
    const originalKeyDown = vi.fn();
    const windowCommand = vi.fn();
    const created = createUnstartedHistorySession({}, { windowCommand });
    const container = { scrollBy: vi.fn() } as unknown as HTMLElement;
    Reflect.set(created.pdfWindow, 'PDFViewerApplication', { pdfViewer: { container } });
    const view = created.reader._internalReader?._primaryView;
    if (!view) throw new Error('Expected a primary reader view');
    view._onKeyDown = originalKeyDown;
    Reflect.set(created.reader, '_iframeWindow', undefined);
    created.session.start();

    const press = (key: string) => {
      const event = readerKey(key);
      view._onKeyDown?.(event.event);
      created.session.focusAndHandle(event.event);
      return event;
    };
    const previous = press('H');
    const next = press('L');
    const oldPrevious = press('J');
    const oldNext = press('K');
    press('z');
    press('h');

    expect(windowCommand).toHaveBeenNthCalledWith(1, created.reader._window, 'previousTab', 1);
    expect(windowCommand).toHaveBeenNthCalledWith(2, created.reader._window, 'nextTab', 1);
    expect(previous.preventDefault).toHaveBeenCalledOnce();
    expect(next.preventDefault).toHaveBeenCalledOnce();
    expect(originalKeyDown).toHaveBeenCalledTimes(2);
    expect(container.scrollBy).toHaveBeenCalledWith(-2000 / 120, 0);
    expect(originalKeyDown).toHaveBeenNthCalledWith(1, expect.objectContaining({ key: 'J' }));
    expect(originalKeyDown).toHaveBeenNthCalledWith(2, expect.objectContaining({ key: 'K' }));
    expect(created.session.input.keyBuffer).toEqual([]);
    created.session.dispose();
  });
});
describe('Reader Selection Actions capture', () => {
  function nativeSelectionController(
    initial: Readonly<Record<string, boolean | number | string>> = {},
  ) {
    const { created, service, controller, persistence } =
      startSingleReaderSelectionFixture(initial);
    controller.rescan(created.ownerWindow);
    service.dispatch('renderTextSelectionPopup', {
      reader: created.reader,
      params: { annotation: { text: 'previous popup text' }, onAddAnnotation: () => {} },
    });
    return {
      created,
      controller,
      service,
      persistence,
      menu: () =>
        created.bodyChildren.find((node) => node.dataset.zoteroNeoSelectionActions === '1'),
      replaceDocument: () =>
        Reflect.set(created.pdfWindow, 'document', { ...created.pdfWindow.document }),
      press: (key: string) => controller.forwardKey(readerKey(key).event, created.ownerWindow),
      dispose: () => {
        controller.shutdown();
        created.session.dispose();
      },
    };
  }

  it('advertises the effective menu chord and highlights the selection in the configured color', async () => {
    const fixture = nativeSelectionController({
      language: 'zh-CN',
      defaultHighlightColor: 'green',
      bindings: JSON.stringify({
        'reader-select:<Enter>': null,
        'reader-select:<Return>': null,
        'reader-select:a': null,
        'reader-select:qr': 'openSelectionActions',
      }),
    });
    try {
      const indicator = fixture.created.bodyChildren.find(
        (node) => node.id === 'zotero-vim-mode-indicator',
      );
      expect(indicator?.textContent).toContain('qr：高亮或添加评论');
      expect(indicator?.textContent).not.toContain('Enter');
      expect(indicator?.hidden).toBe(false);
      fixture.press('q');
      fixture.press('r');
      expect(indicator?.hidden).toBe(true);
      fixture.press('Escape');
      expect(indicator?.hidden).toBe(false);
      fixture.press('q');
      fixture.press('r');
      expect(indicator?.hidden).toBe(true);
      expect(fixture.menu()?.textContent?.split('\n')).toEqual([
        '为选区添加下划线',
        '高亮并添加评论',
        '高亮',
      ]);
      await settleReaderMicrotasks();
      fixture.press('3');
      await settleReaderMicrotasks();
      expect(fixture.persistence.saved).toEqual([
        expect.objectContaining({
          annotationType: 'highlight',
          annotationColor: '#5fb236',
          annotationText: 'alpha',
        }),
      ]);
    } finally {
      fixture.dispose();
    }
  });

  it('omits the menu shortcut when all of its bindings are disabled', () => {
    const fixture = nativeSelectionController({
      bindings:
        '{"reader-select:a":null,"reader-select:<Enter>":null,"reader-select:<Return>":null}',
    });
    try {
      const indicator = fixture.created.bodyChildren.find(
        (node) => node.id === 'zotero-vim-mode-indicator',
      );
      expect(indicator?.textContent).not.toMatch(/highlight|selection actions/i);
      fixture.press('Enter');
      expect(fixture.menu()).toBeUndefined();
    } finally {
      fixture.dispose();
    }
  });

  it('ignores old feature preferences while preserving native selection and external actions', async () => {
    const fixture = nativeSelectionController({
      'modules.translation.enabled': true,
      'extras.translation.enabled': true,
      'modules.ai-qa.enabled': true,
      'modules.reader-ai.enabled': true,
    });
    const translate = vi.fn();
    Reflect.set(Zotero, 'PDFTranslate', { api: { translate } });
    const run = vi.fn(() => ({ body: 'External action result' }));
    try {
      expect(fixture.service._registeredListeners.map(({ type }) => type)).not.toContain(
        'renderSidebarAnnotationHeader',
      );
      fixture.press('a');
      expect(fixture.menu()?.textContent).toContain('Underline');
      expect(fixture.menu()?.textContent).not.toMatch(/Translate|Explain/u);
      fixture.press('Escape');

      fixture.controller.registerSelectionAction({
        id: 'pdf-translate.translate',
        label: 'External action',
        run,
      });
      fixture.press('a');
      expect(fixture.menu()?.textContent).toContain('External action');
      await settleReaderMicrotasks();
      for (const key of ['G', 'Enter']) fixture.press(key);
      await settleReaderMicrotasks();
      expect(run).toHaveBeenCalledOnce();
      expect(fixture.menu()?.textContent).toBe('External action result');
      expect(translate).not.toHaveBeenCalled();
    } finally {
      fixture.dispose();
    }
  });

  it.each(['Document', 'ReaderView'] as const)(
    'keeps a fresh pending palette when the periodic scan follows same-Window %s replacement',
    async (replacement) => {
      const fixture = nativeSelectionController();
      const pending = Promise.withResolvers<{ body: string }>();
      fixture.controller.registerSelectionAction({
        id: 'pending',
        label: 'Pending',
        run: () => pending.promise,
      });
      try {
        fixture.press('a');
        const oldOverlay = fixture.created.bodyChildren.find(
          (node) => node.dataset.zoteroNeoSelectionActions === '1',
        );
        if (replacement === 'Document') {
          fixture.replaceDocument();
          configureAnnotationSelection(fixture.created);
        } else {
          Reflect.set(fixture.created.reader._internalReader!, '_primaryView', {
            _iframeWindow: fixture.created.pdfWindow,
          });
        }
        fixture.press('a');
        const currentOverlay = fixture.created.bodyChildren.find(
          (node) => node.dataset.zoteroNeoSelectionActions === '1',
        );
        expect(fixture.created.bodyChildren).not.toContain(oldOverlay);
        await settleReaderMicrotasks();
        fixture.press('G');
        fixture.press('Enter');
        fixture.created.intervalTasks[0]?.();
        pending.resolve({ body: 'successor result' });
        await settleReaderMicrotasks();
        expect(fixture.created.bodyChildren).toContain(currentOverlay);
        expect(currentOverlay?.textContent).toBe('successor result');
      } finally {
        fixture.dispose();
      }
    },
  );

  it('stops availability callbacks when only the captured Document is replaced before rescan', () => {
    const fixture = nativeSelectionController();
    const later = vi.fn(() => true);
    const run = vi.fn();
    fixture.controller.registerSelectionAction({
      id: 'replace-document',
      label: 'Replace document',
      isAvailable: () => {
        fixture.replaceDocument();
        return true;
      },
      run,
    });
    fixture.controller.registerSelectionAction({
      id: 'later',
      label: 'Later',
      isAvailable: later,
      run,
    });
    try {
      fixture.press('a');
      fixture.press('Enter');
      expect(later).not.toHaveBeenCalled();
      expect(run).not.toHaveBeenCalled();
      expect(
        fixture.created.bodyChildren.some((node) => node.dataset.zoteroNeoSelectionActions === '1'),
      ).toBe(false);
    } finally {
      fixture.dispose();
    }
  });

  it('retires a pending result on Document-only replacement without focusing the successor', async () => {
    const fixture = nativeSelectionController();
    const pending = Promise.withResolvers<{ body: string }>();
    fixture.controller.registerSelectionAction({
      id: 'pending',
      label: 'Pending',
      run: () => pending.promise,
    });
    try {
      for (const key of ['a', 'G', 'Enter']) fixture.press(key);
      const overlay = fixture.created.bodyChildren.find(
        (node) => node.dataset.zoteroNeoSelectionActions === '1',
      );
      const focusCount = vi.mocked(fixture.created.pdfWindow.focus).mock.calls.length;
      fixture.replaceDocument();
      pending.resolve({ body: 'obsolete result' });
      await settleReaderMicrotasks();
      expect(fixture.created.bodyChildren).not.toContain(overlay);
      expect(fixture.created.pdfWindow.focus).toHaveBeenCalledTimes(focusCount);
    } finally {
      fixture.dispose();
    }
  });

  it('rejects an already open menu on Document-only replacement before rescan', () => {
    const fixture = nativeSelectionController();
    const run = vi.fn();
    fixture.controller.registerSelectionAction({ id: 'action', label: 'Action', run });
    try {
      fixture.press('a');
      fixture.press('G');
      fixture.replaceDocument();
      fixture.press('Enter');
      expect(run).not.toHaveBeenCalled();
    } finally {
      fixture.dispose();
    }
  });
  it('exposes an admitted native mouse selection immediately and rejects a hidden Reader', () => {
    const created = createHistorySession();
    configureAnnotationSelection(created);
    const { service, dependencies } = createReaderRegistryHarness();
    configureAnnotationPersistence([created]);
    service._readers = [created.reader];
    const controller = new ReaderController(dependencies);
    controller.start('zotero-neo@zotero-neo');
    controller.rescan(created.ownerWindow);
    try {
      service.dispatch('renderTextSelectionPopup', {
        reader: created.reader,
        params: { annotation: { text: 'alpha' }, onAddAnnotation: () => {} },
      });
      expect(controller.getSelection()).toMatchObject({ text: 'alpha', itemID: 41 });
      Reflect.set(created.ownerWindow, 'Zotero_Tabs', { selectedID: 'another-tab' });
      service.dispatch('renderTextSelectionPopup', {
        reader: created.reader,
        params: { annotation: { text: 'hidden selection' }, onAddAnnotation: () => {} },
      });
      expect(controller.getSelection()).toBeNull();
    } finally {
      controller.shutdown();
      created.session.dispose();
    }
    expect(controller.getSelection()).toBeNull();
  });

  it('keeps a pending action result across ignored busy, repeat and IME keys', async () => {
    const { created, service, controller } = startSingleReaderSelectionFixture();
    controller.rescan(created.ownerWindow);
    const pending = Promise.withResolvers<{ title: string; body: string }>();
    const run = vi.fn(() => pending.promise);
    controller.registerSelectionAction({ id: 'pending', label: 'Pending action', run });
    try {
      service.dispatch('renderTextSelectionPopup', {
        reader: created.reader,
        params: { annotation: { text: 'alpha' }, onAddAnnotation: () => {} },
      });
      controller.forwardKey(readerKey('a').event, created.ownerWindow);
      await settleReaderMicrotasks();
      for (const key of ['G', 'Enter'])
        controller.forwardKey(readerKey(key).event, created.ownerWindow);
      expect(run).toHaveBeenCalledOnce();
      controller.forwardKey(readerKey('Enter').event, created.ownerWindow);
      const repeated = readerKey('j').event;
      Reflect.set(repeated, 'repeat', true);
      controller.forwardKey(repeated, created.ownerWindow);
      controller.forwardKey(readerKey('Escape', { isComposing: true }).event, created.ownerWindow);
      pending.resolve({ title: 'Result', body: 'original action result' });
      await settleReaderMicrotasks();
      const overlay = created.bodyChildren.find(
        (node) => node.dataset.zoteroNeoSelectionActions === '1',
      );
      expect(overlay?.textContent).toBe('original action result');
      expect(run).toHaveBeenCalledOnce();
    } finally {
      controller.shutdown();
      created.session.dispose();
    }
  });
  it('claims popup input only in its captured view when Zotero forwards split keys', () => {
    vi.stubGlobal('Zotero', {});
    const created = createUnstartedHistorySession();
    const primary = created.reader._internalReader?._primaryView;
    if (!primary) throw new Error('Expected primary Reader PDF view');
    const primaryHost = vi.fn();
    primary._onKeyDown = primaryHost;
    const secondaryHost = vi.fn();
    const secondaryWindow = {
      document: {
        getElementById: () => null,
        querySelector: () => null,
        addEventListener: () => {},
        removeEventListener: () => {},
      },
      addEventListener: () => {},
      removeEventListener: () => {},
      focus: vi.fn(),
      getSelection: () => null,
    } as unknown as PdfWindow;
    const secondary = { _iframeWindow: secondaryWindow, _onKeyDown: secondaryHost };
    Reflect.set(created.reader._internalReader ?? {}, '_secondaryView', secondary);
    Reflect.set(created.reader, '_iframeWindow', undefined);
    configureAnnotationSelection(created, 'captured selection', 0, 'captured selection'.length);
    created.session.start();
    created.session.acceptSelectionParams({ annotation: {} });
    created.session.focusAndHandle(readerKey('a').event);
    expect(
      created.bodyChildren.some((node) => node.dataset.zoteroNeoSelectionActions === '1'),
    ).toBe(true);
    const ownKey = readerKey('x');
    primary._onKeyDown?.(ownKey.event);
    expect(primaryHost).not.toHaveBeenCalled();
    const otherKey = readerKey('x');
    secondary._onKeyDown(otherKey.event);
    expect(secondaryHost).toHaveBeenCalledWith(otherKey.event);
    expect(
      created.bodyChildren.some((node) => node.dataset.zoteroNeoSelectionActions === '1'),
    ).toBe(true);
    created.session.dispose();
  });
});

function createFlashSession() {
  const created = createUnstartedHistorySession();
  const text = {
    nodeType: 3,
    data: 'target text',
    length: 11,
    isConnected: true,
  } as unknown as Text;
  const span = {
    firstChild: text,
    getBoundingClientRect: () => ({
      left: 20,
      right: 120,
      top: 20,
      bottom: 36,
      width: 100,
      height: 16,
    }),
  };
  Reflect.set(created.pdfWindow.document, 'querySelectorAll', (selector: string) =>
    selector === '.textLayer span' ? [span] : [],
  );
  return created;
}

describe('Reader Flash input ownership', () => {
  it('retires a queued Flash callback when only the PDF Document changes before rescan', () => {
    const created = createFlashSession();
    created.session.start();
    created.session.focusAndHandle(readerKey('v').event);
    const input = pdfOverlayNodes(created).find((node) => node.dataset.zoteroNeoFlashInput === '1');
    if (!input) throw new Error('Expected Flash query input');
    const listener = vi
      .mocked(input.addEventListener)
      .mock.calls.find(([type]) => type === 'input')?.[1];
    if (typeof listener !== 'function') throw new Error('Expected queued input callback');
    try {
      Reflect.set(created.pdfWindow, 'document', { ...created.pdfWindow.document });
      Reflect.set(input, 'value', 'target');
      listener({ target: input } as unknown as Event);
      expect(pdfOverlayNodes(created)).not.toContain(input);
      expect(pdfOverlayNodes(created).some((node) => node.dataset.zoteroNeoFlashHint === '1')).toBe(
        false,
      );
    } finally {
      created.session.dispose();
    }
  });
  it('keeps Flash open when native focus moves from the PDF body into its query input', () => {
    const created = createFlashSession();
    const blur: { listener: EventListener | null } = { listener: null };
    Reflect.set(created.pdfWindow, 'addEventListener', (type: string, listener: EventListener) => {
      if (type === 'blur') blur.listener = listener;
    });
    const createElement = created.pdfWindow.document.createElement.bind(created.pdfWindow.document);
    Reflect.set(created.pdfWindow.document, 'createElement', (tag: string) => {
      const element = createElement(tag);
      if (tag === 'input')
        Reflect.set(element, 'focus', () => {
          blur.listener?.({
            type: 'blur',
            target: created.pdfWindow.document.body,
            relatedTarget: element,
          } as unknown as FocusEvent);
        });
      return element;
    });
    try {
      created.session.start();
      created.session.focusAndHandle(readerKey('v').event);
      expect(
        pdfOverlayNodes(created).some((element) => element.dataset.zoteroNeoFlashInput === '1'),
      ).toBe(true);
      blur.listener?.({
        type: 'blur',
        target: created.pdfWindow,
        relatedTarget: null,
      } as unknown as FocusEvent);
      expect(
        pdfOverlayNodes(created).some((element) => element.dataset.zoteroNeoFlashInput === '1'),
      ).toBe(false);
    } finally {
      created.session.dispose();
    }
  });

  it('claims Flash host input only in the pane that owns its query', () => {
    const created = createFlashSession();
    const primary = created.reader._internalReader!._primaryView!;
    const primaryHost = vi.fn();
    const secondaryHost = vi.fn();
    primary._onKeyDown = primaryHost;
    const secondaryWindow = {
      document: {
        getElementById: () => null,
        querySelector: () => null,
        addEventListener: () => {},
        removeEventListener: () => {},
      },
      addEventListener: () => {},
      removeEventListener: () => {},
    } as unknown as PdfWindow;
    const secondary = { _iframeWindow: secondaryWindow, _onKeyDown: secondaryHost };
    Reflect.set(created.reader._internalReader!, '_secondaryView', secondary);
    try {
      created.session.start();
      created.session.focusAndHandle(readerKey('v').event);
      const own = readerKey('x').event;
      primary._onKeyDown?.(own);
      expect(primaryHost).not.toHaveBeenCalled();
      const other = readerKey('x').event;
      secondary._onKeyDown(other);
      expect(secondaryHost).toHaveBeenCalledExactlyOnceWith(other);
    } finally {
      created.session.dispose();
    }
  });
});

describe('reader zoom shortcuts', () => {
  it('dispatches zoom commands and repeats count prefixes', () => {
    const zoomIn = vi.fn();
    const zoomOut = vi.fn();
    const created = createHistorySession({ zoomIn, zoomOut });
    const zoomInKey = readerKey('+');
    created.session.focusAndHandle(zoomInKey.event);
    created.session.focusAndHandle(readerKey('3').event);
    const zoomOutKey = readerKey('-');
    created.session.focusAndHandle(zoomOutKey.event);

    expect(zoomIn).toHaveBeenCalledOnce();
    expect(zoomOut).toHaveBeenCalledTimes(3);
    expect(zoomInKey.preventDefault).toHaveBeenCalledOnce();
    expect(zoomOutKey.preventDefault).toHaveBeenCalledOnce();
    created.session.dispose();
  });

  it('supports Zathura zoom aliases and resets once regardless of count', () => {
    const zoomIn = vi.fn();
    const zoomOut = vi.fn();
    const zoomReset = vi.fn();
    const created = createHistorySession({ zoomIn, zoomOut, zoomReset });
    const press = (key: string): void => created.session.focusAndHandle(readerKey(key).event);

    press('3');
    press('z');
    press('I');
    press('2');
    press('z');
    press('O');
    press('4');
    press('=');
    press('3');
    press('z');
    press('0');

    expect(zoomIn).toHaveBeenCalledTimes(3);
    expect(zoomOut).toHaveBeenCalledTimes(2);
    expect(zoomReset).toHaveBeenCalledTimes(2);
    created.session.dispose();
  });

  it('fails closed when the host zoom APIs are unavailable or throw', () => {
    vi.useFakeTimers();
    const missing = createHistorySession();
    const missingKey = readerKey('+');
    missing.session.focusAndHandle(missingKey.event);
    expect(missing.indicator.textContent).toBe('Zoom unavailable');

    const missingReset = createHistorySession();
    const missingResetKey = readerKey('=');
    missingReset.session.focusAndHandle(missingResetKey.event);
    expect(missingReset.indicator.textContent).toBe('Zoom unavailable');

    const failed = createHistorySession({
      zoomOut: () => {
        throw new Error('reader reloaded');
      },
    });
    failed.session.focusAndHandle(readerKey('-').event);
    expect(failed.indicator.textContent).toBe('Zoom unavailable');
    expect(failed.debug).toEqual(['reader zoom out failed: Error: reader reloaded']);

    const failedReset = createHistorySession({
      zoomReset: () => {
        throw new Error('reader reloaded');
      },
    });
    failedReset.session.focusAndHandle(readerKey('=').event);
    expect(failedReset.indicator.textContent).toBe('Zoom unavailable');
    expect(failedReset.debug).toEqual(['reader zoom reset failed: Error: reader reloaded']);
    expect(missingKey.preventDefault).toHaveBeenCalledOnce();
    expect(missingResetKey.preventDefault).toHaveBeenCalledOnce();
    missing.session.dispose();
    missingReset.session.dispose();
    failed.session.dispose();
    failedReset.session.dispose();
    vi.clearAllTimers();
  });

  it('leaves zoom keys native during passthrough and in editable controls', () => {
    const zoomIn = vi.fn();
    const zoomReset = vi.fn();
    const created = createHistorySession({ zoomIn, zoomReset });
    created.session.focusAndHandle(readerKey('i').event);
    const insert = readerKey('+');
    created.session.focusAndHandle(insert.event);

    const input = { tagName: 'INPUT', localName: 'input' } as unknown as EventTarget;
    created.session.focusAndHandle(readerKey('Escape').event);
    const editable = readerKey('=', { target: input });
    created.session.focusAndHandle(editable.event);

    expect(zoomIn).not.toHaveBeenCalled();
    expect(zoomReset).not.toHaveBeenCalled();
    expect(insert.preventDefault).not.toHaveBeenCalled();
    expect(editable.preventDefault).not.toHaveBeenCalled();
    created.session.dispose();
  });

  it.each([
    { key: 'o', view: 'outline' },
    { key: 'm', view: 'outline' },
    { key: 'a', view: 'annotations' },
    { key: 't', view: 'thumbnails' },
  ] as const)(
    'opens the exact native $view pane through Space-r-$key and repeat never closes it',
    ({ key, view }) => {
      const state = {
        sidebarOpen: false,
        sidebarView: 'annotations' as 'outline' | 'annotations' | 'thumbnails',
      };
      const setSidebarView = vi.fn((next: typeof state.sidebarView) => {
        state.sidebarView = next;
      });
      const toggleSidebar = vi.fn((open?: boolean) => {
        state.sidebarOpen = open ?? !state.sidebarOpen;
      });
      const created = createUnstartedHistorySession({
        _state: state,
        setSidebarView,
        toggleSidebar,
      });
      try {
        created.session.start();
        for (let repeat = 0; repeat < 2; repeat += 1) {
          for (const token of [' ', 'r', key])
            created.session.focusAndHandle(readerKey(token).event);
          expect(state.sidebarOpen).toBe(true);
          expect(state.sidebarView).toBe(view);
        }
        expect(toggleSidebar).toHaveBeenCalledTimes(2);
        expect(toggleSidebar).toHaveBeenNthCalledWith(1, true);
        expect(toggleSidebar).toHaveBeenNthCalledWith(2, true);
        expect(setSidebarView).toHaveBeenCalledTimes(2);
      } finally {
        created.session.dispose();
      }
    },
  );

  it('continues PDF zoom shortcuts while the native Outline sidebar is open', () => {
    const zoomIn = vi.fn();
    const zoomOut = vi.fn();
    const zoomReset = vi.fn();
    const created = createUnstartedHistorySession({ zoomIn, zoomOut, zoomReset });
    Reflect.set(created.reader._internalReader!, '_state', {
      sidebarOpen: true,
      sidebarView: 'outline',
    });
    created.session.start();

    const plus = readerKey('+');
    const minus = readerKey('-');
    const reset = readerKey('=');
    created.session.focusAndHandle(plus.event);
    created.session.focusAndHandle(minus.event);
    created.session.focusAndHandle(reset.event);

    expect(zoomIn).toHaveBeenCalledOnce();
    expect(zoomOut).toHaveBeenCalledOnce();
    expect(zoomReset).toHaveBeenCalledOnce();
    expect(plus.preventDefault).toHaveBeenCalledOnce();
    expect(minus.preventDefault).toHaveBeenCalledOnce();
    expect(reset.preventDefault).toHaveBeenCalledOnce();
    created.session.dispose();
  });

  it('consumes zoom shortcuts before Zotero reader forwarding', () => {
    const originalKeyDown = vi.fn();
    const zoomIn = vi.fn();
    const zoomOut = vi.fn();
    const zoomReset = vi.fn();
    const created = createUnstartedHistorySession({ zoomIn, zoomOut, zoomReset });
    const view = created.reader._internalReader?._primaryView;
    if (!view) throw new Error('Expected a primary reader view');
    view._onKeyDown = originalKeyDown;
    Reflect.set(created.reader, '_iframeWindow', undefined);
    created.session.start();

    view._onKeyDown?.(readerKey('+').event);
    view._onKeyDown?.(readerKey('-').event);
    view._onKeyDown?.(readerKey('=').event);
    view._onKeyDown?.(readerKey(':').event);
    view._onKeyDown?.(readerKey('J').event);
    view._onKeyDown?.(readerKey('K').event);
    const advanceThroughReader = (key: string): void => {
      const press = readerKey(key);
      view._onKeyDown?.(press.event);
      created.session.focusAndHandle(press.event);
    };
    advanceThroughReader('z');
    advanceThroughReader('I');
    advanceThroughReader('z');
    advanceThroughReader('O');
    advanceThroughReader('z');
    advanceThroughReader('0');

    expect(zoomIn).toHaveBeenCalledOnce();
    expect(zoomOut).toHaveBeenCalledOnce();
    expect(zoomReset).toHaveBeenCalledOnce();
    expect(originalKeyDown).toHaveBeenCalledTimes(2);
    created.session.dispose();
  });
  it('leaves colon native when a custom resolved map removes the default binding', () => {
    const originalKeyDown = vi.fn();
    const bindings = Object.fromEntries(
      Object.entries(DEFAULT_BINDINGS).filter(([key]) => key !== 'reader-normal::'),
    ) as BindingMap;
    const created = createUnstartedHistorySession({}, {}, bindings);
    const view = created.reader._internalReader?._primaryView;
    if (!view) throw new Error('Expected a primary reader view');
    view._onKeyDown = originalKeyDown;
    Reflect.set(created.reader, '_iframeWindow', undefined);
    created.session.start();

    view._onKeyDown?.(readerKey(':').event);

    expect(originalKeyDown).toHaveBeenCalledOnce();
    created.session.dispose();
  });
});

describe('Reader Main surface operations', () => {
  it('passes the Reader owner to the item picker capability', () => {
    const windowCommand = vi.fn();
    const created = createHistorySession({}, { windowCommand });

    created.session.focusAndHandle(readerKey(' ').event);
    created.session.focusAndHandle(readerKey('f').event);
    created.session.focusAndHandle(readerKey('f').event);

    expect(windowCommand).toHaveBeenCalledWith(created.reader._window, 'findAllItems', 1);
    created.session.dispose();
  });

  it('does not infer the notes target from another tab selected on the owner', () => {
    const openNotesPicker = vi.fn();
    const created = createHistorySession({}, { openNotesPicker });
    try {
      Reflect.set(created.reader, 'itemID', 1701);
      for (const key of ' fn') created.session.focusAndHandle(readerKey(key).event);
      expect(openNotesPicker).toHaveBeenCalledExactlyOnceWith(created.reader._window, 1701);
    } finally {
      created.session.dispose();
    }
  });

  it('routes settings by name without leaving the Reader owner window', () => {
    const windowCommand = vi.fn();
    const created = createHistorySession({}, { windowCommand });

    const leader = readerKey(' ');
    const prefix = readerKey('p');
    const settings = readerKey('s');
    created.session.focusAndHandle(leader.event);
    created.session.focusAndHandle(prefix.event);
    created.session.focusAndHandle(settings.event);

    expect(leader.preventDefault).toHaveBeenCalledOnce();
    expect(prefix.preventDefault).toHaveBeenCalledOnce();
    expect(settings.preventDefault).toHaveBeenCalledOnce();
    expect(windowCommand).toHaveBeenCalledWith(created.reader._window, 'openNeoSettings', 1);
    created.session.dispose();
  });

  it('uses the tab owner for Bases from a binding or the command palette', () => {
    const openZoteroBasesFromReader = vi.fn<ReaderMainOperations['openZoteroBasesFromReader']>();
    const palette = vi.fn<ReaderMainOperations['openCommandPalette']>();
    const created = createHistorySession(
      {},
      { openZoteroBasesFromReader },
      DEFAULT_BINDINGS,
      palette,
    );

    try {
      for (const value of [' ', 'o', 'b']) {
        const key = readerKey(value);
        created.session.focusAndHandle(key.event);
        expect(key.preventDefault).toHaveBeenCalledOnce();
      }
      expect(openZoteroBasesFromReader).toHaveBeenCalledExactlyOnceWith(
        created.ownerWindow,
        expect.any(Function),
      );
      const showStatus = openZoteroBasesFromReader.mock.calls[0]![1];
      showStatus('→ Enable Zotero Bases');
      expect(created.indicator.textContent).toBe('→ Enable Zotero Bases');

      created.session.focusAndHandle(readerKey(':').event);
      expect(palette.mock.calls[0]?.[0]).toBe(created.ownerWindow);
      const context = palette.mock.calls[0]![1];
      expect(context.actions).toContain('openZoteroBases');
      context.execute('openZoteroBases', 0);
      expect(openZoteroBasesFromReader).toHaveBeenCalledTimes(2);
      expect(openZoteroBasesFromReader).toHaveBeenLastCalledWith(
        created.ownerWindow,
        expect.any(Function),
      );
    } finally {
      created.session.dispose();
    }
  });

  it('never dereferences a retired status root on first render and can show status on a live root', () => {
    const created = createHistorySession();
    const ownerDocument = vi.fn(() => {
      throw new TypeError("can't access dead object");
    });
    Object.defineProperty(created.indicator, 'ownerDocument', { get: ownerDocument });
    Reflect.set(globalThis, 'Components', {
      utils: readerComponentUtils(created.cloneInto, (value) => value === created.indicator),
    });
    const replacement = { ...created.indicator, textContent: '' };
    try {
      created.session.focusAndHandle(readerKey('+').event);
      expect(ownerDocument).not.toHaveBeenCalled();

      created.session.state.indicator = replacement;
      created.session.focusAndHandle(readerKey('+').event);
      expect(replacement.textContent).toBe('Zoom unavailable');
    } finally {
      created.session.dispose();
    }
  });
});

it('pins in the active Reader split without reopening the target or accepting a retired pane', async () => {
  const created = createUnstartedHistorySession({ _lastViewPrimary: false });
  const { service, dependencies } = createReaderRegistryHarness();
  const { reader, ownerWindow, pdfWindow } = created;
  const secondary = { ...pdfWindow } as PdfWindow;
  Reflect.set(reader._internalReader!, '_secondaryView', { _iframeWindow: secondary });
  Reflect.set(reader._internalReader!, 'splitType', 'vertical');
  Reflect.set(reader, '_instanceID', 'trail-pin-reader');
  Reflect.set(reader, 'itemID', 42);
  service._readers = [reader];
  const release = Promise.withResolvers<void>();
  const dock = vi
    .spyOn(PaperWorkbench.prototype, 'pin')
    .mockImplementation(async (_window, _location, current) => current())
    .mockImplementationOnce(async (_window, _location, current) => {
      await release.promise;
      return current();
    });
  const controller = new ReaderController(dependencies);
  const target = {
    kind: 'reader' as const,
    tabID: 'closed-target',
    libraryID: 1,
    itemID: 43,
    trail: { source: 'Gallery' as const, label: 'eq-4', pageIndex: 3 },
  };
  controller.start('zotero-neo@zotero-neo');
  try {
    const pending = controller.pinJumpLocation(ownerWindow, target, () => true);
    expect(dock).toHaveBeenCalledWith(secondary, target, expect.any(Function));
    Reflect.set(reader._internalReader!, '_lastViewPrimary', true);
    release.resolve();
    expect(await pending).toBe(false);

    expect(await controller.pinJumpLocation(ownerWindow, target, () => true)).toBe(true);
    expect(dock).toHaveBeenLastCalledWith(pdfWindow, target, expect.any(Function));
    expect(ownerWindow.Zotero_Tabs.selectedID).toBe(reader.tabID);

    Reflect.set(ownerWindow.Zotero_Tabs, 'selectedID', 'library');
    expect(await controller.pinJumpLocation(ownerWindow, target, () => true)).toBe(false);
    expect(dock).toHaveBeenCalledTimes(2);
  } finally {
    release.resolve();
    dock.mockRestore();
    controller.shutdown();
    created.session.dispose();
  }
});

describe('Reader item-tag operation', () => {
  it('opens add and remove for the Reader item without delegating a Main action', () => {
    const item = {
      id: 23,
      libraryID: 1,
      isAttachment: () => false,
      isNote: () => false,
    } as Zotero.Item;
    vi.stubGlobal('Zotero', { Items: { get: (id: number) => (id === item.id ? item : false) } });
    const openTag = vi.fn<ReaderMainOperations['openReaderTagPicker']>();
    const created = createHistorySession({}, {}, DEFAULT_BINDINGS, () => {}, {}, openTag);
    Reflect.set(created.reader, 'itemID', item.id);

    for (const key of [' ', 't', 'a', ' ', 't', 'r'])
      created.session.focusAndHandle(readerKey(key).event);

    const targets = { source: 'reader', items: [item], total: 1, missing: 0 };
    expect(openTag).toHaveBeenNthCalledWith(1, created.reader._window, targets, true);
    expect(openTag).toHaveBeenNthCalledWith(2, created.reader._window, targets, false);
    expect(created.session.input.keyBuffer).toEqual([]);
    created.session.dispose();
  });
});

describe('Reader collection membership operation', () => {
  it('keeps the active Reader target and refuses a later tab switch', () => {
    const item = { id: 24, libraryID: 1, isTopLevelItem: () => true } as Zotero.Item;
    const openCollection = vi.fn<ReaderMainOperations['openReaderCollectionPicker']>();
    const created = createHistorySession(
      {},
      {},
      DEFAULT_BINDINGS,
      () => {},
      {},
      () => {},
      openCollection,
    );
    Reflect.set(created.reader, 'itemID', item.id);
    const ownerWindow = created.reader._window;
    if (!ownerWindow) throw new Error('Expected a Reader owner window');
    const tabs = { selectedID: created.reader.tabID };
    Reflect.set(ownerWindow, 'Zotero_Tabs', tabs);
    vi.stubGlobal('Zotero', {
      Items: { get: (id: number) => (id === item.id ? item : false) },
      Reader: {
        getByTabID: (tabID: string) => (tabID === created.reader.tabID ? created.reader : null),
      },
    });

    for (const key of [' ', 'c', 'a']) created.session.focusAndHandle(readerKey(key).event);
    const current = openCollection.mock.calls[0]?.[2];
    expect(current?.().items).toEqual([item]);

    tabs.selectedID = 'other-tab';
    expect(current?.().items).toEqual([]);
    created.session.dispose();
  });
});

describe('Reader citekey output', () => {
  it('copies its item key from Space y y without delegating Main Selection', () => {
    const copied: string[] = [];
    const item = {
      id: 25,
      libraryID: 1,
      isAttachment: () => false,
      isNote: () => false,
      getField: () => 'Reader2026',
    } as unknown as Zotero.Item;
    const created = createHistorySession();
    Reflect.set(created.reader, 'itemID', item.id);
    vi.stubGlobal('Zotero', { Items: { get: (id: number) => (id === item.id ? item : false) } });
    vi.stubGlobal('Components', {
      utils: readerComponentUtils(created.cloneInto),
      classes: {
        '@mozilla.org/widget/clipboardhelper;1': {
          getService: () => ({ copyString: (text: string) => copied.push(text) }),
        },
      },
      interfaces: { nsIClipboardHelper: {} },
    });

    for (const key of [' ', 'y', 'y']) created.session.focusAndHandle(readerKey(key).event);

    expect(copied).toEqual(['Reader2026']);
    expect(created.indicator.textContent).toBe('✓ Citekeys copied: 1');
    created.session.dispose();
  });
});

describe('Reader annotation deletion safety', () => {
  function createDeletion(confirmed: boolean, fail = false, hostLocale = '') {
    const events: string[] = [];
    const eraseTx = vi.fn(async () => {
      events.push('erase');
      if (fail) throw new Error('blocked');
    });
    const annotation = {
      key: 'ANN-1',
      annotationType: 'highlight',
      eraseTx,
      libraryID: 1,
      parentID: 41,
      isAnnotation: () => true,
      isEditable: () => true,
      hasChanged: () => false,
    };
    const annotations = [annotation];
    const item = {
      id: 41,
      libraryID: 1,
      isAttachment: () => true,
      getAnnotations: () => annotations,
    };
    const clearHostSelection = vi.fn((keys: readonly string[]) => {
      events.push(keys.length ? 'select' : 'clear');
    });
    const created = createHistorySession({
      _state: { selectedAnnotationIDs: [annotation.key] },
      setSelectedAnnotations: clearHostSelection,
    });
    Reflect.set(created.reader, 'itemID', 41);
    created.confirm.mockReturnValue(confirmed);
    vi.stubGlobal('Zotero', {
      locale: hostLocale,
      Items: {
        get: (id: number) => (id === 41 ? item : false),
        getByLibraryAndKey: (_libraryID: number, key: string) =>
          annotations.find((item) => item.key === key) ?? false,
      },
    });
    return { created, annotation, annotations, eraseTx, events, clearHostSelection };
  }

  function pressDelete(session: ReaderSession): void {
    session.focusAndHandle(readerKey('d').event);
    session.focusAndHandle(readerKey('d').event);
  }

  it('keeps the annotation selected and untouched when confirmation is cancelled', () => {
    const h = createDeletion(false);

    pressDelete(h.created.session);

    expect(h.created.confirm).toHaveBeenCalledTimes(1);
    expect(h.eraseTx).not.toHaveBeenCalled();
    expect(h.clearHostSelection).not.toHaveBeenCalled();
    expect(h.created.reader._internalReader?._state?.selectedAnnotationIDs).toEqual(['ANN-1']);
    h.created.session.dispose();
  });

  it('clears Reader selection through the cloned host seam after confirmed deletion', async () => {
    const h = createDeletion(true);
    const clonedEmptySelection: readonly string[] = [];
    h.created.cloneInto.mockImplementation(<T>(value: T): T => {
      if (Array.isArray(value) && value.length === 0) return clonedEmptySelection as T;
      return value;
    });
    h.clearHostSelection.mockImplementation((keys) => {
      h.events.push('clear');
      if (keys !== clonedEmptySelection) throw new Error('host rejected an un-cloned array');
    });

    pressDelete(h.created.session);
    await vi.waitFor(() =>
      expect(h.created.indicator.textContent).toBe('✓ Deleted Reader annotation · 1'),
    );

    expect(h.created.confirm).toHaveBeenCalledOnce();
    expect(h.events).toEqual(['erase', 'clear']);
    expect(h.created.cloneInto).toHaveBeenCalledWith([], h.created.readerWindow);
    expect(h.clearHostSelection).toHaveBeenCalledOnce();
    expect(h.clearHostSelection.mock.calls[0]?.[0]).toBe(clonedEmptySelection);
    h.created.session.dispose();
  });

  it('keeps permanent deletion successful when host selection cleanup throws', async () => {
    const h = createDeletion(true);
    h.clearHostSelection.mockImplementation(() => {
      h.events.push('clear');
      throw new Error('host selection cleanup rejected');
    });

    pressDelete(h.created.session);
    await vi.waitFor(() =>
      expect(h.created.indicator.textContent).toBe('✓ Deleted Reader annotation · 1'),
    );

    expect(h.events).toEqual(['erase', 'clear']);
    expect(h.created.debug).not.toContain(
      'delete Reader annotation failed: Error: host selection cleanup rejected',
    );
    h.created.session.dispose();
  });

  it.each(['blur', 'multi', 'reselected', 'replaced', 'detached'])(
    'retires the committed ID after a delayed confirmation blur: %s',
    async (change) => {
      const h = createDeletion(true);
      const { reader, session, pdfWindow, indicator } = h.created;
      const state = reader._internalReader!._state!;
      const target = change === 'multi' ? ['ANN-1', 'ANN-2'] : ['ANN-1'];
      Reflect.set(state, 'selectedAnnotationIDs', target);
      h.clearHostSelection.mockImplementation((keys) =>
        Reflect.set(state, 'selectedAnnotationIDs', keys),
      );
      const pending = Promise.withResolvers<void>();
      h.eraseTx.mockImplementation(() => pending.promise);
      pressDelete(session);
      expect(h.eraseTx).toHaveBeenCalledOnce();
      pdfWindow.dispatchEvent(new Event('blur'));
      h.annotations.shift();
      if (change === 'reselected') Reflect.set(state, 'selectedAnnotationIDs', [...target]);
      if (change === 'replaced') h.annotations.push({ ...h.annotation });
      if (change === 'detached') Reflect.set(pdfWindow, 'document', { ...pdfWindow.document });
      pending.resolve();
      await settleReaderMicrotasks();
      const keep = change !== 'blur' && change !== 'multi';
      expect(state.selectedAnnotationIDs).toEqual(keep ? target : target.slice(1));
      expect(h.clearHostSelection).toHaveBeenCalledTimes(keep ? 0 : 1);
      expect(indicator.textContent).not.toContain('Deleted');
      session.dispose();
    },
  );

  it('preserves a newer Zotero-selected annotation when deletion is pending', async () => {
    const h = createDeletion(true);
    const newerAnnotation = { ...h.annotation, key: 'ANN-2' };
    h.annotations.push(newerAnnotation);
    let finishErase!: () => void;
    h.eraseTx.mockImplementation(() => {
      h.events.push('erase');
      return new Promise<void>((resolve) => {
        finishErase = () => resolve();
      });
    });

    pressDelete(h.created.session);
    const state = h.created.reader._internalReader?._state;
    if (!state) throw new Error('Expected Reader selection state');
    Reflect.set(state, 'selectedAnnotationIDs', [newerAnnotation.key]);
    finishErase();

    await vi.waitFor(() =>
      expect(h.created.indicator.textContent).toBe('✓ Deleted Reader annotation · 1'),
    );

    expect(h.clearHostSelection).not.toHaveBeenCalled();
    expect(state.selectedAnnotationIDs).toEqual([newerAnnotation.key]);
    h.created.session.dispose();
  });

  it('preserves a newer Neo fallback annotation when deletion is pending', async () => {
    const h = createDeletion(true);
    const newerAnnotation = { ...h.annotation, key: 'ANN-2' };
    const lastAnnotation = { ...h.annotation, key: 'ANN-3' };
    h.annotations.push(newerAnnotation, lastAnnotation);
    const state = h.created.reader._internalReader?._state;
    if (!state) throw new Error('Expected Reader selection state');
    h.clearHostSelection.mockImplementation((keys) =>
      Reflect.set(state, 'selectedAnnotationIDs', [...keys]),
    );

    let finishErase!: () => void;
    h.eraseTx.mockImplementation(() => {
      h.events.push('erase');
      return new Promise<void>((resolve) => {
        finishErase = () => resolve();
      });
    });
    pressDelete(h.created.session);
    h.created.session.focusAndHandle(readerKey(']').event);
    h.created.session.focusAndHandle(readerKey('a').event);
    expect(h.clearHostSelection).toHaveBeenLastCalledWith([newerAnnotation.key]);
    const callsAfterSelectingNewer = h.clearHostSelection.mock.calls.length;
    Reflect.set(state, 'selectedAnnotationIDs', []);
    h.annotations.shift();
    finishErase();

    await settleReaderMicrotasks();

    expect(h.clearHostSelection).toHaveBeenCalledTimes(callsAfterSelectingNewer);
    h.created.session.focusAndHandle(readerKey(']').event);
    h.created.session.focusAndHandle(readerKey('a').event);
    expect(h.clearHostSelection).toHaveBeenLastCalledWith([lastAnnotation.key]);
    h.created.session.dispose();
  });

  it('preserves Reader selection if Zotero rejects annotation deletion', async () => {
    const h = createDeletion(true, true);
    pressDelete(h.created.session);
    await vi.waitFor(() =>
      expect(h.created.indicator.textContent).toBe('✗ Unable to delete Reader annotation · 1'),
    );

    expect(h.events).toEqual(['erase']);
    expect(h.clearHostSelection).not.toHaveBeenCalled();
    expect(h.created.debug).toContain('delete Reader annotation failed: Error: blocked');
    h.created.session.dispose();
  });
});

describe('reader Space-leader key guide', () => {
  it('updates nested prefixes, returns with Backspace, and closes on invalid input or Escape', () => {
    vi.useFakeTimers();
    const created = createHistorySession();

    created.session.focusAndHandle(readerKey(' ').event);
    expect(created.bodyChildren).toHaveLength(0);
    vi.advanceTimersByTime(KEY_GUIDE_CONFIG.defaultDelayMs);
    expect(created.bodyChildren).toHaveLength(1);
    expect(created.bodyChildren[0]?.id).toBe('zotero-neo-key-guide');

    created.session.focusAndHandle(readerKey('f').event);
    expect(created.bodyChildren).toHaveLength(1);
    const backspace = readerKey('Backspace');
    created.session.focusAndHandle(backspace.event);
    expect(created.bodyChildren).toHaveLength(1);
    expect(backspace.preventDefault).toHaveBeenCalledOnce();

    created.session.focusAndHandle(readerKey('x').event);
    expect(created.bodyChildren).toHaveLength(0);

    created.session.focusAndHandle(readerKey(' ').event);
    vi.advanceTimersByTime(KEY_GUIDE_CONFIG.defaultDelayMs);
    const escape = readerKey('Escape');
    created.session.focusAndHandle(escape.event);
    expect(created.bodyChildren).toHaveLength(0);
    expect(escape.preventDefault).toHaveBeenCalledOnce();
    created.session.dispose();
  });
});
describe('Reader command palette', () => {
  it.each(['document', 'view', 'reattached view', 'split'] as const)(
    'refuses commands from a palette owned by a replaced %s',
    (replacement) => {
      const palette = vi.fn<ReaderMainOperations['openCommandPalette']>();
      const zoomIn = vi.fn();
      const created = createHistorySession({ zoomIn }, {}, DEFAULT_BINDINGS, palette);
      const { session, reader, pdfWindow } = created;
      const internal = reader._internalReader!;
      const original = internal._primaryView;
      try {
        session.focusAndHandle(readerKey(':').event);
        const old = palette.mock.calls[0]![1];
        if (replacement === 'document')
          Reflect.set(pdfWindow, 'document', { ...pdfWindow.document });
        else if (replacement === 'split') {
          const secondary = { ...pdfWindow } as PdfWindow;
          Reflect.set(internal, '_secondaryView', { _iframeWindow: secondary });
          Reflect.set(internal, '_lastViewPrimary', false);
          Reflect.set(Services.focus, 'focusedWindow', secondary);
        } else {
          Reflect.set(internal, '_primaryView', { _iframeWindow: pdfWindow });
          if (replacement === 'reattached view') {
            created.intervalTasks[0]!();
            Reflect.set(internal, '_primaryView', original);
            created.intervalTasks[0]!();
          }
        }
        old.execute('zoomIn', 0);
        expect(zoomIn).not.toHaveBeenCalled();
        expect(old.actionsTagsTarget?.isCurrent()).toBe(false);
        expect(old.isCurrent?.()).toBe(false);
        session.focusAndHandle(readerKey(':').event);
        palette.mock.calls[1]![1].execute('zoomIn', 0);
        expect(zoomIn).toHaveBeenCalledOnce();
      } finally {
        session.dispose();
      }
    },
  );

  it('opens from Reader Normal and preserves owner-specific operations', () => {
    const windowCommand = vi.fn();
    const zoomIn = vi.fn(function (this: InternalReaderRuntime) {
      expect(this._lastViewPrimary).toBe(false);
    });
    const paletteRef: { value: CommandPaletteContext | null } = { value: null };
    const created = createHistorySession(
      { _lastViewPrimary: false, zoomIn },
      { windowCommand },
      DEFAULT_BINDINGS,
      (_window, context) => {
        paletteRef.value = context;
      },
    );
    const secondary = { ...created.pdfWindow, focus: vi.fn() } as unknown as PdfWindow;
    Reflect.set(created.reader._internalReader!, '_secondaryView', { _iframeWindow: secondary });

    created.session.focusAndHandle(readerKey('3').event);
    const colon = readerKey(':');
    created.session.focusAndHandle(colon.event);
    expect(colon.preventDefault).toHaveBeenCalledOnce();
    const palette = paletteRef.value;
    if (!palette) throw new Error('Expected a Reader command palette context');
    expect(palette.commandWindow).toBe(secondary);
    expect(palette.mode).toBe('normal');
    expect(palette.actions).toContain('switchTab');
    expect(palette.actions).toContain('navigateBack');
    expect(palette.actions).toContain('navigateForward');
    expect(palette.actions).not.toContain('mainTrashItems');
    expect(palette.actions).not.toContain('mainOpenPDF');
    expect(palette.actions).not.toContain('mainActivate');

    palette.execute('zoomIn', 123);
    expect(zoomIn).toHaveBeenCalledOnce();
    palette.execute('mainTrashItems', 123);
    palette.execute('findAllItems', 123);
    expect(windowCommand).toHaveBeenCalledWith(created.reader._window, 'findAllItems', 1);

    Reflect.set(created.reader._internalReader!, '_primaryView', undefined);
    Reflect.set(created.reader._internalReader!, '_secondaryView', undefined);
    palette.execute('zoomIn', 123);
    expect(zoomIn).toHaveBeenCalledOnce();
    expect(windowCommand).toHaveBeenCalledOnce();
    Reflect.set(created.reader._internalReader!, '_primaryView', {
      _iframeWindow: created.pdfWindow,
    });
    created.session.dispose();
    palette.execute('zoomIn', 123);
    palette.execute('switchTab', 123);
    expect(zoomIn).toHaveBeenCalledOnce();
    expect(windowCommand).toHaveBeenCalledOnce();
  });
});
describe('Reader leader timer guards', () => {
  it.each(['count', 'chord', 'mark'] as const)(
    'does not complete a %s started in a different split when blur never arrives',
    (kind) => {
      const windowCommand = vi.fn();
      const created = createHistorySession(
        {},
        { windowCommand },
        {
          'reader-normal:q': 'nextTab',
          'reader-normal:zq': 'previousTab',
        },
      );
      const { session, reader, pdfWindow } = created;
      const internal = reader._internalReader!;
      const secondary = { ...pdfWindow, focus: vi.fn() } as PdfWindow;
      Reflect.set(internal, '_secondaryView', { _iframeWindow: secondary });
      created.intervalTasks[0]!();
      const press = (key: string) => session.focusAndHandle(readerKey(key).event);
      try {
        press(kind === 'count' ? '4' : kind === 'mark' ? 'm' : 'z');
        Reflect.set(internal, '_lastViewPrimary', false);
        Reflect.set(Services.focus, 'focusedWindow', secondary);
        press('q');
        expect(windowCommand).toHaveBeenCalledOnce();
        expect(windowCommand).toHaveBeenCalledWith(reader._window, 'nextTab', 1);
        expect(session.marks).toEqual({});
        press('z');
        press('q');
        expect(windowCommand).toHaveBeenLastCalledWith(reader._window, 'previousTab', 1);
      } finally {
        session.dispose();
      }
    },
  );

  it('executes only current ambiguous leader transitions', () => {
    vi.useFakeTimers();
    const windowCommand = vi.fn();
    const bindings: BindingMap = {
      'reader-normal:<Space>f': 'findAllItems',
      'reader-normal:<Space>ff': 'switchTab',
    };
    const created = createHistorySession({}, { windowCommand }, bindings);
    const press = (key: string): void => created.session.focusAndHandle(readerKey(key).event);

    press(' ');
    press('f');
    vi.advanceTimersByTime(KEY_GUIDE_CONFIG.idleTimeoutMs);
    expect(windowCommand).toHaveBeenCalledOnce();
    expect(windowCommand).toHaveBeenLastCalledWith(created.reader._window, 'findAllItems', 1);

    press(' ');
    press('f');
    press('z');
    vi.advanceTimersByTime(KEY_GUIDE_CONFIG.idleTimeoutMs);
    expect(windowCommand).toHaveBeenCalledOnce();

    press(' ');
    press('f');
    press('Escape');
    vi.advanceTimersByTime(KEY_GUIDE_CONFIG.idleTimeoutMs);
    expect(windowCommand).toHaveBeenCalledOnce();

    press(' ');
    press('f');
    press('Backspace');
    vi.advanceTimersByTime(KEY_GUIDE_CONFIG.idleTimeoutMs);
    expect(windowCommand).toHaveBeenCalledOnce();

    press(' ');
    press('f');
    created.session.dispose();
    vi.advanceTimersByTime(KEY_GUIDE_CONFIG.idleTimeoutMs);
    expect(windowCommand).toHaveBeenCalledOnce();
  });
  it.each(['view', 'document', 'split'] as const)(
    'does not send an ambiguous command to a replaced %s',
    (replacement) => {
      vi.useFakeTimers();
      const windowCommand = vi.fn();
      const bindings: BindingMap = {
        'reader-normal:<Space>f': 'findAllItems',
        'reader-normal:<Space>ff': 'switchTab',
      };
      const created = createHistorySession({}, { windowCommand }, bindings);
      created.session.focusAndHandle(readerKey(' ').event);
      created.session.focusAndHandle(readerKey('f').event);
      const internal = created.reader._internalReader!;
      if (replacement === 'view') {
        Reflect.set(internal, '_primaryView', { _iframeWindow: created.pdfWindow });
      } else if (replacement === 'document') {
        Reflect.set(created.pdfWindow, 'document', { ...created.pdfWindow.document });
      } else {
        const secondary = { ...created.pdfWindow } as PdfWindow;
        Reflect.set(internal, '_secondaryView', { _iframeWindow: secondary });
        Reflect.set(internal, '_lastViewPrimary', false);
        Reflect.set(Services.focus, 'focusedWindow', secondary);
      }
      vi.advanceTimersByTime(KEY_GUIDE_CONFIG.idleTimeoutMs);
      expect(windowCommand).not.toHaveBeenCalled();
      expect(created.session.input.keyBuffer).toEqual([]);
      created.session.dispose();
    },
  );

  it('retires an ambiguous command when the originating PDF loses focus', () => {
    vi.useFakeTimers();
    const windowCommand = vi.fn();
    const bindings: BindingMap = {
      'reader-normal:<Space>f': 'findAllItems',
      'reader-normal:<Space>ff': 'switchTab',
    };
    const created = createUnstartedHistorySession({}, { windowCommand }, bindings);
    const listeners = new Map<string, EventListener>();
    Reflect.set(created.pdfWindow, 'addEventListener', (type: string, listener: EventListener) => {
      listeners.set(type, listener);
    });
    created.session.start();
    created.session.focusAndHandle(readerKey(' ').event);
    created.session.focusAndHandle(readerKey('f').event);
    const blur = listeners.get('blur');
    if (!blur) throw new Error('Expected a PDF blur listener');
    blur({ type: 'blur', target: created.pdfWindow } as unknown as Event);
    expect(created.session.input.keyBuffer).toEqual([]);
    created.session.focusAndHandle(readerKey('f').event);
    expect(windowCommand).not.toHaveBeenCalled();
    vi.advanceTimersByTime(KEY_GUIDE_CONFIG.idleTimeoutMs);
    expect(windowCommand).not.toHaveBeenCalled();
    expect(created.session.input.keyBuffer).toEqual([]);
    created.session.dispose();
  });
  it('keeps counted leader cancellation while invalidating timed Reader commands on mode change', () => {
    vi.useFakeTimers();
    const windowCommand = vi.fn();
    const bindings = resolveBindings('{"reader-normal:g":"nextTab"}');
    const created = createHistorySession({}, { windowCommand }, bindings);
    Reflect.set(created.pdfWindow, 'getSelection', () => null);
    const press = (key: string): void => created.session.focusAndHandle(readerKey(key).event);
    press('3');
    press(' ');
    press('f');
    press('Backspace');
    press('Escape');
    expect(created.session.input.keyBuffer).toEqual([]);
    expect(created.session.input.countBuffer).toBe('');
    press('L');
    expect(windowCommand).toHaveBeenCalledWith(created.reader._window, 'nextTab', 1);

    press('3');
    press('g');
    expect(created.session.input.keyBuffer).toEqual(['g']);
    created.session.acceptSelectionParams({ annotation: {} });
    expect(created.session.mode).toBe('visual');
    expect(created.session.input.keyBuffer).toEqual([]);
    expect(created.session.input.countBuffer).toBe('');
    vi.advanceTimersByTime(800);
    expect(windowCommand).toHaveBeenCalledOnce();
    const visualDigit = readerKey('3');
    created.session.focusAndHandle(visualDigit.event);
    expect(visualDigit.preventDefault).not.toHaveBeenCalled();
    expect(created.session.input.countBuffer).toBe('');
    created.session.dispose();
  });

  it('claims every mark label exactly once and keeps missing-mark feedback after guide cleanup', () => {
    vi.useFakeTimers();
    const h = createUnstartedHistorySession();
    const view = h.reader._internalReader!._primaryView!;
    const native = vi.fn();
    view._onKeyDown = native;
    h.session.start();
    const press = (keys: string) => {
      for (const key of keys) {
        const input = readerKey(key);
        view._onKeyDown?.(input.event);
        h.session.focusAndHandle(input.event);
        expect(input.preventDefault).toHaveBeenCalledOnce();
      }
      expect(h.session.input.keyBuffer).toEqual([]);
      expect(h.session.input.countBuffer).toBe('');
    };
    try {
      for (const label of '0123456789abcdefghijklmnopqrstuvwxyz') {
        press(`m${label}`);
        expect(Object.keys(h.session.marks)).toEqual([label]);
        press(`3dm${label}`);
        expect(Object.keys(h.session.marks)).toEqual([]);
        press('`' + label);
        vi.advanceTimersByTime(1200);
        expect(h.session.state.indicator?.hidden).toBe(false);
        expect(h.session.state.indicator?.textContent).toContain(`mark ${label} not set`);
      }
      press('m0m9dM');
      expect(Object.keys(h.session.marks)).toEqual([]);
      expect(native).not.toHaveBeenCalled();
    } finally {
      h.session.dispose();
    }
  });

  it.each(['m1', '`1', 'dm1', 'dM', 'dMx', 'dm1x', 'm1x'])(
    'uses the configured %s path without mutating unrelated marks',
    (sequence) => {
      const zoomIn = vi.fn();
      const h = createHistorySession(
        { zoomIn },
        {},
        {
          ...DEFAULT_BINDINGS,
          [`reader-normal:${sequence}`]: 'zoomIn',
        },
      );
      const press = (keys: string) => {
        for (const key of keys) h.session.focusAndHandle(readerKey(key).event);
      };
      try {
        press('m2');
        const saved = h.session.marks['2'];
        expect(saved).toBeDefined();
        press(sequence);
        expect(zoomIn).toHaveBeenCalledOnce();
        expect(h.session.marks).toEqual({ '2': saved });
        press('dm2');
        expect(Object.keys(h.session.marks)).toEqual([]);
      } finally {
        h.session.dispose();
      }
    },
  );

  it('renders each count and the non-leader guides of both Reader modes', () => {
    vi.useFakeTimers();
    const h = createHistorySession();
    const press = (key: string) => h.session.focusAndHandle(readerKey(key).event);
    try {
      for (const value of ['1', '12', '120']) {
        press(value.at(-1)!);
        expect(h.indicator.textContent?.endsWith(value)).toBe(true);
      }
      for (const prefix of [']', 'z']) {
        if (prefix === 'z') h.session.acceptSelectionParams({ annotation: {} });
        press(prefix);
        vi.advanceTimersByTime(KEY_GUIDE_CONFIG.defaultDelayMs);
        expect(h.bodyChildren.some((el) => el.id === 'zotero-neo-key-guide')).toBe(true);
        press('Escape');
        expect(h.bodyChildren.some((el) => el.id === 'zotero-neo-key-guide')).toBe(false);
      }
    } finally {
      h.session.dispose();
    }
  });

  it('expires pending Reader mark keys without leaving input or timers behind', () => {
    vi.useFakeTimers();
    const created = createHistorySession();
    const press = (key: string): void => created.session.focusAndHandle(readerKey(key).event);
    press('m');
    expect(created.session.input.keyBuffer).toEqual(['m']);
    vi.advanceTimersByTime(1200);
    expect(created.session.input.keyBuffer).toEqual([]);
    press('d');
    press('m');
    expect(created.session.input.keyBuffer).toEqual(['d', 'm']);
    vi.advanceTimersByTime(1200);
    expect(created.session.input.keyBuffer).toEqual([]);
    expect(created.session.input.countBuffer).toBe('');
    created.session.dispose();
  });

  it('preserves m, backtick, and dm mark grammar across a superseded d timeout', () => {
    vi.useFakeTimers();
    const created = createHistorySession();
    const press = (key: string): void => created.session.focusAndHandle(readerKey(key).event);
    press('m');
    press('a');
    expect(created.session.marks.a).toBeDefined();
    expect(created.session.input.keyBuffer).toEqual([]);
    press('`');
    expect(created.session.input.keyBuffer).toEqual(['`']);
    press('z');
    expect(created.indicator.textContent).toBe('✗ mark z not set');
    expect(created.session.input.keyBuffer).toEqual([]);

    press('d');
    vi.advanceTimersByTime(600);
    press('m');
    vi.advanceTimersByTime(600);
    expect(created.session.input.keyBuffer).toEqual(['d', 'm']);
    press('a');
    expect(created.session.marks.a).toBeUndefined();
    expect(created.session.input.keyBuffer).toEqual([]);
    vi.advanceTimersByTime(1200);
    expect(created.session.input.keyBuffer).toEqual([]);
    created.session.dispose();
  });

  it('deactivates Reader interaction back to Normal and clears pending input', () => {
    const created = createHistorySession();
    created.session.acceptSelectionParams({ annotation: {} });
    created.session.focusAndHandle(readerKey('z').event);
    expect(created.session.input.keyBuffer).toEqual(['z']);

    created.session.deactivateInteraction();

    expect(created.session.mode).toBe('normal');
    expect(created.session.input.keyBuffer).toEqual([]);
    expect(created.session.input.countBuffer).toBe('');
    created.session.dispose();
  });

  it('keeps bare passthrough native and Escape releases input back to Surface commands', async () => {
    const originalKeyDown = vi.fn();
    const created = createUnstartedHistorySession();
    const view = created.reader._internalReader?._primaryView;
    if (!view) throw new Error('Expected Reader PDF view');
    view._onKeyDown = originalKeyDown;
    Reflect.set(created.reader, '_iframeWindow', undefined);
    created.session.start();
    created.session.state.indicator = created.indicator;
    created.session.focusAndHandle(readerKey('i').event);
    expect(created.session.mode).toBe('normal');
    expect(created.indicator.textContent).toBe('-- NATIVE --');
    const native = readerKey('f');
    created.session.focusAndHandle(native.event);
    expect(native.preventDefault).not.toHaveBeenCalled();
    view._onKeyDown?.(native.event);
    expect(originalKeyDown).toHaveBeenCalledWith(native.event);
    view._onKeyDown?.(readerKey('Escape').event);
    expect(originalKeyDown).toHaveBeenCalledOnce();
    const escape = readerKey('Escape');
    created.session.focusAndHandle(escape.event);
    expect(escape.preventDefault).toHaveBeenCalledOnce();
    const prefix = readerKey(' ');
    created.session.focusAndHandle(prefix.event);
    expect(prefix.preventDefault).toHaveBeenCalledOnce();
    created.session.focusAndHandle(readerKey('Escape').event);
    await Promise.resolve();
    await Promise.resolve();
    expect(created.session.mode).toBe('normal');
    expect(created.session.input.keyBuffer).toEqual([]);
    expect(created.session.input.countBuffer).toBe('');
    created.session.dispose();
  });
  it('keeps composing Escape and Backspace outside Reader prefix and native-owner commands', () => {
    const created = createHistorySession();
    created.session.focusAndHandle(readerKey(' ').event);
    const escape = readerKey('Escape', { isComposing: true });
    const backspace = readerKey('Backspace', { keyCode: 229 });
    created.session.focusAndHandle(escape.event);
    created.session.focusAndHandle(backspace.event);
    expect(escape.preventDefault).not.toHaveBeenCalled();
    expect(backspace.preventDefault).not.toHaveBeenCalled();
    expect(created.session.input.keyBuffer).toEqual([' ']);
    created.session.focusAndHandle(readerKey('Escape').event);
    expect(created.session.input.keyBuffer).toEqual([]);

    created.session.focusAndHandle(readerKey('i').event);
    const insertEscape = readerKey('Escape', { isComposing: true });
    created.session.focusAndHandle(insertEscape.event);
    expect(insertEscape.preventDefault).not.toHaveBeenCalled();
    const native = readerKey('j');
    created.session.focusAndHandle(native.event);
    expect(native.preventDefault).not.toHaveBeenCalled();
    created.session.dispose();
  });
});

describe('Reader native passthrough ownership', () => {
  function startReaderDocumentKeydown(created: ReaderDocumentKeydownHarness, frame?: Document) {
    const listeners = new Map<string, EventListener[]>();
    const document = Object.assign(
      frame ?? { ...created.readerWindow.document, activeElement: null },
      {
        addEventListener: (type: string, listener: EventListener) => {
          const entries = listeners.get(type) ?? [];
          entries.push(listener);
          listeners.set(type, entries);
        },
        removeEventListener: () => {},
      },
    );
    Reflect.set(created.reader, '_iframeWindow', { document });
    created.session.start();
    return {
      document: document as unknown as Document,
      dispatch(event: Event) {
        for (const listener of listeners.get(event.type || 'keydown') ?? []) listener(event);
      },
    };
  }

  function nativeSidebarTarget(
    document: Document,
    localName = 'div',
    insideOutline = false,
    pane?: 'outline' | 'marks' | 'annotations' | 'thumbnails',
  ): Element {
    const sidebarContainer = {};
    const outlineView = {};
    return {
      tagName: localName.toUpperCase(),
      localName,
      ownerDocument: document,
      isConnected: true,
      closest: (selector: string) => {
        if (selector === '#sidebarContainer') return sidebarContainer;
        if (insideOutline && selector.split(',').some((part) => part.trim() === '#outlineView'))
          return outlineView;
        if (
          pane &&
          selector
            .split(',')
            .some(
              (part) => part.trim() === `#${pane === 'marks' ? 'zv-reader-marks' : `${pane}View`}`,
            )
        )
          return {};
        return null;
      },
    } as unknown as Element;
  }

  it.each(
    (['pdf', 'outline', 'marks', 'annotations', 'thumbnails'] as const).flatMap((pane) =>
      [false, true].map((secondary) => ({ pane, secondary })),
    ),
  )(
    'traverses document headings from live PDF position in $pane (secondary=$secondary), preserving native hard history',
    async ({ pane, secondary }) => {
      const execution = navigationHistoryPort();
      const created = createUnstartedHistorySession(
        {},
        { navigationForReader: () => execution.port },
      );
      const primary = attachNativeReaderHistory(created);
      const primaryNavigate = vi.fn();
      Reflect.set(primary.view, 'navigate', primaryNavigate);
      let native = primary;
      if (secondary) {
        const pdfWindow = { ...created.pdfWindow, focus: vi.fn() } as unknown as PdfWindow;
        const view = { _iframeWindow: pdfWindow };
        Reflect.set(created.reader._internalReader!, '_secondaryView', view);
        Reflect.set(created.reader._internalReader!, '_lastViewPrimary', false);
        native = attachNativeReaderHistory({
          pdfWindow,
          reader: { ...created.reader, _internalReader: { _primaryView: view } } as ReaderRuntime,
          ownerWindow: created.ownerWindow,
        });
        primary.viewer._location = { pageNumber: 6, top: 500, left: 0 };
      }
      // PDF.js update reports PDF coordinates, not the container's CSS scroll offset.
      native.viewer.update.mockImplementation(() => {
        native.viewer._location = {
          pageNumber: native.viewer.currentPageNumber,
          top: 1000 - (native.container.scrollTop % 1000),
          left: 0,
        };
      });
      const location = (pageIndex: number, top: number) => ({
        position: { pageIndex, rects: [[0, top, 0, top]] },
      });
      const state = {
        sidebarOpen: pane !== 'pdf',
        sidebarView: (pane === 'annotations' || pane === 'thumbnails' ? pane : 'outline') as
          | 'outline'
          | 'annotations'
          | 'thumbnails',
        outline: [
          { title: 'Introduction', location: location(0, 700) },
          { title: 'Related Work', location: location(0, 400), matched: false },
          { title: '5 Experiments', active: true, expanded: false, location: location(5, 700) },
        ],
      };
      Reflect.set(created.reader._internalReader!, '_state', state);
      const navigate = vi.fn(async (request: { position: ReaderLinkPosition }) => {
        native.viewer._location = {
          pageNumber: request.position.pageIndex + 1,
          top: Math.round(request.position.rects[0][1]),
          left: 0,
        };
        native.viewer.currentPageNumber = native.viewer._location.pageNumber;
        native.container.scrollTop =
          request.position.pageIndex * 1000 + 1000 - native.viewer._location.top;
        await native.view._pushHistoryPoint?.();
      });
      Reflect.set(native.view, 'navigate', navigate);
      // Give the sidebar a real outline container. Dispatch from the section
      // it mounted, not a node that merely claims the same ID via closest().
      const { JSDOM } = require('jsdom') as {
        JSDOM: new (html: string) => { window: Window };
      };
      const { window } = new JSDOM(`<!doctype html><div id="sidebarContainer">
        <div><div id="outlineView" tabindex="-1"></div></div>
        <div id="annotationsView" tabindex="-1"></div>
        <div id="thumbnailsView" tabindex="-1"></div></div>`);
      const bridge = startReaderDocumentKeydown(created, window.document);
      const target =
        pane === 'pdf'
          ? null
          : window.document.getElementById(pane === 'marks' ? 'zv-reader-marks' : `${pane}View`);
      if (pane !== 'pdf') {
        expect(target?.isConnected).toBe(true);
        target?.focus();
        expect(window.document.activeElement).toBe(target);
      }
      try {
        for (const token of [']', 's']) {
          const key = readerKey(token, { target });
          bridge.dispatch(key.event);
          expect(key.preventDefault).toHaveBeenCalledOnce();
        }
        await settleReaderMicrotasks();
        expect(navigate).toHaveBeenLastCalledWith(location(0, 400), {
          block: 'start',
          behavior: 'instant',
        });
        for (const token of ['[', 's']) bridge.dispatch(readerKey(token, { target }).event);
        await settleReaderMicrotasks();
        expect(navigate).toHaveBeenLastCalledWith(location(0, 700), {
          block: 'start',
          behavior: 'instant',
        });
        expect(navigate).toHaveBeenCalledTimes(2);
        expect(state.sidebarOpen).toBe(pane !== 'pdf');
        expect(state.sidebarView).toBe(
          pane === 'annotations' || pane === 'thumbnails' ? pane : 'outline',
        );
        expect(execution.history.locations).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              kind: 'reader',
              position: expect.objectContaining({ pageIndex: 0, top: 400 }),
            }),
            expect.objectContaining({
              kind: 'reader',
              position: expect.objectContaining({ pageIndex: 0, top: 700 }),
            }),
          ]),
        );
        expect(execution.intents).toEqual([]);
        if (secondary) expect(primaryNavigate).not.toHaveBeenCalled();
        expect(created.pdfWindow.focus).not.toHaveBeenCalled();
      } finally {
        created.session.dispose();
        window.close();
      }
    },
  );

  it.each(['input', 'textarea', 'composition'] as const)(
    'leaves document heading chords with the native %s owner and produces no history',
    async (owner) => {
      const execution = navigationHistoryPort();
      const created = createUnstartedHistorySession(
        {},
        { navigationForReader: () => execution.port },
      );
      const native = attachNativeReaderHistory(created);
      const navigate = vi.fn();
      Reflect.set(native.view, 'navigate', navigate);
      Reflect.set(created.reader._internalReader!, '_state', {
        sidebarOpen: true,
        sidebarView: 'outline',
        outline: [
          {
            title: 'Introduction',
            location: { position: { pageIndex: 1, rects: [[0, 700, 0, 700]] } },
          },
        ],
      });
      const bridge = startReaderDocumentKeydown(created);
      const target = nativeSidebarTarget(
        bridge.document,
        owner === 'composition' ? 'div' : owner,
        true,
      );
      Reflect.set(bridge.document, 'activeElement', target);
      try {
        for (const token of [']', 's', '[', 's']) {
          const key = readerKey(token, { target, isComposing: owner === 'composition' });
          bridge.dispatch(key.event);
          expect(key.preventDefault).not.toHaveBeenCalled();
        }
        await settleReaderMicrotasks();
        expect(navigate).not.toHaveBeenCalled();
        expect(execution.history.locations).toEqual([]);
        expect(execution.intents).toEqual([]);
      } finally {
        created.session.dispose();
      }
    },
  );

  it.each(['focusin', 'pointerdown', 'native key'] as const)(
    'retires a preserved exact-prefix PDF command on sidebar %s',
    (handoff) => {
      vi.useFakeTimers();
      const zoomIn = vi.fn();
      const created = createUnstartedHistorySession(
        { zoomIn },
        {},
        {
          ...DEFAULT_BINDINGS,
          'reader-normal:]': 'zoomIn',
        },
      );
      try {
        const bridge = startReaderDocumentKeydown(created);
        created.session.focusAndHandle(readerKey(']').event);
        expect(created.session.input.keyBuffer).toEqual([']']);
        const target = nativeSidebarTarget(bridge.document, 'input');
        Reflect.set(bridge.document, 'activeElement', target);
        const nativeKey = readerKey('j', { target });
        if (handoff === 'native key') bridge.dispatch(nativeKey.event);
        else bridge.dispatch({ type: handoff, target } as unknown as Event);
        expect(created.session.input.keyBuffer).toEqual([]);
        vi.advanceTimersByTime(1000);
        bridge.dispatch(nativeKey.event);
        expect(zoomIn).not.toHaveBeenCalled();
        expect(nativeKey.preventDefault).not.toHaveBeenCalled();
        expect(nativeKey.stopImmediatePropagation).not.toHaveBeenCalled();
      } finally {
        created.session.dispose();
        vi.useRealTimers();
      }
    },
  );

  it.each([
    { name: 'Annotations', sidebarView: 'annotations' },
    { name: 'Thumbnails', sidebarView: 'thumbnails' },
    { name: 'sidebar chrome', sidebarView: 'outline' },
  ])('yields native $name keys instead of executing PDF commands', ({ sidebarView }) => {
    const created = createUnstartedHistorySession();
    const scrollBy = vi.fn();
    Reflect.set(created.pdfWindow, 'PDFViewerApplication', {
      pdfViewer: { container: { scrollBy } },
    });
    Reflect.set(created.reader._internalReader!, '_state', {
      sidebarOpen: true,
      sidebarView,
    });
    const bridge = startReaderDocumentKeydown(created);
    const nativeTarget = nativeSidebarTarget(bridge.document);
    const nativeKey = readerKey('j', { target: nativeTarget });
    bridge.dispatch(nativeKey.event);

    expect(nativeKey.preventDefault).not.toHaveBeenCalled();
    expect(nativeKey.stopImmediatePropagation).not.toHaveBeenCalled();
    expect(scrollBy).not.toHaveBeenCalled();

    const foreignTarget = nativeSidebarTarget({} as Document);
    const pdfKey = readerKey('j', { target: foreignTarget });
    bridge.dispatch(pdfKey.event);
    expect(pdfKey.preventDefault).toHaveBeenCalledOnce();
    expect(scrollBy).toHaveBeenCalledOnce();
    created.session.dispose();
  });

  it('keeps forwarded native sidebar keys in their focused surface instead of the PDF', () => {
    const created = createHistorySession();
    const scrollBy = vi.fn();
    Reflect.set(created.pdfWindow, 'PDFViewerApplication', {
      pdfViewer: { container: { scrollBy } },
    });
    const target = nativeSidebarTarget(created.readerWindow.document);
    Reflect.set(created.readerWindow.document, 'activeElement', target);
    const key = readerKey('j', { target });
    created.session.focusAndHandle(key.event);

    expect(created.pdfWindow.focus).not.toHaveBeenCalled();
    expect(scrollBy).not.toHaveBeenCalled();
    expect(key.preventDefault).not.toHaveBeenCalled();
    expect(created.readerWindow.document.activeElement).toBe(target);
    created.session.dispose();
  });

  it('leaves native sidebar editable and composing keys unconsumed', () => {
    const created = createUnstartedHistorySession();
    const scrollBy = vi.fn();
    Reflect.set(created.pdfWindow, 'PDFViewerApplication', {
      pdfViewer: { container: { scrollBy } },
    });
    Reflect.set(created.reader._internalReader!, '_state', {
      sidebarOpen: true,
      sidebarView: 'outline',
    });
    const bridge = startReaderDocumentKeydown(created);
    const input = nativeSidebarTarget(bridge.document, 'input', true);
    Reflect.set(bridge.document, 'activeElement', input);
    const editable = readerKey('j', { target: input });
    bridge.dispatch(editable.event);

    const outlineTarget = nativeSidebarTarget(bridge.document, 'div', true);
    Reflect.set(bridge.document, 'activeElement', outlineTarget);
    const composing = readerKey('j', { target: outlineTarget, isComposing: true });
    bridge.dispatch(composing.event);

    expect(editable.preventDefault).not.toHaveBeenCalled();
    expect(editable.stopImmediatePropagation).not.toHaveBeenCalled();
    expect(composing.preventDefault).not.toHaveBeenCalled();
    expect(composing.stopImmediatePropagation).not.toHaveBeenCalled();
    expect(scrollBy).not.toHaveBeenCalled();
    created.session.dispose();
  });

  it('stops smooth motion and excludes grammar, overlays and direct commands while native input owns keys', () => {
    const zoomIn = vi.fn();
    const windowCommand = vi.fn();
    const openCommandPalette = vi.fn();
    const created = createHistorySession(
      { zoomIn },
      { windowCommand },
      DEFAULT_BINDINGS,
      openCommandPalette,
      smoothPreferences('follow'),
    );
    const container = { scrollBy: vi.fn() } as unknown as HTMLElement;
    Reflect.set(created.pdfWindow, 'PDFViewerApplication', { pdfViewer: { container } });
    created.session.focusAndHandle(readerKey('j').event);
    runSmoothFrame(created, 100);
    runSmoothFrame(created, 200);
    expect(container.scrollBy).toHaveBeenCalled();

    created.session.focusAndHandle(readerKey('i').event);
    const scrollCount = vi.mocked(container.scrollBy).mock.calls.length;
    for (const key of ['j', ' ', '3', 'f', '+']) {
      const native = readerKey(key);
      created.session.focusAndHandle(native.event);
      expect(native.preventDefault).not.toHaveBeenCalled();
      expect(native.stopImmediatePropagation).not.toHaveBeenCalled();
    }
    const history = controlKey('o');
    created.session.focusAndHandle(history.event);
    expect(history.preventDefault).not.toHaveBeenCalled();
    executeReaderAction(created.session, 'zoomIn', created.pdfWindow);
    executeReaderAction(created.session, 'openCommandPalette', created.pdfWindow);
    created.session.acceptSelectionParams({ annotation: { text: 'native selection' } });
    runSmoothFrame(created, 300);
    expect(container.scrollBy).toHaveBeenCalledTimes(scrollCount);
    expect(zoomIn).not.toHaveBeenCalled();
    expect(windowCommand).not.toHaveBeenCalled();
    expect(openCommandPalette).not.toHaveBeenCalled();
    expect(created.session.input.keyBuffer).toEqual([]);
    expect(created.session.input.countBuffer).toBe('');
    expect(created.bodyChildren).toEqual([]);
    created.session.dispose();
  });

  it('owns both split views but not another Reader and releases through Escape in either view', () => {
    const sibling = createHistorySession();
    const created = createUnstartedHistorySession();
    const primary = created.reader._internalReader?._primaryView;
    if (!primary) throw new Error('Expected primary Reader PDF view');
    const primaryHost = vi.fn();
    primary._onKeyDown = primaryHost;
    const secondaryHost = vi.fn();
    const secondaryListeners = new Map<string, EventListener>();
    const secondaryWindow = {
      document: {
        getElementById: () => null,
        querySelector: () => null,
        addEventListener: () => {},
        removeEventListener: () => {},
      },
      addEventListener: (type: string, listener: EventListener) =>
        secondaryListeners.set(type, listener),
      removeEventListener: (type: string) => secondaryListeners.delete(type),
      focus: vi.fn(),
      getSelection: () => null,
    } as unknown as PdfWindow;
    const secondary = { _iframeWindow: secondaryWindow, _onKeyDown: secondaryHost };
    Reflect.set(created.reader._internalReader ?? {}, '_secondaryView', secondary);
    Reflect.set(created.reader, '_iframeWindow', undefined);
    created.session.start();
    created.session.focusAndHandle(readerKey('i').event);

    const primaryNative = readerKey(' ');
    primary._onKeyDown?.(primaryNative.event);
    created.session.focusAndHandle(primaryNative.event);
    expect(primaryNative.preventDefault).not.toHaveBeenCalled();
    expect(primaryHost).toHaveBeenCalledWith(primaryNative.event);
    const secondaryNative = readerKey(' ');
    secondary._onKeyDown(secondaryNative.event);
    secondaryListeners.get('keydown')?.(secondaryNative.event);
    expect(secondaryNative.preventDefault).not.toHaveBeenCalled();
    expect(secondaryHost).toHaveBeenCalledWith(secondaryNative.event);
    const siblingPrefix = readerKey(' ');
    sibling.session.focusAndHandle(siblingPrefix.event);
    expect(siblingPrefix.preventDefault).toHaveBeenCalledOnce();

    const composing = readerKey('Escape', { keyCode: 229 });
    secondary._onKeyDown(composing.event);
    secondaryListeners.get('keydown')?.(composing.event);
    expect(composing.preventDefault).not.toHaveBeenCalled();
    expect(secondaryHost).toHaveBeenCalledWith(composing.event);
    const escape = readerKey('Escape');
    secondaryListeners.get('keydown')?.(escape.event);
    expect(escape.preventDefault).toHaveBeenCalledOnce();
    const resumed = readerKey(' ');
    created.session.focusAndHandle(resumed.event);
    expect(resumed.preventDefault).toHaveBeenCalledOnce();
    created.session.dispose();
    sibling.session.dispose();
    expect(primary._onKeyDown).toBe(primaryHost);
    expect(secondary._onKeyDown).toBe(secondaryHost);
    expect(secondaryListeners.size).toBe(0);
  });

  it.each(['deactivate', 'dispose'] as const)(
    'releases native ownership on %s without registering extra listeners or leaving host patches',
    (operation) => {
      const created = createUnstartedHistorySession();
      const addListener = vi.fn();
      const removeListener = vi.fn();
      Reflect.set(created.pdfWindow, 'addEventListener', addListener);
      Reflect.set(created.pdfWindow, 'removeEventListener', removeListener);
      const primary = created.reader._internalReader?._primaryView;
      if (!primary) throw new Error('Expected primary Reader PDF view');
      const nativeHost = vi.fn();
      primary._onKeyDown = nativeHost;
      Reflect.set(created.reader, '_iframeWindow', undefined);
      created.session.start();
      const listenerCount = addListener.mock.calls.length;
      created.session.focusAndHandle(readerKey('i').event);
      expect(addListener).toHaveBeenCalledTimes(listenerCount);

      if (operation === 'deactivate') {
        created.session.deactivateInteraction();
        const resumed = readerKey(' ');
        created.session.focusAndHandle(resumed.event);
        expect(resumed.preventDefault).toHaveBeenCalledOnce();
      }
      created.session.dispose();
      expect(removeListener).toHaveBeenCalledTimes(listenerCount);
      expect(primary._onKeyDown).toBe(nativeHost);
      const native = readerKey('j');
      primary._onKeyDown?.(native.event);
      expect(nativeHost).toHaveBeenCalledWith(native.event);
      expect(native.preventDefault).not.toHaveBeenCalled();
    },
  );
});

describe('Reader native annotation comment focus', () => {
  it.each(['focusout', 'close', 'busy'] as const)(
    'submits the full pending native comment before a Reader is lost (%s)',
    (exit) => {
      vi.useFakeTimers();
      const saved: string[] = ['w'];
      const queue = {
        _lastSaveTime: Date.now(),
        _unsavedAnnotations: new Map([['ANN-1', 'which sample']]),
        busy: exit === 'busy',
        async _triggerSaving() {
          if (this.busy || Date.now() - this._lastSaveTime < 1000) return;
          saved.push(...this._unsavedAnnotations.values());
          this._unsavedAnnotations.clear();
          this._lastSaveTime = Date.now();
        },
      };
      const created = createUnstartedHistorySession();
      Reflect.set(created.reader._internalReader!, '_annotationManager', queue);
      const dispatch = recordReaderDocumentEvents(created.readerWindow.document);
      created.session.start();
      const edit = configureNativeCommentSurface(created, [
        { id: 'ANN-1', type: 'highlight' },
      ]).mountInput('ANN-1');
      edit.focus();
      dispatch('keydown', readerKey('e', { target: edit }).event);
      expect(saved).toEqual(['w']);
      if (exit === 'close') created.session.dispose();
      else dispatch('focusout', { target: edit } as unknown as Event);
      if (queue.busy) {
        expect(saved).toEqual(['w']);
        queue.busy = false;
        void queue._triggerSaving();
      }
      expect(saved).toEqual(['w', 'which sample']);
      created.session.dispose();
      expect(saved).toHaveLength(2);
    },
  );

  it.each(['i', 'Enter'] as const)(
    'focuses the mounted native sidebar comment with Normal %s and leaves editing native',
    (key) => {
      vi.useFakeTimers();
      const created = createUnstartedHistorySession();
      const dispatch = recordReaderDocumentEvents(created.readerWindow.document);
      const native = configureNativeCommentSurface(
        created,
        [{ id: 'ANN-1', type: 'highlight' }],
        ['ANN-1'],
      );
      native.state.sidebarOpen = true;
      created.session.start();
      const command = readerKey(key);
      created.session.focusAndHandle(command.event);
      expect(command.preventDefault).toHaveBeenCalledOnce();
      const input = native.mountInput('ANN-1', 'sidebar');
      vi.advanceTimersByTime(25);
      expect(created.readerWindow.document.activeElement).toBe(input);
      expect(input.focus).toHaveBeenCalledOnce();
      expect(native.select).not.toHaveBeenCalled();
      expect(native.open).not.toHaveBeenCalled();

      for (const edit of [
        readerKey('i', { target: input }),
        readerKey('Process', { target: input, isComposing: true }),
        readerKey('Enter', { target: input }),
        readerKey('Escape', { target: input }),
      ]) {
        dispatch('keydown', edit.event);
        expect(edit.preventDefault).not.toHaveBeenCalled();
        expect(edit.stopImmediatePropagation).not.toHaveBeenCalled();
      }
      vi.advanceTimersByTime(250);
      expect(input.focus).toHaveBeenCalledOnce();
      created.session.dispose();
    },
  );

  it.each(['annotation', 'Reader'] as const)(
    'reports read-only %s without changing native selection or entering passthrough',
    (source) => {
      vi.useFakeTimers();
      const created = createHistorySession();
      const native = configureNativeCommentSurface(
        created,
        [{ id: 'ANN-1', type: 'highlight', readOnly: source === 'annotation' }],
        ['ANN-1'],
      );
      native.state.readOnly = source === 'Reader';
      const input = native.mountInput('ANN-1');
      created.session.focusAndHandle(readerKey('i').event);
      expect(created.indicator.textContent).toBe('The selected annotation is read-only.');
      expect(input.focus).not.toHaveBeenCalled();
      expect(native.select).not.toHaveBeenCalled();
      expect(native.open).not.toHaveBeenCalled();
      const next = readerKey(' ');
      created.session.focusAndHandle(next.event);
      expect(next.preventDefault).toHaveBeenCalledOnce();
      created.session.dispose();
    },
  );

  it('reports an unavailable native field once without attempting to refocus', () => {
    vi.useFakeTimers();
    const created = createHistorySession();
    const native = configureNativeCommentSurface(
      created,
      [{ id: 'ANN-1', type: 'highlight' }],
      ['ANN-1'],
    );
    created.session.focusAndHandle(readerKey('Enter').event);
    vi.advanceTimersByTime(2000);
    expect(created.indicator.textContent).toBe(
      'The native annotation comment field is unavailable.',
    );
    const input = native.mountInput('ANN-1');
    vi.advanceTimersByTime(100);
    expect(input.focus).not.toHaveBeenCalled();
    expect(native.open).toHaveBeenCalledOnce();
    created.session.dispose();
  });

  it('reports no selected annotation on Enter; i still admits native passthrough', () => {
    const created = createHistorySession();
    created.session.focusAndHandle(readerKey('Enter').event);
    expect(created.indicator.textContent).toBe('Select an annotation first');
    created.session.focusAndHandle(readerKey('i').event);
    const next = readerKey(' ');
    created.session.focusAndHandle(next.event);
    expect(next.preventDefault).not.toHaveBeenCalled();
    created.session.dispose();
  });

  it.each([
    'native selection change',
    'blur',
    'pane switch',
    'tab switch',
    'view replacement',
    'PDF document replacement',
    'Reader document replacement',
    'deactivation',
    'disposal',
  ] as const)('does not focus a delayed native mount after %s', (retirement) => {
    vi.useFakeTimers();
    const created = createUnstartedHistorySession({ _lastViewPrimary: true });
    const native = configureNativeCommentSurface(
      created,
      [{ id: 'ANN-1', type: 'highlight' }],
      ['ANN-1'],
    );
    const events = new Map<string, EventListener>();
    Reflect.set(created.pdfWindow, 'addEventListener', (type: string, listener: EventListener) =>
      events.set(type, listener),
    );
    created.session.start();
    const tabs = { selectedID: created.reader.tabID };
    Reflect.set(created.ownerWindow, 'Zotero_Tabs', tabs);
    created.session.focusAndHandle(readerKey('i').event);
    expect(native.open).toHaveBeenCalledOnce();
    switch (retirement) {
      case 'native selection change':
        native.state.selectedAnnotationIDs = [];
        break;
      case 'blur':
        events.get('blur')?.({ type: 'blur' } as Event);
        break;
      case 'pane switch':
        Reflect.set(created.reader._internalReader!, '_secondaryView', {
          _iframeWindow: { document: created.pdfWindow.document },
        });
        Reflect.set(created.reader._internalReader!, '_lastViewPrimary', false);
        break;
      case 'tab switch':
        tabs.selectedID = 'another-tab';
        break;
      case 'view replacement':
        Reflect.set(created.reader._internalReader!, '_primaryView', {
          _iframeWindow: created.pdfWindow,
        });
        break;
      case 'PDF document replacement':
        Reflect.set(created.pdfWindow, 'document', { ...created.pdfWindow.document });
        break;
      case 'Reader document replacement':
        Reflect.set(created.readerWindow, 'document', { ...created.readerWindow.document });
        break;
      case 'deactivation':
        created.session.deactivateInteraction();
        break;
      case 'disposal':
        created.session.dispose();
        break;
    }
    const input = native.mountInput('ANN-1');
    vi.advanceTimersByTime(75);
    expect(input.focus).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
    created.session.dispose();
  });

  it('never lets a superseded request focus the former annotation', () => {
    vi.useFakeTimers();
    const created = createHistorySession();
    const native = configureNativeCommentSurface(
      created,
      [
        { id: 'ANN-1', type: 'highlight' },
        { id: 'ANN-2', type: 'highlight' },
      ],
      ['ANN-1'],
    );
    created.session.focusAndHandle(readerKey('Enter').event);
    native.state.selectedAnnotationIDs = ['ANN-2'];
    created.session.focusAndHandle(readerKey('Enter').event);
    const former = native.mountInput('ANN-1');
    const current = native.mountInput('ANN-2');
    vi.advanceTimersByTime(25);
    expect(former.focus).not.toHaveBeenCalled();
    expect(current.focus).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
    created.session.dispose();
  });
});

describe('reader H/L tab and zh/zl pan defaults', () => {
  it('switches tabs horizontally, pans with counts, and leaves J/K native', () => {
    const windowCommand = vi.fn();
    const created = createHistorySession({}, { windowCommand });
    const container = { scrollBy: vi.fn() } as unknown as HTMLElement;
    Reflect.set(created.pdfWindow, 'PDFViewerApplication', {
      pdfViewer: { container },
    });

    const previousTab = readerKey('H');
    const nextTab = readerKey('L');
    created.session.focusAndHandle(previousTab.event);
    created.session.focusAndHandle(nextTab.event);
    expect(windowCommand).toHaveBeenNthCalledWith(1, created.reader._window, 'previousTab', 1);
    expect(windowCommand).toHaveBeenNthCalledWith(2, created.reader._window, 'nextTab', 1);
    expect(container.scrollBy).not.toHaveBeenCalled();

    created.session.focusAndHandle(readerKey('3').event);
    created.session.focusAndHandle(readerKey('z').event);
    const left = readerKey('h');
    created.session.focusAndHandle(left.event);
    expect(container.scrollBy).toHaveBeenCalledWith(-180, 0);
    expect(left.preventDefault).toHaveBeenCalledOnce();

    created.session.focusAndHandle(readerKey('2').event);
    created.session.focusAndHandle(readerKey('z').event);
    const right = readerKey('l');
    created.session.focusAndHandle(right.event);
    expect(container.scrollBy).toHaveBeenCalledWith(120, 0);
    expect(right.preventDefault).toHaveBeenCalledOnce();

    const oldPrevious = readerKey('J');
    const oldNext = readerKey('K');
    created.session.focusAndHandle(oldPrevious.event);
    created.session.focusAndHandle(oldNext.event);
    expect(oldPrevious.preventDefault).not.toHaveBeenCalled();
    expect(oldNext.preventDefault).not.toHaveBeenCalled();
    expect(windowCommand).toHaveBeenCalledTimes(2);
    created.session.dispose();
  });
});

describe('Reader smooth horizontal pan', () => {
  it('starts follow holds for zh/zl and consumes continuation repeats until keyup', () => {
    for (const [continuation, direction] of [
      ['h', -1],
      ['l', 1],
    ] as const) {
      const previousPage = vi.fn();
      const nextPage = vi.fn();
      const created = smoothSession('follow', {
        navigateToPreviousPage: previousPage,
        navigateToNextPage: nextPage,
      });

      created.session.focusAndHandle(readerKey('z').event);
      const first = readerKey(continuation);
      created.session.focusAndHandle(first.event);
      expect(created.container.scrollBy).toHaveBeenCalledWith(direction * 10, 0);
      expect(created.animationFrameTasks).toHaveLength(1);

      const repeat = readerKey(continuation);
      created.session.focusAndHandle(repeat.event);
      expect(repeat.preventDefault).toHaveBeenCalledOnce();
      expect(created.container.scrollBy).toHaveBeenCalledTimes(1);
      expect(previousPage).not.toHaveBeenCalled();
      expect(nextPage).not.toHaveBeenCalled();

      releaseSmoothHold(created, continuation);
      runSmoothFrame(created, 16);
      expect(created.container.scrollBy).toHaveBeenCalledTimes(1);
      created.session.dispose();
    }
  });

  it('invalidates an intervening leader timeout when a smooth hold repeats', () => {
    vi.useFakeTimers();
    const windowCommand = vi.fn();
    const bindings: BindingMap = { ...DEFAULT_BINDINGS, 'reader-normal:<Space>f': 'switchTab' };
    const created = smoothSession('follow', {}, bindings, { windowCommand });
    created.session.focusAndHandle(readerKey('j').event);
    created.session.focusAndHandle(readerKey(' ').event);
    created.session.focusAndHandle(readerKey('f').event);
    expect(created.session.input.keyBuffer).toEqual([' ', 'f']);
    const repeat = readerKey('j');
    created.session.focusAndHandle(repeat.event);
    expect(repeat.preventDefault).toHaveBeenCalledOnce();
    vi.advanceTimersByTime(KEY_GUIDE_CONFIG.idleTimeoutMs);
    expect(windowCommand).not.toHaveBeenCalled();
    expect(created.session.input.keyBuffer).toEqual([' ', 'f']);
    releaseSmoothHold(created, 'j');
    created.session.dispose();
  });

  it('keeps trapezoid release moving while repeat keydown does not restart the curve', () => {
    const created = smoothSession('trapezoid');
    created.session.focusAndHandle(readerKey('z').event);
    created.session.focusAndHandle(readerKey('l').event);
    expect(created.container.scrollBy).toHaveBeenNthCalledWith(1, 7.5, 0);

    runSmoothFrame(created, 16);
    expect(created.container.scrollBy).toHaveBeenCalledTimes(2);

    const repeat = readerKey('l');
    created.session.focusAndHandle(repeat.event);
    expect(repeat.preventDefault).toHaveBeenCalledOnce();
    expect(created.container.scrollBy).toHaveBeenCalledTimes(2);

    releaseSmoothHold(created, 'l');
    runSmoothFrame(created, 32);
    expect(created.container.scrollBy).toHaveBeenCalledTimes(3);
    created.session.dispose();
  });

  it('keeps counted chords and step mode as immediate discrete pan', () => {
    const counted = smoothSession('follow');
    counted.session.focusAndHandle(readerKey('3').event);
    counted.session.focusAndHandle(readerKey('z').event);
    counted.session.focusAndHandle(readerKey('h').event);
    expect(counted.container.scrollBy).toHaveBeenCalledWith(-180, 0);
    expect(counted.animationFrameTasks).toHaveLength(0);
    counted.session.focusAndHandle(readerKey('2').event);
    counted.session.focusAndHandle(readerKey('z').event);
    counted.session.focusAndHandle(readerKey('l').event);
    expect(counted.container.scrollBy).toHaveBeenCalledWith(120, 0);
    expect(counted.animationFrameTasks).toHaveLength(0);
    counted.session.dispose();

    const step = smoothSession('step');
    step.session.focusAndHandle(readerKey('z').event);
    step.session.focusAndHandle(readerKey('h').event);
    expect(step.container.scrollBy).toHaveBeenCalledWith(-60, 0);
    expect(step.animationFrameTasks).toHaveLength(0);
    step.session.focusAndHandle(readerKey('z').event);
    step.session.focusAndHandle(readerKey('l').event);
    expect(step.container.scrollBy).toHaveBeenCalledWith(60, 0);
    expect(step.animationFrameTasks).toHaveLength(0);
    step.session.dispose();
  });

  it('derives direct j/k and custom H/L scroll holds from their actions', () => {
    for (const [key, direction] of [
      ['j', 1],
      ['k', -1],
    ] as const) {
      const created = smoothSession('follow');
      const press = readerKey(key);
      created.session.focusAndHandle(press.event);
      expect(created.container.scrollBy).toHaveBeenCalledWith(0, direction * 10);
      expect(created.animationFrameTasks).toHaveLength(1);
      const repeat = readerKey(key);
      created.session.focusAndHandle(repeat.event);
      expect(repeat.preventDefault).toHaveBeenCalledOnce();
      expect(created.container.scrollBy).toHaveBeenCalledTimes(1);
      releaseSmoothHold(created, key);
      created.session.dispose();
    }

    const customBindings = {
      ...DEFAULT_BINDINGS,
      'reader-normal:H': 'scrollLeft',
      'reader-normal:L': 'scrollRight',
    } as BindingMap;
    for (const [key, direction] of [
      ['H', -1],
      ['L', 1],
    ] as const) {
      const created = smoothSession('follow', {}, customBindings);
      const press = readerKey(key);
      created.session.focusAndHandle(press.event);
      expect(created.container.scrollBy).toHaveBeenCalledWith(direction * 10, 0);
      expect(created.animationFrameTasks).toHaveLength(1);
      releaseSmoothHold(created, key);
      created.session.dispose();
    }

    const namedBindings = {
      ...DEFAULT_BINDINGS,
      'reader-normal:<Down>': 'scrollDown',
    } as BindingMap;
    const named = smoothSession('follow', {}, namedBindings);
    const down = readerKey('ArrowDown');
    named.session.focusAndHandle(down.event);
    expect(named.container.scrollBy).toHaveBeenCalledWith(0, 10);
    expect(named.animationFrameTasks).toHaveLength(1);
    releaseSmoothHold(named, 'ArrowDown');
    named.session.dispose();
  });
});
describe('reader split shortcuts', () => {
  it('uses the current Zotero reader split methods for Space-minus and Space-pipe', () => {
    const toggleHorizontalSplit = vi.fn();
    const toggleVerticalSplit = vi.fn();
    const created = createHistorySession({ toggleHorizontalSplit, toggleVerticalSplit });

    created.session.focusAndHandle(readerKey(' ').event);
    created.session.focusAndHandle(readerKey('-').event);
    created.session.focusAndHandle(readerKey(' ').event);
    created.session.focusAndHandle(readerKey('|').event);

    expect(toggleHorizontalSplit).toHaveBeenCalledOnce();
    expect(toggleVerticalSplit).toHaveBeenCalledOnce();
    created.session.dispose();
  });

  it('routes motions through Zotero active split state even when Gecko focus stays primary', () => {
    const zoomOut = vi.fn(function (this: InternalReaderRuntime) {
      expect(this._lastViewPrimary).toBe(true);
    });
    const zoomReset = vi.fn(function (this: InternalReaderRuntime) {
      expect(this._lastViewPrimary).toBe(false);
    });
    const created = createHistorySession({
      _state: { primary: true },
      _lastViewPrimary: true,
      zoomOut,
      zoomReset,
    });
    const internal = created.reader._internalReader ?? {};
    const focusView = vi.fn((primary = true) => {
      Reflect.set(internal, '_lastViewPrimary', primary);
      Reflect.set(internal, '_state', { primary });
    });
    Reflect.set(internal, 'focusView', focusView);
    const primaryScrollTo = vi.fn();
    const secondaryScrollTo = vi.fn();
    const primaryScrollBy = vi.fn();
    const secondaryScrollBy = vi.fn();
    Reflect.set(created.pdfWindow, 'PDFViewerApplication', {
      pdfViewer: {
        container: {
          clientHeight: 600,
          scrollHeight: 2400,
          scrollTo: primaryScrollTo,
          scrollBy: primaryScrollBy,
        } as unknown as HTMLElement,
      },
    });
    const secondary = {
      ...created.pdfWindow,
      focus: vi.fn(),
      PDFViewerApplication: {
        pdfViewer: {
          container: {
            clientHeight: 600,
            scrollHeight: 2400,
            scrollTo: secondaryScrollTo,
            scrollBy: secondaryScrollBy,
          } as unknown as HTMLElement,
        },
      },
    } as unknown as PdfWindow;
    Reflect.set(internal, '_secondaryView', { _iframeWindow: secondary });
    Reflect.set(internal, 'splitType', 'vertical');

    const right = controlKey('l');
    created.session.focusAndHandle(right.event);
    expect(focusView).toHaveBeenLastCalledWith(false);
    expect(right.preventDefault).toHaveBeenCalledOnce();

    created.session.focusAndHandle(readerKey('z').event);
    created.session.focusAndHandle(readerKey('0').event);
    expect(zoomReset).toHaveBeenCalledOnce();

    created.session.focusAndHandle(readerKey('G').event);
    expect(secondaryScrollTo).toHaveBeenCalledWith(0, 1800);
    expect(primaryScrollTo).not.toHaveBeenCalled();

    created.session.focusAndHandle(readerKey('j').event);
    created.session.focusAndHandle(readerKey('k').event);
    created.session.focusAndHandle(controlKey('d').event);
    created.session.focusAndHandle(controlKey('u').event);
    expect(secondaryScrollBy).toHaveBeenCalledTimes(4);
    expect(primaryScrollBy).not.toHaveBeenCalled();

    const rightEdge = controlKey('l');
    created.session.focusAndHandle(rightEdge.event);
    expect(focusView).toHaveBeenCalledTimes(1);
    expect(rightEdge.preventDefault).not.toHaveBeenCalled();

    created.session.focusAndHandle(controlKey('h').event);
    expect(focusView).toHaveBeenLastCalledWith(true);
    created.session.focusAndHandle(readerKey('-').event);
    expect(zoomOut).toHaveBeenCalledOnce();

    Reflect.set(internal, 'splitType', 'horizontal');
    created.session.focusAndHandle(controlKey('j').event);
    expect(focusView).toHaveBeenLastCalledWith(false);
    created.session.focusAndHandle(controlKey('k').event);
    expect(focusView).toHaveBeenLastCalledWith(true);
    created.session.dispose();
  });

  it('moves right from the reader into Zotero context notes when no split target exists', () => {
    const focusContext = vi.fn();
    const created = createHistorySession();
    Reflect.set(created.ownerWindow, 'ZoteroContextPane', { focus: focusContext });
    const right = controlKey('l');

    created.session.focusAndHandle(right.event);

    expect(focusContext).toHaveBeenCalledOnce();
    expect(right.preventDefault).toHaveBeenCalledOnce();
    const left = controlKey('h');
    created.session.focusAndHandle(left.event);
    expect(left.preventDefault).not.toHaveBeenCalled();
    created.session.dispose();
  });
});

describe('Reader category history execution', () => {
  it.each(['f', 't'])('cancels a pending ]%s before consuming older Back history', async (key) => {
    const windowCommand = vi.fn();
    const created = createUnstartedHistorySession({}, { windowCommand });
    const { view } = attachNativeReaderHistory(created);
    const state = { outline: null as ReaderNativeOutlineEntry[] | null };
    Reflect.set(created.reader._internalReader!, '_state', state);
    const loading = Promise.withResolvers<void>();
    const navigate = vi.fn();
    Reflect.set(view, 'setSidebarView', () => loading.promise);
    Reflect.set(view, 'navigate', navigate);
    try {
      created.session.start();
      for (const k of [']', key]) created.session.focusAndHandle(readerKey(k).event);
      await settleReaderMicrotasks();
      created.session.focusAndHandle(controlKey('Control').event);
      created.session.focusAndHandle(controlKey('o').event);
      expect(windowCommand).not.toHaveBeenCalled();
      state.outline = [
        {
          title: key === 'f' ? 'Figure 1: Workflow' : 'Table 1: Results',
          location: { position: { pageIndex: 1, rects: [[0, 792, 0, 792]] } },
        },
      ];
      loading.resolve();
      await settleReaderMicrotasks();
      expect(navigate).not.toHaveBeenCalled();
      created.session.focusAndHandle(controlKey('o').event);
      expect(windowCommand).toHaveBeenCalledExactlyOnceWith(
        created.reader._window,
        'navigateBack',
        1,
      );
    } finally {
      created.session.dispose();
    }
  });

  it('executes a first-use figure command through the live native loader and keeps its native hard history observation', async () => {
    const execution = navigationHistoryPort();
    const observeNativeHard = vi.fn((receipt: Parameters<NavigationPort['observeNativeHard']>[0]) =>
      execution.port.observeNativeHard(receipt),
    );
    const port: NavigationPort = { ...execution.port, observeNativeHard };
    const created = createUnstartedHistorySession({}, { navigationForReader: () => port });
    const native = attachNativeReaderHistory(created);
    const state = {
      sidebarOpen: false,
      sidebarView: 'annotations' as const,
      outline: null as ReaderNativeOutlineEntry[] | null,
    };
    Reflect.set(created.reader._internalReader!, '_state', state);
    const position = { pageIndex: 1, rects: [[0, 792, 0, 792]] };
    Reflect.set(native.view, 'setSidebarView', async () => {
      state.outline = [{ title: 'Figure 1 Workflow', location: { position }, items: [] }];
    });
    const navigate = vi.fn(async (request: { position: ReaderLinkPosition }) => {
      native.viewer.currentPageNumber = request.position.pageIndex + 1;
      native.viewer._location = {
        pageNumber: native.viewer.currentPageNumber,
        top: request.position.rects[0][1],
        left: 0,
      };
      native.container.scrollTop = 1200;
      await native.view._pushHistoryPoint?.();
    });
    Reflect.set(native.view, 'navigate', navigate);
    try {
      created.session.start();
      for (const key of [']', 'f']) created.session.focusAndHandle(readerKey(key).event);
      await vi.waitFor(() => expect(observeNativeHard).toHaveBeenCalledOnce());
      expect(navigate).toHaveBeenCalledExactlyOnceWith(
        { position },
        { block: 'start', behavior: 'instant' },
      );
      expect(state.sidebarOpen).toBe(false);
      expect(state.sidebarView).toBe('annotations');
      expect(observeNativeHard).toHaveBeenCalledOnce();
      expect(execution.history.locations).toHaveLength(2);
      expect(execution.intents).toEqual([]);
    } finally {
      created.session.dispose();
    }
  });
  it.each(['missing heading', 'missing PDF position'] as const)(
    'does not fabricate a navigation or history point for %s',
    async (failure) => {
      const execution = navigationHistoryPort();
      const created = createUnstartedHistorySession(
        {},
        { navigationForReader: () => execution.port },
      );
      const native = attachNativeReaderHistory(created);
      const navigate = vi.fn();
      Reflect.set(native.view, 'navigate', navigate);
      Reflect.set(created.reader._internalReader!, '_state', {
        outline:
          failure === 'missing heading'
            ? []
            : [
                {
                  title: 'Introduction',
                  location: { position: { pageIndex: 1, rects: [[0, 700, 0, 700]] } },
                },
              ],
      });
      if (failure === 'missing PDF position') Reflect.set(native.viewer, '_location', undefined);
      try {
        created.session.start();
        for (const key of [']', 's']) created.session.focusAndHandle(readerKey(key).event);
        await settleReaderMicrotasks();
        expect(navigate).not.toHaveBeenCalled();
        expect(execution.history.locations).toEqual([]);
        expect(execution.intents).toEqual([]);
      } finally {
        created.session.dispose();
      }
    },
  );

  it.each(['new key', 'deactivation', 'pointer input', 'focus loss'] as const)(
    'cannot jump after delayed native Outline loading and %s',
    async (input) => {
      const created = createUnstartedHistorySession();
      attachNativeReaderHistory(created);
      const internal = created.reader._internalReader!;
      const state = { outline: null as ReaderNativeOutlineEntry[] | null };
      Reflect.set(internal, '_state', state);
      const pending = Promise.withResolvers<void>();
      Reflect.set(internal._primaryView!, 'setSidebarView', () => pending.promise);
      const navigate = vi.fn();
      Reflect.set(internal._primaryView!, 'navigate', navigate);
      const pointers: EventListener[] = [];
      const blurs: EventListener[] = [];
      Reflect.set(
        created.pdfWindow,
        'addEventListener',
        (type: string, listener: EventListener) => {
          if (type === 'pointerdown') pointers.push(listener);
          if (type === 'blur') blurs.push(listener);
        },
      );
      try {
        created.session.start();
        for (const key of [']', 's']) created.session.focusAndHandle(readerKey(key).event);
        if (input === 'new key') created.session.focusAndHandle(readerKey('x').event);
        else if (input === 'deactivation') created.session.deactivateInteraction();
        else if (input === 'focus loss')
          for (const listener of blurs) listener({ type: 'blur' } as Event);
        else for (const listener of pointers) listener({ type: 'pointerdown' } as Event);
        state.outline = [
          {
            title: '1 Results',
            location: { position: { pageIndex: 1, rects: [[0, 792, 0, 792]] } },
            items: [],
          },
        ];
        pending.resolve();
        await settleReaderMicrotasks();
        expect(navigate).not.toHaveBeenCalled();
      } finally {
        created.session.dispose();
      }
    },
  );
});

describe('Reader mark history execution', () => {
  it('records one managed-final location for the completed scroll excursion', async () => {
    const execution = navigationHistoryPort();
    const created = createUnstartedHistorySession(
      {},
      { navigationForReader: () => execution.port },
    );
    const native = attachNativeReaderHistory(created);
    created.session.start();
    created.session.focusAndHandle(readerKey('m').event);
    created.session.focusAndHandle(readerKey('a').event);
    expect(created.session.marks.a).toBeDefined();
    native.container.scrollTop = 100;

    created.session.focusAndHandle(readerKey('`').event);
    created.session.focusAndHandle(readerKey('a').event);
    for (let turn = 0; turn < 8; turn += 1) {
      await Promise.resolve();
      created.animationFrameTasks.shift()?.();
    }
    await vi.waitFor(() => expect(execution.history.locations).toHaveLength(2));

    expect(execution.intents).toHaveLength(1);
    expect(execution.intents[0]).toMatchObject({
      kind: 'event',
      event: 'reader-mark.jump',
      surface: 'reader',
    });
    expect(
      execution.history.locations.map((location) =>
        location.kind === 'reader' ? location.position?.top : null,
      ),
    ).toEqual([100, 1_045]);
    expect(native.nativeHistory._currentLocation).toEqual(native.nativeLocation(0, 500));
    created.session.dispose();
  });

  it.each(['x', ' '])(
    'retires a pending annotation mark after ordinary/prefix input %j',
    async (key) => {
      const execution = navigationHistoryPort();
      const created = createUnstartedHistorySession(
        {},
        { navigationForReader: () => execution.port },
      );
      const native = attachNativeReaderHistory(created);
      const annotation = {
        key: 'ANN-1',
        annotationPosition: JSON.stringify({ pageIndex: 0, rects: [[0, 0, 0, 200]] }),
      };
      const attachment = {
        id: 42,
        libraryID: 1,
        isAttachment: () => true,
        getAnnotations: () => [annotation],
      };
      Reflect.set(globalThis, 'Zotero', {
        Items: { get: (id: number) => (id === 42 ? attachment : false) },
      });
      Reflect.set(created.reader._internalReader ?? {}, '_state', {
        selectedAnnotationIDs: [annotation.key],
      });
      const { promise: pendingPage, resolve: resolvePage } = Promise.withResolvers<{
        getViewport: () => { width: number; height: number };
      }>();
      Reflect.set(created.pdfWindow, 'PDFViewerApplication', {
        pdfViewer: native.viewer,
        pdfDocument: { getPage: () => pendingPage },
      });
      created.session.start();
      created.session.focusAndHandle(readerKey('m').event);
      created.session.focusAndHandle(readerKey('a').event);
      const mark = created.session.marks.a;
      if (!mark) throw new Error('Expected the saved mark');
      Reflect.set(mark, 'pageIndex', null);
      native.container.scrollTop = 100;

      created.session.focusAndHandle(readerKey('`').event);
      created.session.focusAndHandle(readerKey('a').event);
      const revision = execution.history.revision;
      created.session.focusAndHandle(readerKey(key).event);
      expect(execution.history.revision).toBe(revision);

      resolvePage({ getViewport: () => ({ width: 800, height: 1_000 }) });
      await settleReaderMicrotasks();

      expect(native.container.scrollTop).toBe(100);
      expect(execution.history.locations).toHaveLength(0);
      expect(native.nativeHistory._currentLocation).toEqual(native.nativeLocation(0, 500));
      created.session.dispose();
    },
  );
});

describe('Reader marks lifecycle', () => {
  it('preserves saved marks when Reader interaction is deactivated', () => {
    const created = createHistorySession();
    created.session.focusAndHandle(readerKey('m').event);
    created.session.focusAndHandle(readerKey('a').event);
    const savedMark = created.session.marks.a;
    expect(savedMark).toBeDefined();

    created.session.deactivateInteraction();

    expect(created.session.marks.a).toBe(savedMark);
    created.session.dispose();
  });
});

describe('Reader hint trigger safety', () => {
  it('does not confirm a label from a held trigger-key repeat', () => {
    const created = createHistorySession();
    const { navigate } = configureLinkView(created, [
      internalLink([10, 20, 80, 40], 1),
      internalLink([100, 20, 180, 40], 2),
      internalLink([200, 20, 280, 40], 3),
      internalLink([300, 20, 380, 40], 4),
    ]);
    created.session.focusAndHandle(readerKey('f').event);
    const hints = [...linkHintElements(created)];
    const repeated = readerKey('f');
    Reflect.set(repeated.event, 'repeat', true);
    created.session.focusAndHandle(repeated.event);
    expect(navigate).not.toHaveBeenCalled();
    expect(linkHintElements(created)).toEqual(hints);
    created.session.dispose();
  });
});

describe('PDF follow-link hints', () => {
  it('leaves composing Escape and label keys native without changing hints', () => {
    const created = createHistorySession();
    const { navigate } = configureLinkView(created, [internalLink([10, 10, 80, 30])]);
    created.session.focusAndHandle(readerKey('f').event);
    const hints = [...linkHintElements(created)];
    for (const event of [
      readerKey('Escape', { isComposing: true }),
      readerKey('a', { keyCode: 229 }),
      readerKey('Process'),
    ]) {
      created.session.focusAndHandle(event.event);
      expect(event.preventDefault).not.toHaveBeenCalled();
      expect(event.stopImmediatePropagation).not.toHaveBeenCalled();
      expect(linkHintElements(created)).toEqual(hints);
    }
    expect(navigate).not.toHaveBeenCalled();
    created.session.focusAndHandle(readerKey('a').event);
    expect(navigate).toHaveBeenCalledWith({ position: linkPosition([0, 0, 0, 0], 1) });
    created.session.dispose();
  });

  it("claims only its captured pane and never activates that pane's badge in another view", () => {
    const created = createUnstartedHistorySession();
    const primary = configureLinkView(created, [internalLink([10, 10, 80, 30], 7)]);
    const primaryHost = vi.fn();
    const secondaryHost = vi.fn();
    const secondaryNavigate = vi.fn();
    primary.view._onKeyDown = primaryHost;
    const secondaryWindow = {
      document: {
        getElementById: () => null,
        querySelector: () => null,
        addEventListener: () => {},
        removeEventListener: () => {},
      },
      focus: vi.fn(),
      addEventListener: () => {},
      removeEventListener: () => {},
    } as unknown as PdfWindow;
    const secondary = {
      _iframeWindow: secondaryWindow,
      _onKeyDown: secondaryHost,
      navigate: secondaryNavigate,
      getClientRectForPopup: (position: ReaderLinkPosition) => position.rects[0],
    };
    Reflect.set(created.reader._internalReader!, '_secondaryView', secondary);
    created.session.start();
    created.session.focusAndHandle(readerKey('f').event);
    primary.view._onKeyDown?.(readerKey('x').event);
    expect(primaryHost).not.toHaveBeenCalled();
    const native = readerKey('x').event;
    secondary._onKeyDown(native);
    expect(secondaryHost).toHaveBeenCalledExactlyOnceWith(native);

    Reflect.set(created.reader._internalReader!, '_lastViewPrimary', false);
    const other = readerKey('a');
    created.session.focusAndHandle(other.event);
    expect(other.preventDefault).not.toHaveBeenCalled();
    expect(primary.navigate).not.toHaveBeenCalled();
    expect(secondaryNavigate).not.toHaveBeenCalled();
    expect(linkHintElements(created)).toEqual([]);
    created.session.dispose();
  });

  it('retires hint ownership even when the live group cannot be removed', () => {
    const created = createUnstartedHistorySession();
    const { view } = configureLinkView(created, [
      internalLink([10, 10, 80, 30]),
      internalLink([100, 10, 180, 30]),
    ]);
    const native = vi.fn();
    view._onKeyDown = native;
    created.session.start();
    created.session.focusAndHandle(readerKey('f').event);
    const root = linkHintRoot(created);
    const badges = linkHintElements(created);
    const failure = new Error('live hint group removal failed');
    vi.mocked(root.remove).mockImplementationOnce(() => {
      throw failure;
    });
    try {
      created.session.focusAndHandle(readerKey('Escape').event);
      throw new Error('Expected cleanup to report the original failure');
    } catch (error) {
      expect(error).toBe(failure);
    }
    expect(linkHintElements(created)).toEqual(badges);
    const key = readerKey('x').event;
    view._onKeyDown?.(key);
    expect(native).toHaveBeenCalledExactlyOnceWith(key);
    root.remove();
    created.session.dispose();
  });

  it('releases a destroyed view without touching its dead hint group, cue or RAF boundary', () => {
    const created = createUnstartedHistorySession();
    const { view } = configureLinkView(created, [internalLink([10, 10, 80, 30])]);
    const originalKey = vi.fn();
    view._onKeyDown = originalKey;
    Reflect.set(created.reader, '_iframeWindow', undefined);
    created.session.start();
    Reflect.set(created.reader, '_iframeWindow', created.readerWindow);
    created.session.focusAndHandle(readerKey('f').event);
    created.session.focusAndHandle(readerKey('a').event);
    const cue = destinationCueElement(created)!;
    created.session.focusAndHandle(readerKey('f').event);
    const root = linkHintRoot(created);
    const dead = new Set<object>([created.pdfWindow, cue, root]);
    const utils = Reflect.get(globalThis, 'Components').utils;
    utils.isDeadWrapper = (value: object) => dead.has(value);
    for (const node of [cue, root]) {
      Object.defineProperty(node, 'remove', {
        get: () => {
          throw new Error('cannot access dead object');
        },
      });
    }
    Object.defineProperty(created.pdfWindow, 'cancelAnimationFrame', {
      get: () => {
        throw new Error('cannot access dead object');
      },
    });
    Reflect.set(created.reader._internalReader!, '_primaryView', undefined);
    created.intervalTasks[0]?.();
    const key = readerKey('x').event;
    view._onKeyDown?.(key);
    expect(originalKey).toHaveBeenCalledExactlyOnceWith(key);
    created.session.dispose();
    expect(view._onKeyDown).toBe(originalKey);
  });

  it('ignores a retired destination RAF and timer while a new cue awaits its own frame', () => {
    vi.useFakeTimers();
    const timers = vi.spyOn(globalThis, 'setTimeout');
    const created = createHistorySession();
    const second = {
      ...internalLink([60, 10, 90, 30], 2),
      destinationPosition: linkPosition([220, 240, 260, 280], 2),
    };
    configureLinkView(created, [internalLink([10, 10, 40, 30]), second]);
    created.session.focusAndHandle(readerKey('f').event);
    created.session.focusAndHandle(readerKey('a').event);
    const retiredFrame = created.animationFrameTasks.shift()!;
    const retiredTimer = timers.mock.calls.find(([, delay]) => delay === 2000)![0] as () => void;
    created.session.focusAndHandle(readerKey('f').event);
    created.session.focusAndHandle(readerKey('s').event);
    const currentCue = destinationCueElement(created)!;
    expect(currentCue.hidden).toBe(true);
    retiredFrame();
    expect(currentCue.hidden).toBe(true);
    retiredTimer();
    expect(destinationCueElement(created)).toBe(currentCue);
    created.animationFrameTasks.shift()?.();
    expect(currentCue.style.left).toBe('220px');
    expect(currentCue.hidden).toBe(false);
    created.session.dispose();
    timers.mockRestore();
  });

  it('does not report a retired navigation failure into a newer hint invocation', async () => {
    const created = createHistorySession();
    const configured = configureLinkView(created, [internalLink([10, 10, 80, 30])]);
    const pending = Promise.withResolvers<void>();
    configured.navigate.mockReturnValue(pending.promise);
    created.session.focusAndHandle(readerKey('f').event);
    created.session.focusAndHandle(readerKey('a').event);
    created.session.focusAndHandle(readerKey('f').event);
    const current = [...linkHintElements(created)];
    pending.reject(new Error('retired navigation failed'));
    await settleReaderMicrotasks();
    expect(created.debug).toEqual([]);
    expect(created.indicator.textContent).not.toBe('Link unavailable');
    expect(linkHintElements(created)).toEqual(current);
    created.session.dispose();
  });

  it('retires an activated link when its view is released after its badges were removed', async () => {
    const created = createUnstartedHistorySession();
    const configured = configureLinkView(created, [internalLink([10, 10, 80, 30])]);
    const pending = Promise.withResolvers<void>();
    configured.navigate.mockReturnValue(pending.promise);
    Reflect.set(created.reader, '_iframeWindow', undefined);
    created.session.start();
    Reflect.set(created.reader, '_iframeWindow', created.readerWindow);
    created.session.focusAndHandle(readerKey('f').event);
    created.session.focusAndHandle(readerKey('a').event);
    Reflect.set(created.reader._internalReader!, '_primaryView', undefined);
    created.intervalTasks[0]?.();
    pending.reject(new Error('released navigation failed'));
    await settleReaderMicrotasks();
    expect(created.debug).not.toContain(
      'reader follow link activation failed: Error: released navigation failed',
    );
    expect(created.indicator.textContent).not.toBe('Link unavailable');
    expect(destinationCueElement(created)).toBeNull();
    created.session.dispose();
  });

  it('clears the cue and retires pending activation on Reader deactivation', async () => {
    const created = createHistorySession();
    const configured = configureLinkView(created, [internalLink([10, 10, 80, 30])]);
    const pending = Promise.withResolvers<void>();
    configured.navigate.mockReturnValue(pending.promise);
    created.session.focusAndHandle(readerKey('f').event);
    created.session.focusAndHandle(readerKey('a').event);
    expect(destinationCueElement(created)).not.toBeNull();
    created.session.deactivateInteraction();
    expect(destinationCueElement(created)).toBeNull();
    pending.reject(new Error('deactivated navigation failed'));
    await settleReaderMicrotasks();
    expect(created.debug).toEqual([]);
    created.session.focusAndHandle(readerKey('f').event);
    expect(linkHintElements(created).map((badge) => badge.textContent)).toEqual(['A']);
    created.session.dispose();
  });

  it('follows visible links and shows Zotero-preview-style point and rectangle cues', () => {
    vi.useFakeTimers();
    const created = createHistorySession();
    const internal = internalLink([20, 30, 80, 50], 4);
    const external = externalLink([100, 120, 180, 140], 'https://example.com');
    const citation = citationLink([200, 200, 260, 220], 8, [300, 320, 380, 340]);
    const configured = configureLinkView(created, [
      internal,
      internal,
      external,
      citation,
      internalLink([900, 30, 950, 50]),
    ]);
    const open = readerKey('f');

    created.session.focusAndHandle(open.event);

    expect(linkHintElements(created).map((badge) => badge.textContent)).toEqual(['A', 'S', 'D']);
    expect(open.preventDefault).toHaveBeenCalledOnce();
    expect(open.stopImmediatePropagation).toHaveBeenCalledOnce();

    created.session.focusAndHandle(readerKey('a').event);
    expect(created.cloneInto).toHaveBeenNthCalledWith(
      1,
      { position: internal.destinationPosition },
      created.readerWindow,
    );
    expect(configured.navigate).toHaveBeenNthCalledWith(1, {
      position: internal.destinationPosition,
    });
    created.animationFrameTasks.shift()?.();
    const pointCue = destinationCueElement(created);
    expect(pointCue?.style.width).toBe('14px');
    expect(pointCue?.style.height).toBe('14px');
    expect(pointCue?.style.borderRadius).toBe('50%');

    created.session.focusAndHandle(readerKey('f').event);
    created.session.focusAndHandle(readerKey('s').event);
    expect(configured.openLink).toHaveBeenCalledWith('https://example.com');
    expect(destinationCueElement(created)).toBeNull();

    created.session.focusAndHandle(readerKey('f').event);
    created.session.focusAndHandle(readerKey('d').event);
    expect(created.cloneInto).toHaveBeenNthCalledWith(
      2,
      { position: citation.references[0]!.position },
      created.readerWindow,
    );
    expect(configured.navigate).toHaveBeenNthCalledWith(2, {
      position: citation.references[0]!.position,
    });
    created.animationFrameTasks.shift()?.();
    const rectangleCue = destinationCueElement(created);
    expect(rectangleCue?.style.left).toBe('300px');
    expect(rectangleCue?.style.top).toBe('320px');
    expect(rectangleCue?.style.width).toBe('80px');
    expect(rectangleCue?.style.height).toBe('20px');
    expect(rectangleCue?.style.borderRadius).toBe('0');

    vi.advanceTimersByTime(2000);
    expect(destinationCueElement(created)).toBeNull();
    expect(created.bodyChildren).toHaveLength(0);
    created.session.dispose();
  });

  it('records confirmed internal links under followLink origin and leaves external links unrecorded', async () => {
    const execution = navigationHistoryPort();
    const created = createUnstartedHistorySession(
      {},
      { navigationForReader: () => execution.port },
    );
    const native = attachNativeReaderHistory(created);
    const internal = internalLink([20, 30, 80, 50], 4);
    const external = externalLink([100, 120, 180, 140], 'https://example.com');
    const configured = configureLinkView(created, [internal, external]);
    const navigate = vi.fn((location: { readonly position: ReaderLinkPosition }) => {
      const pageNumber = location.position.pageIndex + 1;
      native.viewer.currentPageNumber = pageNumber;
      native.container.scrollTop = 700;
      native.viewer._location = { pageNumber, top: 700, left: 0 };
      return native.view._pushHistoryPoint?.();
    });
    const openLink = vi.fn();
    Reflect.set(configured.view, 'navigate', navigate);
    Reflect.set(configured.view, '_onOpenLink', openLink);
    created.session.start();

    created.session.focusAndHandle(readerKey('f').event);
    created.session.focusAndHandle(readerKey('a').event);
    for (let turn = 0; turn < 12; turn += 1) {
      await Promise.resolve();
      created.animationFrameTasks.shift()?.();
    }
    await vi.waitFor(() => expect(execution.history.locations).toHaveLength(2));

    expect(navigate).toHaveBeenCalledOnce();
    expect(execution.intents[0]).toMatchObject({
      kind: 'action',
      action: 'followLink',
      surface: 'reader',
      readerPath: 'internal-link',
    });
    expect(Object.isFrozen(execution.intents[0])).toBe(true);
    expect(
      execution.history.locations.map((location) =>
        location.kind === 'reader' ? location.position?.pageIndex : null,
      ),
    ).toEqual([0, 4]);

    created.session.focusAndHandle(readerKey('f').event);
    created.session.focusAndHandle(readerKey('s').event);

    expect(openLink).toHaveBeenCalledWith('https://example.com');
    expect(execution.intents[1]).toMatchObject({
      kind: 'action',
      action: 'followLink',
      surface: 'reader',
      readerPath: 'external-link',
    });
    expect(execution.history.locations).toHaveLength(2);
    created.session.dispose();
  });
  it('keeps a newer destination cue after an older confirmation rejects late', async () => {
    const created = createHistorySession();
    const first = internalLink([10, 10, 40, 30], 1);
    const second = {
      ...internalLink([60, 10, 90, 30], 2),
      destinationPosition: linkPosition([220, 240, 260, 280], 2),
    };
    const configured = configureLinkView(created, [first, second]);
    const { promise: pendingFirst, reject: rejectFirst } = Promise.withResolvers<void>();
    configured.navigate.mockReturnValueOnce(pendingFirst).mockResolvedValueOnce(undefined);

    created.session.focusAndHandle(readerKey('f').event);
    created.session.focusAndHandle(readerKey('a').event);
    created.session.focusAndHandle(readerKey('f').event);
    created.session.focusAndHandle(readerKey('s').event);
    const newerCue = destinationCueElement(created);
    expect(newerCue).not.toBeNull();
    while (created.animationFrameTasks.length) created.animationFrameTasks.shift()?.();
    expect(newerCue?.style.left).toBe('220px');

    rejectFirst(new Error('late old rejection'));
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    expect(destinationCueElement(created)).toBe(newerCue);
    expect(created.debug).toEqual([]);
    expect(created.indicator.textContent).not.toBe('Link unavailable');
    created.session.dispose();
  });
  it('uses the active secondary PDF view for split-reader navigation', () => {
    const created = createHistorySession();
    const primary = created.reader._internalReader?._primaryView;
    const internal = created.reader._internalReader;
    if (!primary || !internal) throw new Error('Expected reader views');
    const primaryWindow = {
      document: { ...created.pdfWindow.document },
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    } as unknown as Window;
    Reflect.set(primary, '_iframeWindow', primaryWindow);
    const navigate = vi.fn();
    const secondary = {
      _iframeWindow: created.pdfWindow,
      _pdfPages: { 0: { overlays: [internalLink([10, 10, 40, 30], 7)] } },
      getClientRectForPopup: (position: ReaderLinkPosition) => position.rects[0],
      navigate,
    } as ReaderViewRuntime;
    Reflect.set(internal, '_secondaryView', secondary);

    created.session.focusAndHandle(readerKey('f').event);
    created.session.focusAndHandle(readerKey('a').event);

    expect(navigate).toHaveBeenCalledWith({
      position: linkPosition([0, 0, 0, 0], 7),
    });
    created.session.dispose();
  });

  it('keeps more than one alphabet of hints reachable and cleans up on Backspace and Escape', () => {
    const created = createHistorySession();
    const overlays = Array.from({ length: 27 }, (_, index) =>
      internalLink(
        [
          10 + (index % 9) * 70,
          20 + Math.floor(index / 9) * 80,
          50 + (index % 9) * 70,
          40 + Math.floor(index / 9) * 80,
        ],
        index + 1,
      ),
    );
    const { navigate } = configureLinkView(created, overlays);

    created.session.focusAndHandle(readerKey('f').event);

    expect(new Set(linkHintElements(created).map((badge) => badge.textContent)).size).toBe(27);
    expect(linkHintElements(created).every((badge) => (badge.textContent ?? '').length === 2)).toBe(
      true,
    );

    created.session.focusAndHandle(readerKey('a').event);
    expect(navigate).not.toHaveBeenCalled();
    expect(linkHintElements(created).filter((badge) => !badge.hidden)).toHaveLength(26);

    created.session.focusAndHandle(readerKey('Backspace').event);
    expect(linkHintElements(created).every((badge) => !badge.hidden)).toBe(true);

    const escape = readerKey('Escape');
    created.session.focusAndHandle(escape.event);
    expect(linkHintElements(created)).toHaveLength(0);
    expect(created.bodyChildren).toHaveLength(0);
    expect(escape.preventDefault).toHaveBeenCalledOnce();
  });
  it('removes link hints when Zotero replaces their PDF view', () => {
    const created = createUnstartedHistorySession();
    configureLinkView(created, [internalLink([10, 10, 80, 30])]);
    Reflect.set(created.reader, '_iframeWindow', undefined);
    created.session.start();
    created.session.focusAndHandle(readerKey('f').event);
    expect(linkHintElements(created)).toHaveLength(1);

    Reflect.set(created.reader._internalReader ?? {}, '_primaryView', undefined);
    created.intervalTasks[0]?.();

    expect(linkHintElements(created)).toHaveLength(0);
    expect(created.bodyChildren).toHaveLength(0);
    created.session.dispose();
  });

  it.each(['external', 'internal'] as const)(
    'retires a failed %s activation without recording history and retains its original cause',
    async (kind) => {
      const history = navigationHistoryPort();
      const execute = vi.spyOn(history.port, 'execute');
      const created = createUnstartedHistorySession(
        {},
        { navigationForReader: () => history.port },
      );
      attachNativeReaderHistory(created);
      const original = new Error(`${kind} native failure`);
      const configured = configureLinkView(created, [
        kind === 'external'
          ? externalLink([10, 10, 80, 30], 'https://example.com')
          : internalLink([10, 10, 80, 30], 3),
      ]);
      if (kind === 'external')
        Reflect.set(configured.view, '_onOpenLink', () => {
          throw original;
        });
      else
        configured.navigate.mockImplementation(async () => {
          throw original;
        });
      created.session.start();
      created.session.focusAndHandle(readerKey('f').event);
      created.session.focusAndHandle(readerKey('a').event);
      const execution = execute.mock.results[0]?.value;
      if (!execution) throw new Error('Expected Reader navigation execution');
      const result = await execution.result;
      if (result.kind !== 'failed') throw new Error(`Expected failure, received ${result.kind}`);
      expect(result.error).toBe(original);
      expect(result.recorded).toBe(false);
      await settleReaderMicrotasks();
      expect(history.history.locations).toEqual([]);
      expect(linkHintElements(created)).toEqual([]);
      expect(destinationCueElement(created)).toBeNull();
      expect(created.diagnostics.some((message) => message.includes(original.message))).toBe(true);
      created.session.dispose();
    },
  );

  it.each(['empty', 'throwing'] as const)(
    'recovers real navigation and history after %s link discovery',
    async (kind) => {
      const history = navigationHistoryPort();
      const execute = vi.spyOn(history.port, 'execute');
      const created = createUnstartedHistorySession(
        {},
        { navigationForReader: () => history.port },
      );
      const native = attachNativeReaderHistory(created);
      const configured = configureLinkView(created, []);
      const original = new Error('native discovery failure');
      if (kind === 'throwing')
        Object.defineProperty(configured.view, '_pdfPages', {
          configurable: true,
          get: () => {
            throw original;
          },
        });
      created.session.start();
      created.session.focusAndHandle(readerKey('f').event);
      expect(linkHintElements(created)).toEqual([]);
      expect(history.history.locations).toEqual([]);
      if (kind === 'throwing')
        expect(created.diagnostics.some((message) => message.includes(original.message))).toBe(
          true,
        );
      Object.defineProperty(configured.view, '_pdfPages', {
        configurable: true,
        writable: true,
        value: { 0: { overlays: [internalLink([10, 10, 80, 30], 3)] } },
      });
      configured.navigate.mockImplementation(
        (location: { readonly position: ReaderLinkPosition }) => {
          native.viewer.currentPageNumber = location.position.pageIndex + 1;
          native.viewer._location = {
            pageNumber: native.viewer.currentPageNumber,
            top: 700,
            left: 0,
          };
          native.container.scrollTop = 700;
          return native.view._pushHistoryPoint?.();
        },
      );
      created.session.focusAndHandle(readerKey('f').event);
      created.session.focusAndHandle(readerKey('a').event);
      const execution = execute.mock.results[0]?.value;
      if (!execution) throw new Error('Expected confirmed native navigation');
      for (let turn = 0; turn < 12; turn++) {
        await Promise.resolve();
        created.animationFrameTasks.shift()?.();
      }
      const result = await execution.result;
      expect(result.kind).toBe('completed');
      expect(result.recorded).toBe(true);
      expect(
        history.history.locations.map((location) =>
          location.kind === 'reader' ? location.position?.pageIndex : null,
        ),
      ).toEqual([0, 3]);
      expect(native.viewer.currentPageNumber).toBe(4);
      expect(linkHintElements(created)).toEqual([]);
      created.session.dispose();
    },
  );

  it('leaves native ownership and editable controls native and drops stale link hints on focus change', () => {
    const created = createHistorySession();
    configureLinkView(created, [internalLink([10, 10, 80, 30])]);
    created.session.focusAndHandle(readerKey('i').event);
    const insert = readerKey('f');
    created.session.focusAndHandle(insert.event);
    expect(linkHintElements(created)).toHaveLength(0);
    expect(insert.preventDefault).not.toHaveBeenCalled();

    created.session.focusAndHandle(readerKey('Escape').event);
    const input = { tagName: 'INPUT', localName: 'input' } as unknown as EventTarget;
    const editable = readerKey('f', { target: input });
    created.session.focusAndHandle(editable.event);
    expect(linkHintElements(created)).toHaveLength(0);
    expect(editable.preventDefault).not.toHaveBeenCalled();

    created.session.focusAndHandle(readerKey('f').event);
    const focusedInput = readerKey('a', { target: input });
    created.session.focusAndHandle(focusedInput.event);
    expect(linkHintElements(created)).toHaveLength(0);
    expect(focusedInput.preventDefault).not.toHaveBeenCalled();
  });
});

describe('Reader copy target actions', () => {
  function clipboard(created: ReturnType<typeof createHistorySession>) {
    const copyString = vi.fn();
    const components = Reflect.get(globalThis, 'Components');
    components.classes = {
      '@mozilla.org/widget/clipboardhelper;1': { getService: () => ({ copyString }) },
    };
    components.interfaces = { nsIClipboardHelper: {} };
    Reflect.set(created.pdfWindow.document, 'querySelectorAll', () => []);
    return copyString;
  }

  it('keeps text available for retry when the native clipboard rejects the copy', () => {
    const created = createHistorySession();
    const copy = clipboard(created);
    copy.mockImplementationOnce(() => {
      throw new Error('clipboard locked');
    });
    const { selection } = configureAnnotationSelection(created);
    executeReaderAction(created.session, 'enterVisual', created.pdfWindow);
    executeReaderAction(created.session, 'copySelection', created.pdfWindow);
    expect(copy).toHaveBeenCalledExactlyOnceWith('alpha');
    expect(created.session.mode).toBe('visual');
    expect(selection.toString()).toBe('alpha');
    executeReaderAction(created.session, 'copySelection', created.pdfWindow);
    expect(copy).toHaveBeenCalledTimes(2);
    expect(selection.isCollapsed).toBe(true);
    expect(created.session.mode).toBe('normal');
    created.session.dispose();
  });
  it.each([
    ['https://doi.org/10.1000/Alpha', '10.1000/Alpha'],
    ['https://arxiv.org/pdf/2301.01234v2.pdf', '2301.01234v2'],
  ])(
    'copies the identifier behind a native link only after label confirmation: %s',
    (url, value) => {
      const created = createHistorySession();
      const copyString = clipboard(created);
      configureLinkView(created, [externalLink([10, 10, 200, 30], url)]);
      const removeAllRanges = vi.fn();
      Reflect.set(created.pdfWindow, 'getSelection', () => ({
        isCollapsed: false,
        removeAllRanges,
      }));
      created.session.focusAndHandle(readerKey('y').event);
      expect(copyString).not.toHaveBeenCalled();
      created.session.focusAndHandle(readerKey('a').event);
      expect(copyString).toHaveBeenCalledExactlyOnceWith(value);
      expect(removeAllRanges).not.toHaveBeenCalled();
      expect(created.session.mode).toBe('normal');
      created.session.dispose();
    },
  );

  it('never copies an internal destination, composing label or cancelled target', () => {
    const created = createHistorySession();
    const copyString = clipboard(created);
    const { openLink, navigate } = configureLinkView(created, [internalLink([10, 10, 80, 30])]);
    created.session.focusAndHandle(readerKey('y').event);
    configureLinkView(created, [externalLink([10, 10, 200, 30], 'https://example.org')]);
    created.session.focusAndHandle(readerKey('y').event);
    const composing = readerKey('a', { isComposing: true });
    created.session.focusAndHandle(composing.event);
    expect(composing.preventDefault).not.toHaveBeenCalled();
    created.session.focusAndHandle(readerKey('Escape').event);
    expect(copyString).not.toHaveBeenCalled();
    expect(openLink).not.toHaveBeenCalled();
    expect(navigate).not.toHaveBeenCalled();
    created.session.dispose();
  });

  it('rejects confirmation when the captured native view has been replaced', () => {
    const created = createHistorySession();
    const copyString = clipboard(created);
    const { view } = configureLinkView(created, [
      externalLink([10, 10, 200, 30], 'https://example.org'),
    ]);
    created.session.focusAndHandle(readerKey('y').event);
    Reflect.set(created.reader._internalReader!, '_primaryView', { ...view });
    created.session.focusAndHandle(readerKey('a').event);
    expect(copyString).not.toHaveBeenCalled();
    expect(pdfOverlayNodes(created).some((node) => node.dataset.zoteroNeoCopyHint === '1')).toBe(
      false,
    );
    created.session.dispose();
  });
});
