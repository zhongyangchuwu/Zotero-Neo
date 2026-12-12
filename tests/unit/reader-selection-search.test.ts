import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CleanupScope } from '../../src/core/cleanup';
import { prepareReaderSelectionSearch } from '../../src/toolkit/reader';
import type { PdfWindow, ReaderRuntime } from '../../src/reader/types';

const cloned = new WeakSet<object>();
beforeEach(() => {
  vi.stubGlobal('Components', {
    utils: {
      isDeadWrapper: () => false,
      cloneInto: <T extends object>(value: T): T => {
        const result = { ...value };
        cloned.add(result);
        return result;
      },
    },
  });
});
afterEach(() => {
  vi.unstubAllGlobals();
});

function findReader() {
  type FindState = { popupOpen: boolean; query: string };
  const state = {
    primaryViewFindState: { popupOpen: false, query: 'primary query' } as FindState,
    secondaryViewFindState: { popupOpen: false, query: 'secondary query' } as FindState,
  };
  const listeners = new Set<EventListener>();
  const pdfListeners = new Set<EventListener>();
  const emitInput = (target: object): void => {
    for (const listener of [...listeners]) listener({ target } as unknown as Event);
  };
  const makeInput = (primary: boolean) => {
    const field = primary ? 'primaryViewFindState' : 'secondaryViewFindState';
    const input = {
      value: state[field].query,
      dispatchEvent: (event: Event) => {
        if (event.type === 'input' && event.bubbles) {
          emitInput(input);
          state[field] = { ...state[field], query: input.value };
        }
        return true;
      },
    };
    return input;
  };
  const primaryInput = makeInput(true),
    secondaryInput = makeInput(false);
  const pdfDocument = () => ({
    addEventListener: (_type: string, listener: EventListener) => pdfListeners.add(listener),
    removeEventListener: (_type: string, listener: EventListener) => pdfListeners.delete(listener),
  });
  const primaryWindow = { document: pdfDocument() } as unknown as PdfWindow;
  const secondaryWindow = { document: pdfDocument() } as unknown as PdfWindow;
  const internal = {
    _primaryView: { _iframeWindow: primaryWindow },
    _secondaryView: { _iframeWindow: secondaryWindow },
    _state: state,
    toggleFindPopup: ({ primary, open }: { primary: boolean; open: boolean }) => {
      const field = primary ? 'primaryViewFindState' : 'secondaryViewFindState';
      state[field] = { ...state[field], popupOpen: open };
    },
  };
  const outer = {
    document: {
      querySelector: (selector: string) =>
        selector.startsWith('.primary-view') ? primaryInput : secondaryInput,
      addEventListener: (_type: string, listener: EventListener) => listeners.add(listener),
      removeEventListener: (_type: string, listener: EventListener) => listeners.delete(listener),
    },
    Event: class {
      readonly bubbles: boolean;
      constructor(
        readonly type: string,
        options: EventInit,
      ) {
        // Content cannot read an un-cloned chrome options object.
        this.bubbles = cloned.has(options) && !!options.bubbles;
      }
    },
  } as unknown as Window;
  const reader = { _iframeWindow: outer, _internalReader: internal } as unknown as ReaderRuntime;
  return {
    open: (window: PdfWindow, request = new CleanupScope()) =>
      prepareReaderSelectionSearch(reader, window, request),
    reader,
    internal,
    state,
    primaryWindow,
    secondaryWindow,
    primaryInput,
    secondaryInput,
    listeners,
    pdfListeners,
    emitInput,
    emitPdfInput: () => {
      for (const listener of [...pdfListeners]) listener({} as Event);
    },
  };
}

