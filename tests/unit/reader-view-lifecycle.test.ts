import { afterEach, describe, expect, it, vi } from 'vitest';

import { ReaderViewLifecycle } from '../../src/toolkit/reader/view-lifecycle';
import type { PdfWindow, ReaderRuntime, ReaderViewRuntime } from '../fixtures/reader-native-types';

const originalComponents = Reflect.get(globalThis, 'Components');
afterEach(() => {
  if (originalComponents === undefined) Reflect.deleteProperty(globalThis, 'Components');
  else Reflect.set(globalThis, 'Components', originalComponents);
});

type ListenerEntry = {
  readonly type: string;
  readonly listener: EventListener;
};

function fakePdfWindow(reading = false) {
  const windowAdds: ListenerEntry[] = [];
  const windowRemoves: ListenerEntry[] = [];
  const documentAdds: ListenerEntry[] = [];
  const documentRemoves: ListenerEntry[] = [];
  const scrollAdds: ListenerEntry[] = [];
  const scrollRemoves: ListenerEntry[] = [];
  const intervalTasks: Array<() => void> = [];
  const activeIntervals = new Map<number, () => void>();
  const scrollElement = {
    addEventListener: (type: string, listener: EventListener) =>
      scrollAdds.push({ type, listener }),
    removeEventListener: (type: string, listener: EventListener) =>
      scrollRemoves.push({ type, listener }),
  } as unknown as Element;
  const document = {
    getElementById: (id: string) => (!reading && id === 'viewerContainer' ? scrollElement : null),
    querySelector: () => null,
    addEventListener: (type: string, listener: EventListener) =>
      documentAdds.push({ type, listener }),
    removeEventListener: (type: string, listener: EventListener) =>
      documentRemoves.push({ type, listener }),
  } as unknown as Document;
  const pdfWindow = {
    document,
    addEventListener: (type: string, listener: EventListener) =>
      windowAdds.push({ type, listener }),
    removeEventListener: (type: string, listener: EventListener) =>
      windowRemoves.push({ type, listener }),
    setInterval: (task: () => void) => {
      intervalTasks.push(task);
      const id = intervalTasks.length;
      activeIntervals.set(id, task);
      return id;
    },
    clearInterval: (id: number) => activeIntervals.delete(id),
  } as unknown as PdfWindow;

  const emitWindow = (type: string, event: Event): void => {
    Object.assign(event, { type });
    for (const entry of windowAdds.filter((candidate) => candidate.type === type))
      entry.listener(event);
  };
  const emitDocument = (type: string, event: Event): void => {
    Object.assign(event, { type });
    for (const entry of documentAdds.filter((candidate) => candidate.type === type))
      entry.listener(event);
  };
  const emitScroll = (event: Event): void => {
    Object.assign(event, { type: 'scroll' });
    for (const entry of scrollAdds.filter((candidate) => candidate.type === 'scroll'))
      entry.listener(event);
  };

  return {
    pdfWindow,
    intervalTasks,
    activeIntervals,
    windowAdds,
    windowRemoves,
    documentAdds,
    documentRemoves,
    scrollAdds,
    scrollRemoves,
    emitWindow,
    emitDocument,
    emitScroll,
  };
}

