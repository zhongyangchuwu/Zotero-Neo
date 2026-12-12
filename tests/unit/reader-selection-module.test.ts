import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ModuleHost } from '../../src/core/module-host';
import {
  createReaderSelectionModule,
  type ReaderSelectionModulePorts,
} from '../../src/modules/reader-selection';
import type { PdfWindow, ReaderMode } from '../../src/reader/types';
import type { ReaderRuntime } from '../fixtures/reader-native-types';
import { beginReaderTextSelection, leaseReaderTextAdmission } from '../../src/toolkit/reader';
import { textAdmissionFixture } from '../fixtures/reader-text-admission';

beforeEach(() => {
  vi.stubGlobal('Components', {
    utils: { isDeadWrapper: () => false, cloneInto: <T>(value: T): T => value },
  });
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

function selectionModule(source?: PdfWindow) {
  let mode: ReaderMode = 'visual';
  let current = true;
  const copied: string[] = [];
  const selection = {
    isCollapsed: false,
    rangeCount: 0,
    toString: () => 'Cafe\u0301\n selected',
    removeAllRanges: vi.fn(),
  };
  const pdfListeners = new Set<EventListener>();
  const window =
    source ??
    ({
      document: {
        addEventListener: (_type: string, listener: EventListener) => pdfListeners.add(listener),
        removeEventListener: (_type: string, listener: EventListener) =>
          pdfListeners.delete(listener),
      },
      getSelection: () => selection,
      focus: vi.fn(),
    } as unknown as PdfWindow);
  const input = { value: 'old query', dispatchEvent: vi.fn() };
  const listeners = new Set<EventListener>();
  const emitInput = (): void => {
    for (const listener of [...listeners]) listener({ target: input } as unknown as Event);
  };
  const findState = { primaryViewFindState: { popupOpen: false, query: 'old query' } };
  const openSearch = vi.fn(() => {
    findState.primaryViewFindState = { ...findState.primaryViewFindState, popupOpen: true };
  });
  const outer = {
    document: {
      getElementById: () => null,
      querySelector: () => input,
      addEventListener: (_type: string, listener: EventListener) => listeners.add(listener),
      removeEventListener: (_type: string, listener: EventListener) => listeners.delete(listener),
    },
    Event: class {
      constructor(readonly type: string) {}
    },
  } as unknown as Window;
  const reader = {
    itemID: 77,
    _iframeWindow: outer,
    _internalReader: {
      _primaryView: { _iframeWindow: window },
      _state: findState,
      toggleFindPopup: openSearch,
    },
  } as unknown as ReaderRuntime;
  const host = new ModuleHost({ debug: vi.fn(), diagnostic: vi.fn() }, () => true);
  const layout = {
    visibleRegions: vi.fn(() => []),
    visibleSnapshot: vi.fn(() => null),
    prepareVisiblePage: vi.fn(async () => {}),
    isCurrent: vi.fn(() => true),
  };
  const ports: ReaderSelectionModulePorts = {
    reader,
    layout,
    activeWindow: () => window,
    isViewCurrent: () => current,
    capturePresentation: () => () => current,
    captureView: () => () => current,
    mode: () => mode,
    setMode: (next) => {
      mode = next;
    },
    enabled: () => true,
    invalidateNativeSelection: vi.fn(),
    noteOwner: vi.fn(),
    clearOwner: vi.fn(),
    updateIndicator: vi.fn(),
    scrollContainer: () => ({ clientHeight: 600 }) as HTMLElement,
    scrollBy: vi.fn(),
    copyText: (text) => {
      copied.push(text);
      return true;
    },
    themeRoot: () => vi.fn(),
    language: () => 'en',
    contributedActions: () => [],
    registeredActions: () => [],
    showStatus: vi.fn(),
    debug: vi.fn(),
  };
  const module = host.activate('reader-selection', (scope) =>
    createReaderSelectionModule(scope, ports),
  );
  return {
    module,
    host,
    layout,
    outer,
    ports,
    window,
    copied,
    selection,
    input,
    listeners,
    pdfListeners,
    emitInput,
    openSearch,
    findState,
    mode: () => mode,
    retireView: () => {
      current = false;
    },
  };
}

describe('Reader selection module isolation', () => {
  it('uses the native paragraph or token extension path immediately on a cold cache', () => {
    const source = textAdmissionFixture();
    const fixture = selectionModule(source.window);
    const modify = vi.spyOn(fixture.module.range, 'modify').mockImplementation(() => {});
    expect(fixture.module.executeAction('extendSentenceForward', fixture.window)).toBe(true);
    expect(modify).toHaveBeenCalledWith(fixture.window, 'forward', 'sentence', null);
    expect(fixture.layout.prepareVisiblePage).not.toHaveBeenCalled();
    fixture.host.dispose();
  });

  it.each([
    { start: 0, readyAtStart: true, expected: 'alpha omega' },
    { start: 1, readyAtStart: true, expected: 'alphaCHARTomega' },
    { start: 0, readyAtStart: false, expected: 'alphaCHARTomega' },
  ])('latches Neo copy admission at the initial anchor: %j', async (test) => {
    vi.useFakeTimers();
    const source = textAdmissionFixture();
    const fixture = selectionModule(source.window);
    const publish = () =>
      leaseReaderTextAdmission(
        fixture.window,
        ({ rect }) => !rect || rect[0]! < 90,
        () => true,
      );
    const ready = test.readyAtStart ? publish() : null;
    const end = beginReaderTextSelection(fixture.window, source.nodes[test.start]!);
    const release = ready ?? publish();
    expect(fixture.module.executeAction('copySelection', fixture.window)).toBe(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(fixture.copied).toEqual([test.expected]);
    end?.();
    release();
    fixture.host.dispose();
  });

  it('does not copy a filtered selection from a stale PDF source', async () => {
    const source = textAdmissionFixture();
    const fixture = selectionModule(source.window);
    let current = true;
    const release = leaseReaderTextAdmission(
      fixture.window,
      ({ rect }) => !rect || rect[0]! < 90,
      () => true,
      () => current,
    );
    const end = beginReaderTextSelection(fixture.window, source.nodes[0]!);
    current = false;
    vi.useFakeTimers();
    expect(fixture.module.executeAction('copySelection', fixture.window)).toBe(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(fixture.copied).toEqual([]);
    expect(fixture.mode()).toBe('visual');
    end?.();
    release();
    expect(source.elements[1]!.getAttribute('data-zv-text-excluded')).toBeNull();
    fixture.host.dispose();
  });

  it('keeps a DOM-free selection snapshot but stops reading or copying after retirement', () => {
    const fixture = selectionModule();
    const snapshot = fixture.module.context();
    expect(snapshot).toEqual({
      text: 'Café selected',
      itemID: 77,
      pageLabel: null,
      position: null,
    });
    fixture.host.dispose();
    expect(fixture.module.context()).toBeNull();
    expect(fixture.module.executeAction('copySelection', {} as PdfWindow)).toBe(false);
    expect(fixture.copied).toEqual([]);
    expect(snapshot?.text).toBe('Café selected');
  });

  it('copies canonical text and leaves Select without a navigation module', () => {
    const fixture = selectionModule();
    expect(fixture.module.executeAction('copySelection', fixture.window)).toBe(true);
    expect(fixture.copied).toEqual(['Café selected']);
    expect(fixture.mode()).toBe('normal');
    expect(fixture.selection.removeAllRanges).toHaveBeenCalledOnce();
    fixture.host.dispose();
  });

  it.each(['range', 'live range', 'selection', 'document', 'view', 'rejected'])(
    'does not consume a successor selection when clipboard access causes %s',
    (change) => {
      const source = textAdmissionFixture();
      const f = selectionModule(source.window);
      const remove = vi.spyOn(source.selection, 'removeAllRanges');
      const focus = vi.spyOn(f.window, 'focus');
      let generation = 1;
      Reflect.set(f.ports, 'capturePresentation', () => {
        const token = generation;
        return () => token === generation;
      });
      const copy = vi.fn(() => {
        const range = source.selection.getRangeAt(0);
        if (change === 'range') {
          const next = { ...range };
          Reflect.set(source.selection, 'getRangeAt', () => next);
        }
        if (change === 'live range') range.setEnd(source.nodes[2]!, 2);
        if (change === 'selection')
          Reflect.set(f.window, 'getSelection', () => ({ ...source.selection }));
        if (change === 'document') Reflect.set(f.window, 'document', { ...source.window.document });
        if (change === 'view') generation++;
        return change !== 'rejected';
      });
      Reflect.set(f.ports, 'copyText', copy);
      f.module.executeAction('copySelection', f.window);
      expect(copy).toHaveBeenCalledOnce();
      expect(remove).not.toHaveBeenCalled();
      expect(focus).not.toHaveBeenCalled();
      expect(f.mode()).toBe('visual');
      f.host.dispose();
    },
  );

  it('keeps only the inner Find write when opening the popup re-enters Select', () => {
    vi.useFakeTimers();
    const f = selectionModule();
    f.openSearch.mockImplementationOnce(() => {
      f.selection.toString = () => 'newer selection';
      f.module.executeAction('searchSelection', f.window);
    });
    f.module.executeAction('searchSelection', f.window);
    vi.advanceTimersByTime(200);
    expect(f.input.value).toBe('newer selection');
    expect(f.input.dispatchEvent).toHaveBeenCalledOnce();
    expect(f.selection.removeAllRanges).toHaveBeenCalledOnce();
    expect(f.listeners.size + f.pdfListeners.size).toBe(0);
    f.host.dispose();
  });

  it('reserves the next search before releasing the previous native input listeners', () => {
    vi.useFakeTimers();
    const f = selectionModule();
    const find = (text: string) => {
      f.ports.setMode('visual');
      f.selection.toString = () => text;
      f.module.executeAction('searchSelection', f.window);
    };
    find('previous');
    const remove = f.window.document.removeEventListener.bind(f.window.document);
    vi.spyOn(f.window.document, 'removeEventListener').mockImplementationOnce(
      (type, listener, options) => {
        remove(type, listener, options);
        find('newest');
      },
    );
    find('superseded during cleanup');
    vi.advanceTimersByTime(200);
    expect(f.input.value).toBe('newest');
    expect(f.input.dispatchEvent).toHaveBeenCalledOnce();
    expect(f.selection.removeAllRanges).toHaveBeenCalledTimes(2);
    expect(f.listeners.size + f.pdfListeners.size).toBe(0);
    f.host.dispose();
  });

  it('does not reopen Find if detaching the previous request retires its view', () => {
    vi.useFakeTimers();
    const f = selectionModule();
    f.module.executeAction('searchSelection', f.window);
    f.ports.setMode('visual');
    const remove = f.window.document.removeEventListener.bind(f.window.document);
    vi.spyOn(f.window.document, 'removeEventListener').mockImplementationOnce(
      (type, listener, options) => {
        remove(type, listener, options);
        f.retireView();
      },
    );
    f.module.executeAction('searchSelection', f.window);
    vi.advanceTimersByTime(200);
    expect(f.openSearch).toHaveBeenCalledOnce();
    expect(f.selection.removeAllRanges).toHaveBeenCalledOnce();
    expect(f.input.value).toBe('old query');
    expect(f.listeners.size + f.pdfListeners.size).toBe(0);
    f.host.dispose();
  });

  it('rolls back a partially installed input listener without consuming the selection', () => {
    const f = selectionModule();
    const failure = new Error('host registered and then threw');
    const doc = f.outer.document;
    const add = doc.addEventListener.bind(doc);
    vi.spyOn(doc, 'addEventListener').mockImplementationOnce((type, listener, options) => {
      add(type, listener, options);
      throw failure;
    });
    expect(() => f.module.executeAction('searchSelection', f.window)).toThrow(failure);
    expect(f.listeners.size + f.pdfListeners.size).toBe(0);
    expect(f.mode()).toBe('visual');
    expect(f.selection.removeAllRanges).not.toHaveBeenCalled();
    f.host.dispose();
  });

  it.each(['view', 'module'] as const)(
    'does not overwrite native Find after %s retirement',
    (owner) => {
      vi.useFakeTimers();
      const fixture = selectionModule();
      fixture.module.executeAction('searchSelection', fixture.window);
      expect(fixture.openSearch).toHaveBeenCalledWith({ primary: true, open: true });
      if (owner === 'view') fixture.retireView();
      else fixture.host.dispose();
      vi.advanceTimersByTime(200);
      expect(fixture.input.value).toBe('old query');
      expect(fixture.input.dispatchEvent).not.toHaveBeenCalled();
      fixture.host.dispose();
    },
  );

  it('puts the selected text into native Find after its opening delay', () => {
    vi.useFakeTimers();
    const fixture = selectionModule();
    fixture.module.executeAction('searchSelection', fixture.window);
    vi.advanceTimersByTime(200);
    expect(fixture.input.value).toBe('Café selected');
    expect(fixture.input.dispatchEvent).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'input' }),
    );
    fixture.host.dispose();
  });

  it('only writes the last selection even when Find reuses the same native state', () => {
    vi.useFakeTimers();
    const f = selectionModule();
    f.module.executeAction('searchSelection', f.window);
    vi.advanceTimersByTime(100);
    f.openSearch.mockImplementation(() => {});
    f.ports.setMode('visual');
    f.selection.toString = () => 'new selection';
    f.module.executeAction('searchSelection', f.window);
    vi.advanceTimersByTime(100);
    expect(f.input.value).toBe('old query');
    vi.advanceTimersByTime(100);
    expect(f.input.value).toBe('new selection');
    expect(f.input.dispatchEvent).toHaveBeenCalledOnce();
    expect(f.listeners.size).toBe(0);
    expect(f.pdfListeners.size).toBe(0);
    f.host.dispose();
  });

  it('preserves newer Find input even when it is restored before the delayed selection write', () => {
    vi.useFakeTimers();
    const fixture = selectionModule();
    fixture.module.executeAction('searchSelection', fixture.window);
    fixture.input.value = 'new query';
    fixture.emitInput();
    fixture.input.value = 'old query';
    fixture.emitInput();
    vi.advanceTimersByTime(200);
    expect(fixture.input.value).toBe('old query');
    expect(fixture.input.dispatchEvent).not.toHaveBeenCalled();
    expect(fixture.listeners.size).toBe(0);
    expect(fixture.pdfListeners.size).toBe(0);
    fixture.host.dispose();
  });

  it.each(['view', 'module'] as const)(
    'immediately releases pending Find input listeners on %s disposal',
    (owner) => {
      vi.useFakeTimers();
      const fixture = selectionModule();
      fixture.module.executeAction('searchSelection', fixture.window);
      expect(fixture.listeners.size).toBe(1);
      expect(fixture.pdfListeners.size).toBe(1);
      if (owner === 'view') fixture.module.releaseView(fixture.window);
      else fixture.host.dispose();
      expect(fixture.listeners.size).toBe(0);
      expect(fixture.pdfListeners.size).toBe(0);
      vi.advanceTimersByTime(200);
      expect(fixture.input.value).toBe('old query');
      expect(fixture.input.dispatchEvent).not.toHaveBeenCalled();
      fixture.host.dispose();
    },
  );
});