describe('Reader selected-text Find ownership', () => {
  it('updates only the captured secondary Find query across the compartment boundary', () => {
    const fixture = findReader();
    const search = fixture.open(fixture.secondaryWindow);
    expect(search?.('selected secondary text')).toBe(true);
    expect(fixture.state.secondaryViewFindState.query).toBe('selected secondary text');
    expect(fixture.state.primaryViewFindState.query).toBe('primary query');
    expect(fixture.primaryInput.value).toBe('primary query');
    expect(search?.('replayed text')).toBe(false);
    expect(fixture.state.secondaryViewFindState.query).toBe('selected secondary text');
  });

  it('preserves locally edited text while the native query is still debouncing', () => {
    const fixture = findReader();
    const search = fixture.open(fixture.primaryWindow);
    fixture.primaryInput.value = 'new user query';
    expect(search?.('obsolete selection')).toBe(false);
    expect(fixture.state.primaryViewFindState.query).toBe('primary query');
    expect(fixture.primaryInput.value).toBe('new user query');
  });

  it('rejects a closed-and-reopened popup even with the same query and input node', () => {
    const fixture = findReader();
    const search = fixture.open(fixture.primaryWindow);
    fixture.internal.toggleFindPopup({ primary: true, open: false });
    fixture.internal.toggleFindPopup({ primary: true, open: true });
    expect(search?.('obsolete selection')).toBe(false);
    expect(fixture.primaryInput.value).toBe('primary query');
  });

  it('keeps the newer admitted search when an older write arrives first', () => {
    const fixture = findReader();
    const old = fixture.open(fixture.primaryWindow);
    const current = fixture.open(fixture.primaryWindow);
    expect(old?.('old selection')).toBe(false);
    expect(current?.('current selection')).toBe(true);
    expect(fixture.state.primaryViewFindState.query).toBe('current selection');
  });

  it.each(['attachment', 'pane', 'close', 'query'] as const)(
    'rejects an in-place %s change even without a native input event',
    (change) => {
      const f = findReader();
      const search = f.open(f.primaryWindow);
      if (change === 'attachment') Reflect.set(f.reader, 'itemID', 2);
      if (change === 'pane') f.internal._primaryView._iframeWindow = f.secondaryWindow;
      if (change === 'close') f.state.primaryViewFindState.popupOpen = false;
      if (change === 'query') f.primaryInput.value = f.state.primaryViewFindState.query = 'other';
      expect(search?.('obsolete selection')).toBe(false);
      expect(f.primaryInput.value).toBe(change === 'query' ? 'other' : 'primary query');
      expect(f.listeners.size + f.pdfListeners.size).toBe(0);
    },
  );

  it('preserves a newer native query that has not rendered yet', () => {
    const f = findReader();
    const search = f.open(f.primaryWindow);
    f.state.primaryViewFindState.query = 'not painted';
    expect(search?.('obsolete selection')).toBe(false);
    expect(f.state.primaryViewFindState.query).toBe('not painted');
    expect(f.primaryInput.value).toBe('primary query');
    expect(f.listeners.size + f.pdfListeners.size).toBe(0);
  });

  it('rejects a replacement ReaderView that reuses the PDF window', () => {
    const fixture = findReader();
    const search = fixture.open(fixture.primaryWindow);
    fixture.internal._primaryView = { _iframeWindow: fixture.primaryWindow };
    expect(search?.('old view selection')).toBe(false);
    expect(fixture.primaryInput.value).toBe('primary query');
  });

  it('rejects a delayed selection after Find input changes and returns to its original value', () => {
    const fixture = findReader();
    const search = fixture.open(fixture.primaryWindow);
    fixture.primaryInput.value = 'edited';
    fixture.emitInput(fixture.primaryInput);
    fixture.primaryInput.value = 'primary query';
    fixture.emitInput(fixture.primaryInput);
    expect(search?.('obsolete selection')).toBe(false);
    expect(fixture.primaryInput.value).toBe('primary query');
    expect(fixture.state.primaryViewFindState.query).toBe('primary query');
    expect(fixture.listeners.size).toBe(0);
  });

  it('retires a pending selection write on input in the captured view', () => {
    const fixture = findReader();
    const search = fixture.open(fixture.primaryWindow);
    fixture.emitPdfInput();
    expect(search?.('obsolete selection')).toBe(false);
    expect(fixture.primaryInput.value).toBe('primary query');
    expect(fixture.listeners.size).toBe(0);
    expect(fixture.pdfListeners.size).toBe(0);
  });

  it('retires pending writes on input in another pane or on cancellation', () => {
    const fixture = findReader();
    const search = fixture.open(fixture.primaryWindow);
    fixture.emitInput(fixture.secondaryInput);
    expect(fixture.listeners.size).toBe(0);
    expect(fixture.pdfListeners.size).toBe(0);
    expect(search?.('obsolete selection')).toBe(false);
    const request = new CleanupScope();
    const cancelled = fixture.open(fixture.primaryWindow, request);
    request.dispose();
    request.dispose();
    expect(fixture.listeners.size).toBe(0);
    expect(fixture.pdfListeners.size).toBe(0);
    expect(cancelled?.('obsolete selection')).toBe(false);
    expect(fixture.primaryInput.value).toBe('primary query');
  });
});