describe('ReaderViewLifecycle', () => {
  it('retires hidden PDF callbacks immediately and leases only the displayed Reading Mode view', () => {
    Reflect.set(globalThis, 'Components', { utils: { isDeadWrapper: () => false } });
    const pdf = fakePdfWindow(),
      reading = fakePdfWindow(true);
    const base = { _iframeWindow: pdf.pdfWindow };
    const overlay = { _iframeWindow: reading.pdfWindow };
    const internal = {
      _primaryView: base,
      _primarySDTView: undefined as typeof overlay | undefined,
    };
    const onKeyDown = vi.fn(),
      releaseView = vi.fn(),
      onScroll = vi.fn();
    const lifecycle = new ReaderViewLifecycle({
      reader: { _internalReader: internal } as ReaderRuntime,
      timerWindow: pdf.pdfWindow,
      onKeyDown,
      releaseView,
      onKeyUp: vi.fn(),
      onPointerDown: vi.fn(),
      onBlur: vi.fn(),
      onSelectionChange: vi.fn(),
      onScroll,
      onResize: vi.fn(),
      syncHostBridge: vi.fn(),
    });
    lifecycle.start();
    pdf.emitWindow('keydown', { key: 'j' } as KeyboardEvent);
    expect(onKeyDown).toHaveBeenCalledTimes(1);
    internal._primarySDTView = overlay;
    // The old callback must become inert even before the periodic rescan.
    pdf.emitWindow('keydown', { key: 'j' } as KeyboardEvent);
    expect(onKeyDown).toHaveBeenCalledTimes(1);
    lifecycle.sync();
    expect(releaseView).toHaveBeenCalledWith(pdf.pdfWindow);
    reading.emitWindow('keydown', { key: 'j' } as KeyboardEvent);
    expect(onKeyDown).toHaveBeenLastCalledWith(expect.anything(), reading.pdfWindow);
    reading.emitDocument('scroll', {} as Event);
    expect(onScroll).toHaveBeenLastCalledWith(reading.pdfWindow);
    internal._primarySDTView = undefined;
    reading.emitWindow('keydown', { key: 'j' } as KeyboardEvent);
    reading.emitDocument('scroll', {} as Event);
    expect(onScroll).toHaveBeenCalledOnce();
    expect(onKeyDown).toHaveBeenCalledTimes(2);
    lifecycle.sync();
    expect(releaseView).toHaveBeenCalledWith(reading.pdfWindow);
    lifecycle.dispose();
  });

  it('owns primary/secondary listener attachment, replacement, release, and active-view fallback', () => {
    Reflect.set(globalThis, 'Components', { utils: { isDeadWrapper: () => false } });
    const primary = fakePdfWindow();
    const secondary = fakePdfWindow();
    const primaryView = { _iframeWindow: primary.pdfWindow } as ReaderViewRuntime;
    const secondaryView = { _iframeWindow: secondary.pdfWindow } as ReaderViewRuntime;
    const internal = { _primaryView: primaryView } as NonNullable<ReaderRuntime['_internalReader']>;
    const reader = { _internalReader: internal } as ReaderRuntime;
    const onKeyDown = vi.fn();
    const onKeyUp = vi.fn();
    const onPointerDown = vi.fn();
    const onBlur = vi.fn();
    const onSelectionChange = vi.fn();
    const onScroll = vi.fn();
    const onResize = vi.fn();
    const releaseView = vi.fn();
    const syncHostBridge = vi.fn();

    const lifecycle = new ReaderViewLifecycle({
      reader,
      timerWindow: primary.pdfWindow,
      onKeyDown,
      onKeyUp,
      onPointerDown,
      onBlur,
      onSelectionChange,
      onScroll,
      onResize,
      releaseView,
      syncHostBridge,
    });

    lifecycle.start();
    lifecycle.start();

    expect(primary.intervalTasks).toHaveLength(1);
    expect(primary.windowAdds.map((entry) => entry.type)).toEqual([
      'keydown',
      'keyup',
      'pointerdown',
      'blur',
      'resize',
    ]);
    expect(primary.documentAdds.map((entry) => entry.type)).toEqual(['selectionchange']);
    expect(primary.scrollAdds.map((entry) => entry.type)).toEqual(['scroll']);
    expect(syncHostBridge).toHaveBeenCalledOnce();
    expect(lifecycle.activePdfWindow()).toBe(primary.pdfWindow);

    const keydown = { key: 'j' } as unknown as KeyboardEvent;
    const keyup = { key: 'j' } as unknown as KeyboardEvent;
    primary.emitWindow('keydown', keydown);
    primary.emitWindow('keyup', keyup);
    const pointer = {} as PointerEvent;
    primary.emitWindow('pointerdown', pointer);
    primary.emitWindow('blur', {} as Event);
    primary.emitDocument('selectionchange', {} as Event);
    primary.emitWindow('resize', {} as Event);
    primary.emitScroll({} as Event);

    expect(onKeyDown).toHaveBeenCalledWith(keydown, primary.pdfWindow);
    expect(onKeyUp).toHaveBeenCalledWith(keyup);
    expect(onPointerDown).toHaveBeenCalledWith(primary.pdfWindow, pointer);
    expect(onSelectionChange).toHaveBeenCalledWith(primary.pdfWindow);
    expect(onResize).toHaveBeenCalledWith(primary.pdfWindow);
    expect(onScroll).toHaveBeenCalledWith(primary.pdfWindow);

    Reflect.set(internal, '_secondaryView', secondaryView);
    primary.intervalTasks[0]?.();

    expect(secondary.windowAdds.map((entry) => entry.type)).toEqual([
      'keydown',
      'keyup',
      'pointerdown',
      'blur',
      'resize',
    ]);
    expect(releaseView).not.toHaveBeenCalled();
    expect(syncHostBridge).toHaveBeenCalledTimes(2);

    Reflect.set(internal, '_primaryView', undefined);
    primary.intervalTasks[0]?.();

    expect(lifecycle.activePdfWindow()).toBe(secondary.pdfWindow);
    expect(releaseView).toHaveBeenCalledWith(primary.pdfWindow);
    expect(primary.windowRemoves.map((entry) => entry.type)).toEqual([
      'keydown',
      'keyup',
      'pointerdown',
      'blur',
      'resize',
    ]);
    expect(primary.documentRemoves.map((entry) => entry.type)).toEqual(['selectionchange']);
    expect(primary.scrollRemoves.map((entry) => entry.type)).toEqual(['scroll']);

    lifecycle.dispose();
    expect(primary.activeIntervals.size).toBe(0);

    expect(releaseView).toHaveBeenCalledWith(secondary.pdfWindow);
    expect(secondary.windowRemoves.map((entry) => entry.type)).toEqual([
      'keydown',
      'keyup',
      'pointerdown',
      'blur',
      'resize',
    ]);
    expect(secondary.documentRemoves.map((entry) => entry.type)).toEqual(['selectionchange']);
    expect(secondary.scrollRemoves.map((entry) => entry.type)).toEqual(['scroll']);

    lifecycle.sync();
    primary.intervalTasks[0]?.(); // Already queued before disposal.
    primary.emitWindow('pointerdown', {} as Event);
    secondary.emitWindow('pointerdown', {} as Event);
    expect(onPointerDown).toHaveBeenCalledOnce();
    expect(syncHostBridge).toHaveBeenCalledTimes(3);
  });
  it('rejects retained key callbacks after failed removal and same-window reattachment', () => {
    const w = fakePdfWindow();
    const internal = { _primaryView: { _iframeWindow: w.pdfWindow } };
    const onKeyDown = vi.fn();
    const lifecycle = new ReaderViewLifecycle({
      reader: { _internalReader: internal } as unknown as ReaderRuntime,
      timerWindow: w.pdfWindow,
      onKeyDown,
      onKeyUp: vi.fn(),
      onPointerDown: vi.fn(),
      onBlur: vi.fn(),
      onSelectionChange: vi.fn(),
      onScroll: vi.fn(),
      onResize: vi.fn(),
      releaseView: vi.fn(),
      syncHostBridge: vi.fn(),
    });
    lifecycle.sync();
    const original = w.pdfWindow.removeEventListener;
    Reflect.set(w.pdfWindow, 'removeEventListener', (type: string) => {
      if (type === 'keydown') throw new Error('listener stuck');
    });
    internal._primaryView = { _iframeWindow: w.pdfWindow };
    expect(() => lifecycle.sync()).toThrow('listener stuck');
    Reflect.set(w.pdfWindow, 'removeEventListener', original);
    lifecycle.sync();
    w.emitWindow('keydown', { key: 'd' } as KeyboardEvent);
    expect(onKeyDown).toHaveBeenCalledOnce();
    lifecycle.dispose();
    w.emitWindow('keydown', { key: 'd' } as KeyboardEvent);
    expect(onKeyDown).toHaveBeenCalledOnce();
  });

  it('retires old registrations before same-window view and document replacements', () => {
    Reflect.set(globalThis, 'Components', { utils: { isDeadWrapper: () => false } });
    const original = fakePdfWindow();
    const replacement = fakePdfWindow();
    const firstView = { _iframeWindow: original.pdfWindow } as ReaderViewRuntime;
    const internal = { _primaryView: firstView } as NonNullable<ReaderRuntime['_internalReader']>;
    const reader = { _internalReader: internal } as ReaderRuntime;
    const onPointerDown = vi.fn();
    const releaseView = vi.fn();
    const lifecycle = new ReaderViewLifecycle({
      reader,
      timerWindow: original.pdfWindow,
      onKeyDown: vi.fn(),
      onKeyUp: vi.fn(),
      onPointerDown,
      onBlur: vi.fn(),
      onSelectionChange: vi.fn(),
      onScroll: vi.fn(),
      onResize: vi.fn(),
      releaseView,
      syncHostBridge: vi.fn(),
    });
    lifecycle.sync();
    const oldPointer = original.windowAdds.find((entry) => entry.type === 'pointerdown')!.listener;
    Reflect.set(internal, '_primaryView', { _iframeWindow: original.pdfWindow });
    oldPointer(new Event('pointerdown'));
    expect(onPointerDown).not.toHaveBeenCalled();
    lifecycle.sync();
    expect(releaseView).toHaveBeenCalledTimes(1);
    expect(original.documentRemoves).toHaveLength(1);
    expect(original.windowAdds.filter((entry) => entry.type === 'pointerdown')).toHaveLength(2);
    const secondPointer = original.windowAdds.filter((entry) => entry.type === 'pointerdown')[1]!
      .listener;
    Reflect.set(original.pdfWindow, 'document', replacement.pdfWindow.document);
    secondPointer(new Event('pointerdown'));
    expect(onPointerDown).not.toHaveBeenCalled();
    lifecycle.sync();
    expect(releaseView).toHaveBeenCalledTimes(2);
    expect(original.documentRemoves).toHaveLength(2);
    expect(replacement.documentAdds).toHaveLength(1);
    const thirdPointer = original.windowAdds.filter((entry) => entry.type === 'pointerdown')[2]!
      .listener;
    thirdPointer(new Event('pointerdown'));
    expect(onPointerDown).toHaveBeenCalledOnce();
    lifecycle.dispose();
  });
  it('drains partial registration and preserves the acquisition error', () => {
    Reflect.set(globalThis, 'Components', { utils: { isDeadWrapper: () => false } });
    const view = fakePdfWindow();
    const reader = {
      _internalReader: { _primaryView: { _iframeWindow: view.pdfWindow } },
    } as ReaderRuntime;
    const document = view.pdfWindow.document;
    const add = document.addEventListener.bind(document);
    const remove = view.pdfWindow.removeEventListener.bind(view.pdfWindow);
    const acquisitionError = new Error('selection registration failed');
    Reflect.set(document, 'addEventListener', (type: string, listener: EventListener) => {
      add(type, listener);
      throw acquisitionError;
    });
    Reflect.set(view.pdfWindow, 'removeEventListener', (type: string, listener: EventListener) => {
      remove(type, listener);
      if (type === 'keydown') throw new Error('cleanup failed');
    });
    const releaseView = vi.fn();
    const onPointerDown = vi.fn();
    const lifecycle = new ReaderViewLifecycle({
      reader,
      timerWindow: view.pdfWindow,
      onKeyDown: vi.fn(),
      onKeyUp: vi.fn(),
      onPointerDown,
      onBlur: vi.fn(),
      onSelectionChange: vi.fn(),
      onScroll: vi.fn(),
      onResize: vi.fn(),
      releaseView,
      syncHostBridge: vi.fn(),
    });
    expect(() => lifecycle.sync()).toThrow(acquisitionError);
    expect(view.windowRemoves.map((entry) => entry.type)).toEqual([
      'keydown',
      'keyup',
      'pointerdown',
      'blur',
    ]);
    expect(view.documentRemoves.map((entry) => entry.type)).toEqual(['selectionchange']);
    expect(releaseView).toHaveBeenCalledOnce();
    view.emitWindow('pointerdown', {} as Event);
    expect(onPointerDown).not.toHaveBeenCalled();
    lifecycle.dispose();
    expect(releaseView).toHaveBeenCalledOnce();
  });

  it('removes a late listener after reentrant disposal during registration', () => {
    Reflect.set(globalThis, 'Components', { utils: { isDeadWrapper: () => false } });
    const view = fakePdfWindow();
    const reader = {
      _internalReader: { _primaryView: { _iframeWindow: view.pdfWindow } },
    } as ReaderRuntime;
    const releaseView = vi.fn();
    const onPointerDown = vi.fn();
    const syncHostBridge = vi.fn();
    const lifecycle = new ReaderViewLifecycle({
      reader,
      timerWindow: view.pdfWindow,
      onKeyDown: vi.fn(),
      onKeyUp: vi.fn(),
      onPointerDown,
      onBlur: vi.fn(),
      onSelectionChange: vi.fn(),
      onScroll: vi.fn(),
      onResize: vi.fn(),
      releaseView,
      syncHostBridge,
    });
    const document = view.pdfWindow.document;
    const add = document.addEventListener.bind(document);
    Reflect.set(document, 'addEventListener', (type: string, listener: EventListener) => {
      lifecycle.dispose();
      add(type, listener);
    });
    lifecycle.start();
    expect(view.documentAdds).toHaveLength(1);
    expect(view.documentRemoves.at(-1)?.listener).toBe(view.documentAdds[0]?.listener);
    expect(view.intervalTasks).toHaveLength(0);
    expect(syncHostBridge).not.toHaveBeenCalled();
    expect(releaseView).toHaveBeenCalledOnce();
    view.emitWindow('pointerdown', {} as Event);
    expect(onPointerDown).not.toHaveBeenCalled();
  });

  it('keeps one outer interval through pane replacement and defers reentrant attachment until release', () => {
    const old = fakePdfWindow(),
      next = fakePdfWindow(),
      outer = fakePdfWindow();
    const view = { _iframeWindow: old.pdfWindow };
    const onPointerDown = vi.fn();
    const syncHostBridge = vi.fn();
    const releaseView = vi.fn((window: PdfWindow) => {
      if (window !== old.pdfWindow) return;
      old.emitWindow('pointerdown', {} as Event);
      lifecycle.sync();
      expect(next.windowAdds).toEqual([]);
    });
    const lifecycle = new ReaderViewLifecycle({
      reader: {
        _iframeWindow: outer.pdfWindow,
        _internalReader: { _primaryView: view },
      } as unknown as ReaderRuntime,
      timerWindow: old.pdfWindow,
      onKeyDown: vi.fn(),
      onKeyUp: vi.fn(),
      onPointerDown,
      onBlur: vi.fn(),
      onSelectionChange: vi.fn(),
      onScroll: vi.fn(),
      onResize: vi.fn(),
      onReady: () => lifecycle.start(),
      releaseView,
      syncHostBridge,
    });

    lifecycle.start();
    expect(outer.activeIntervals.size).toBe(1);
    expect(old.activeIntervals.size).toBe(0);
    const queued = outer.intervalTasks[0]!;
    view._iframeWindow = next.pdfWindow;
    old.emitWindow('pointerdown', {} as Event);
    queued();
    expect(releaseView).toHaveBeenCalledOnce();
    expect(releaseView).toHaveBeenCalledWith(old.pdfWindow);
    expect(lifecycle.activePdfWindow()).toBe(next.pdfWindow);
    expect(onPointerDown).not.toHaveBeenCalled();
    next.emitWindow('pointerdown', {} as Event);
    expect(onPointerDown).toHaveBeenCalledWith(next.pdfWindow, expect.anything());

    lifecycle.dispose();
    expect(outer.activeIntervals.size).toBe(0);
    expect(next.windowRemoves).toEqual(next.windowAdds);
    queued();
    next.emitWindow('pointerdown', {} as Event);
    expect(syncHostBridge).toHaveBeenCalledTimes(2);
    expect(onPointerDown).toHaveBeenCalledOnce();
  });

  it('releases a deactivated body selection on the next sync after a host bridge failure', () => {
    const view = fakePdfWindow();
    const release = vi.fn();
    const bridgeFailure = new Error('bridge sync failed after deactivation');
    let current: (() => boolean) | undefined;
    let fail = false;
    const lifecycle = new ReaderViewLifecycle({
      reader: {
        _internalReader: { _primaryView: { _iframeWindow: view.pdfWindow } },
      } as ReaderRuntime,
      timerWindow: view.pdfWindow,
      onKeyDown: vi.fn(),
      onKeyUp: vi.fn(),
      onPointerDown: vi.fn(),
      onBlur: vi.fn(),
      onSelectionChange: vi.fn(),
      onScroll: vi.fn(),
      onResize: vi.fn(),
      attachBodySelection: (_window, guard) => {
        current = guard;
        return release;
      },
      releaseView: vi.fn(),
      syncHostBridge: () => {
        if (!fail) return;
        lifecycle.setBodySelectionActive(false);
        throw bridgeFailure;
      },
    });
    lifecycle.sync();
    lifecycle.setBodySelectionActive(true);
    expect(current?.()).toBe(true);
    fail = true;
    expect(() => lifecycle.sync()).toThrow(bridgeFailure);
    expect(current?.()).toBe(false);
    fail = false;
    lifecycle.sync();
    expect(release).toHaveBeenCalledOnce();
    lifecycle.dispose();
    expect(release).toHaveBeenCalledOnce();
  });

  it('rejects callbacks from a replaced event bus and an earlier body-selection activation', () => {
    const view = fakePdfWindow();
    const guards: Array<() => boolean> = [];
    const bodyLeases = new Set<() => boolean>();
    const rendered = vi.fn();
    const listeners = new Set<() => void>();
    const first = {
      on: (_type: string, listener: () => void) => listeners.add(listener),
      off: (_type: string, listener: () => void) => {
        listeners.delete(listener);
        lifecycle.sync();
        listener();
      },
    };
    const second = { ...first };
    const application = { eventBus: first };
    Reflect.set(view.pdfWindow, 'PDFViewerApplication', application);
    const lifecycle = new ReaderViewLifecycle({
      reader: {
        _internalReader: { _primaryView: { _iframeWindow: view.pdfWindow } },
      } as ReaderRuntime,
      timerWindow: view.pdfWindow,
      onKeyDown: vi.fn(),
      onKeyUp: vi.fn(),
      onPointerDown: vi.fn(),
      onBlur: vi.fn(),
      onSelectionChange: vi.fn(),
      onScroll: vi.fn(),
      onResize: vi.fn(),
      attachBodySelection: (_window, current) => {
        guards.push(current);
        bodyLeases.add(current);
        return () => bodyLeases.delete(current);
      },
      onTextLayerRendered: rendered,
      releaseView: vi.fn(),
      syncHostBridge: vi.fn(),
    });
    lifecycle.start();
    lifecycle.setBodySelectionActive(true);

    const [previousBusEvent] = listeners;
    previousBusEvent!();
    expect(rendered).toHaveBeenCalledOnce();
    application.eventBus = second;
    previousBusEvent!();
    view.intervalTasks[0]!();
    previousBusEvent!();
    expect(rendered).toHaveBeenCalledOnce();
    expect(listeners.size).toBe(1);
    const [previousActivationEvent] = listeners;
    previousActivationEvent!();
    expect(rendered).toHaveBeenCalledTimes(2);

    lifecycle.setBodySelectionActive(false);
    lifecycle.setBodySelectionActive(true);
    expect(guards[0]!()).toBe(false);
    expect(guards[1]!()).toBe(true);
    previousActivationEvent!();
    expect(rendered).toHaveBeenCalledTimes(2);
    const [currentEvent] = listeners;
    currentEvent!();
    expect(rendered).toHaveBeenCalledTimes(3);

    // The bus can commit after reentrant teardown, just like DOM registration.
    let lateEvent: (() => void) | undefined;
    application.eventBus = {
      ...second,
      on: (_type, listener) => {
        lifecycle.dispose();
        lateEvent = listener;
        return listeners.add(listener);
      },
    };
    view.intervalTasks[0]!();
    currentEvent!();
    lateEvent!();
    expect(rendered).toHaveBeenCalledTimes(3);
    expect(listeners.size).toBe(0);
    expect(bodyLeases.size).toBe(0);
    expect(guards[1]!()).toBe(false);
    expect(view.activeIntervals.size).toBe(0);
  });
});
