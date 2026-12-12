import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ReaderHostKeyBridge } from '../../src/toolkit/reader/input-bridge';
import type { PdfWindow, ReaderRuntime, ReaderViewRuntime } from '../fixtures/reader-native-types';

const originalComponents = Reflect.get(globalThis, 'Components');

beforeEach(() => {
  Reflect.set(globalThis, 'Components', { utils: { isDeadWrapper: () => false } });
});

afterEach(() => {
  if (originalComponents === undefined) Reflect.deleteProperty(globalThis, 'Components');
  else Reflect.set(globalThis, 'Components', originalComponents);
});

function createRetirementHarness() {
  const destroyed = new WeakSet<object>();
  Reflect.set(globalThis, 'Components', {
    utils: { isDeadWrapper: (value: object) => destroyed.has(value) },
  });
  const nativeKeys: { view: ReaderViewRuntime; event: KeyboardEvent }[] = [];
  const nativeKeyDown = vi.fn(function (this: ReaderViewRuntime, event: KeyboardEvent) {
    nativeKeys.push({ view: this, event });
    return event.defaultPrevented ? 'blocked' : 'native';
  });
  const primary = {
    _iframeWindow: { document: {} },
    _onKeyDown: nativeKeyDown,
  } as unknown as ReaderViewRuntime;
  const secondary = {
    _iframeWindow: { document: {} },
    _onKeyDown: nativeKeyDown,
  } as unknown as ReaderViewRuntime;
  const internal = { _primaryView: primary, _secondaryView: secondary };
  const nativeEditableFocused = vi.fn(() => true);
  const consumesKey = vi.fn(() => true);
  const bridge = new ReaderHostKeyBridge({
    reader: { _internalReader: internal } as unknown as ReaderRuntime,
    nativeEditableFocused,
    consumesKey,
    debug: vi.fn(),
  });
  return {
    bridge,
    primary,
    secondary,
    internal,
    destroyed,
    nativeKeys,
    nativeKeyDown,
    nativeEditableFocused,
    consumesKey,
  };
}

describe('ReaderHostKeyBridge', () => {
  it('keeps consumed commands out of host handling without overriding native annotation focus', () => {
    const originalKeyDown = vi.fn();
    let annotationFocused = false;
    const originalTextFocus = () => annotationFocused;
    const pdfWindow = { document: {} } as unknown as Window;
    const view = {
      _iframeWindow: pdfWindow,
      _onKeyDown: originalKeyDown,
      _textAnnotationFocused: originalTextFocus,
    } as unknown as ReaderViewRuntime;
    const reader = {
      _internalReader: { _primaryView: view },
    } as unknown as ReaderRuntime;
    const debug = vi.fn();
    const bridge = new ReaderHostKeyBridge({
      reader,
      nativeEditableFocused: () => false,
      consumesKey: (key) => key === 'j',
      debug,
    });

    bridge.sync();
    bridge.sync();

    view._onKeyDown?.({ key: 'j' } as KeyboardEvent);
    expect(originalKeyDown).not.toHaveBeenCalled();

    const native = { key: 'x' } as KeyboardEvent;
    view._onKeyDown?.(native);
    expect(originalKeyDown).toHaveBeenCalledOnce();
    expect(originalKeyDown).toHaveBeenCalledWith(native);

    expect(view._textAnnotationFocused).toBe(originalTextFocus);
    expect(view._textAnnotationFocused?.()).toBe(false);
    annotationFocused = true;
    expect(view._textAnnotationFocused?.()).toBe(true);
    expect(debug).not.toHaveBeenCalled();

    bridge.dispose();
    expect(view._onKeyDown).toBe(originalKeyDown);
    expect(view._textAnnotationFocused).toBe(originalTextFocus);
  });
  it('suppresses editor keys only in the owning split view and leaves composition native', () => {
    const ownerWindow = { document: {} } as unknown as PdfWindow;
    const otherWindow = { document: {} } as unknown as PdfWindow;
    const ownerHostKey = vi.fn();
    const otherHostKey = vi.fn();
    const primary = { _iframeWindow: ownerWindow, _onKeyDown: ownerHostKey };
    const secondary = { _iframeWindow: otherWindow, _onKeyDown: otherHostKey };
    const bridge = new ReaderHostKeyBridge({
      reader: {
        _internalReader: { _primaryView: primary, _secondaryView: secondary },
      } as unknown as ReaderRuntime,
      nativeEditableFocused: () => false,
      consumesKey: (key, pdfWindow) =>
        pdfWindow === ownerWindow && ['x', 'enter', 'escape'].includes(key),
      debug: vi.fn(),
    });
    bridge.sync();

    for (const key of ['x', 'Enter', 'Escape']) {
      const event = { key } as KeyboardEvent;
      primary._onKeyDown(event);
      secondary._onKeyDown(event);
      expect(otherHostKey).toHaveBeenLastCalledWith(event);
    }
    expect(ownerHostKey).not.toHaveBeenCalled();
    expect(otherHostKey).toHaveBeenCalledTimes(3);

    for (const event of [
      { key: 'Escape', isComposing: true },
      { key: 'Enter', keyCode: 229 },
      { key: 'Process' },
    ]) {
      primary._onKeyDown(event as unknown as KeyboardEvent);
      expect(ownerHostKey).toHaveBeenLastCalledWith(event);
    }
    expect(ownerHostKey).toHaveBeenCalledTimes(3);
    bridge.dispose();
  });

  it('ignores null host views and patches a view that appears later', () => {
    const internal = { _primaryView: null, _secondaryView: null } as unknown as NonNullable<
      ReaderRuntime['_internalReader']
    >;
    const reader = { _internalReader: internal } as ReaderRuntime;
    const bridge = new ReaderHostKeyBridge({
      reader,
      nativeEditableFocused: () => false,
      consumesKey: () => false,
      debug: vi.fn(),
    });

    bridge.sync();

    const originalKeyDown = vi.fn();
    const view = {
      _onKeyDown: originalKeyDown,
    } as unknown as ReaderViewRuntime;
    Reflect.set(internal, '_primaryView', view);

    bridge.sync();

    const native = { key: 'x' } as KeyboardEvent;
    view._onKeyDown?.(native);
    expect(originalKeyDown).toHaveBeenCalledWith(native);
    bridge.dispose();
    expect(view._onKeyDown).toBe(originalKeyDown);
  });
});

describe('ReaderHostKeyBridge callback retirement', () => {
  it('keeps native forwarding at constant depth across idle split rescans', () => {
    const h = createRetirementHarness();
    h.nativeEditableFocused.mockReturnValue(false);
    h.consumesKey.mockReturnValue(false);
    h.bridge.sync();
    const primary = h.primary._onKeyDown;
    const secondary = h.secondary._onKeyDown;
    for (let i = 0; i < 1024; i++) h.bridge.sync();
    expect(h.primary._onKeyDown).toBe(primary);
    expect(h.secondary._onKeyDown).toBe(secondary);
    const event = { key: 'x' } as KeyboardEvent;
    primary?.(event);
    secondary?.(event);
    expect(h.nativeKeys).toEqual([
      { view: h.primary, event },
      { view: h.secondary, event },
    ]);
    expect(h.consumesKey).toHaveBeenCalledTimes(2);
    h.bridge.dispose();
  });

  it('releases callbacks for an absent view during sync while keeping the surviving view patched', () => {
    const h = createRetirementHarness();
    h.bridge.sync();
    const survivingKeyWrapper = h.primary._onKeyDown;
    Reflect.set(h.internal, '_secondaryView', null);

    h.bridge.sync();

    expect(h.secondary._onKeyDown).toBe(h.nativeKeyDown);
    expect(h.primary._onKeyDown).toBe(survivingKeyWrapper);
    const event = { key: 'j' } as KeyboardEvent;
    expect(h.secondary._onKeyDown?.(event)).toBe('native');
    expect(h.primary._onKeyDown?.(event)).toBeUndefined();
    expect(h.nativeKeys).toEqual([{ view: h.secondary, event }]);
    h.bridge.dispose();
  });

  it('preserves a foreign key callback replacement when the bridge is disposed', () => {
    const h = createRetirementHarness();
    h.bridge.sync();
    const foreignEvents: KeyboardEvent[] = [];
    const foreignKey = (event: KeyboardEvent) => {
      foreignEvents.push(event);
      return 'foreign';
    };
    h.primary._onKeyDown = foreignKey;

    h.bridge.dispose();

    expect(h.primary._onKeyDown).toBe(foreignKey);
    const event = { key: 'Enter' } as KeyboardEvent;
    expect(h.primary._onKeyDown?.(event)).toBe('foreign');
    expect(foreignEvents).toEqual([event]);
    expect(h.nativeKeys).toEqual([]);
    expect(h.secondary._onKeyDown).toBe(h.nativeKeyDown);
  });

  it('reclaims a live replacement while keeping older and disposed wrappers native', () => {
    const h = createRetirementHarness();
    const event = { key: 'j' } as KeyboardEvent;
    h.bridge.sync();
    const oldWrapper = h.primary._onKeyDown!;
    const foreign = vi.fn(oldWrapper);
    h.primary._onKeyDown = foreign;

    expect(oldWrapper(event)).toBe('native');
    expect(h.nativeEditableFocused).not.toHaveBeenCalled();
    h.bridge.sync();
    const newWrapper = h.primary._onKeyDown!;
    expect(newWrapper(event)).toBeUndefined();
    expect(foreign).not.toHaveBeenCalled();

    h.bridge.dispose();
    h.bridge.sync();
    expect(h.primary._onKeyDown).toBe(foreign);
    expect(h.secondary._onKeyDown).toBe(h.nativeKeyDown);
    expect(newWrapper(event)).toBe('native');
    expect(h.nativeEditableFocused).toHaveBeenCalledOnce();
    expect(foreign).toHaveBeenCalledWith(event);
  });

  it('retires queued keys on a replaced document even when the native view and window are reused', () => {
    const h = createRetirementHarness();
    h.bridge.sync();
    const previous = h.primary._onKeyDown!;
    const event = { key: 'j' } as KeyboardEvent;
    Reflect.set(h.primary._iframeWindow!, 'document', {});

    expect(previous(event)).toBe('native');
    h.bridge.sync();
    expect(previous(event)).toBe('native');
    expect(h.primary._onKeyDown?.(event)).toBeUndefined();
    expect(h.nativeEditableFocused).toHaveBeenCalledOnce();
    expect(h.nativeKeys).toEqual([
      { view: h.primary, event },
      { view: h.primary, event },
    ]);

    h.bridge.dispose();
    expect(h.primary._onKeyDown).toBe(h.nativeKeyDown);
  });

  it('retires one patch owner without disabling an overlapping owner', () => {
    const h = createRetirementHarness();
    const otherPolicy = vi.fn(() => true);
    const other = new ReaderHostKeyBridge({
      reader: { _internalReader: h.internal } as unknown as ReaderRuntime,
      nativeEditableFocused: otherPolicy,
      consumesKey: () => false,
      debug: vi.fn(),
    });
    h.bridge.sync();
    const lower = h.primary._onKeyDown!;
    other.sync();
    const upper = h.primary._onKeyDown!;
    h.bridge.dispose();

    const event = { key: 'j' } as KeyboardEvent;
    expect(lower(event)).toBe('native');
    expect(upper(event)).toBeUndefined();
    expect(h.primary._onKeyDown).toBe(upper);
    expect(otherPolicy).toHaveBeenCalledOnce();
    other.dispose();
    expect(upper(event)).toBe('native');
    expect(h.nativeEditableFocused).not.toHaveBeenCalled();
  });

  it('restores a late setter commit when installation reenters disposal', () => {
    const h = createRetirementHarness();
    let callback: ReaderViewRuntime['_onKeyDown'] = h.nativeKeyDown;
    let captured: ReaderViewRuntime['_onKeyDown'];
    Object.defineProperty(h.primary, '_onKeyDown', {
      get: () => callback,
      set: (next: typeof callback) => {
        if (next !== h.nativeKeyDown) {
          captured = next;
          h.bridge.dispose();
        }
        callback = next;
        h.bridge.sync();
      },
    });

    h.bridge.sync();

    expect(h.primary._onKeyDown).toBe(h.nativeKeyDown);
    expect(h.secondary._onKeyDown).toBe(h.nativeKeyDown);
    expect(captured!({ key: 'j' } as KeyboardEvent)).toBe('native');
    expect(h.nativeEditableFocused).not.toHaveBeenCalled();
  });

  it('hands key forwarding to a late Reading Mode overlay without admitting the hidden PDF', () => {
    const h = createRetirementHarness();
    const event = { key: 'j' } as KeyboardEvent;
    const overlay = { _onKeyDown: vi.fn((_event: KeyboardEvent) => 'reading') };
    h.bridge.sync();
    const pdfWrapper = h.primary._onKeyDown!;
    Reflect.set(h.internal, '_state', { primaryReadingModeEnabled: true });

    expect(pdfWrapper(event)).toBe('native');
    expect(h.nativeEditableFocused).not.toHaveBeenCalled();
    h.bridge.sync();
    expect(h.primary._onKeyDown).toBe(h.nativeKeyDown);
    Reflect.set(h.internal, '_primarySDTView', overlay);
    const nativeOverlay = overlay._onKeyDown;
    h.bridge.sync();
    const overlayWrapper = overlay._onKeyDown;
    expect(overlayWrapper(event)).toBeUndefined();
    expect(nativeOverlay).not.toHaveBeenCalled();

    Reflect.set(h.internal, '_primarySDTView', undefined);
    Reflect.set(h.internal, '_state', { primaryReadingModeEnabled: false });
    h.bridge.sync();
    expect(overlay._onKeyDown).toBe(nativeOverlay);
    expect(overlayWrapper(event)).toBe('reading');
    expect(h.primary._onKeyDown?.(event)).toBeUndefined();
    h.bridge.dispose();
    expect(h.primary._onKeyDown).toBe(h.nativeKeyDown);
  });

  it.each(['sync', 'dispose'] as const)(
    'delegates retained retired wrappers natively without Neo policy after %s',
    (retirement) => {
      const h = createRetirementHarness();
      h.bridge.sync();
      const retainedKey = h.primary._onKeyDown!;
      if (retirement === 'sync') {
        Reflect.set(h.internal, '_primaryView', null);
        h.bridge.sync();
      } else h.bridge.dispose();

      const event = { key: 'j' } as KeyboardEvent;
      expect(retainedKey.call(h.secondary, event)).toBe('native');
      expect(h.nativeKeys).toEqual([{ view: h.primary, event }]);
      expect(h.nativeEditableFocused).not.toHaveBeenCalled();
      expect(h.consumesKey).not.toHaveBeenCalled();
      h.bridge.dispose();
    },
  );

  it('retires all wrappers and restores independent patches before rethrowing a live restoration failure', () => {
    const h = createRetirementHarness();
    h.bridge.sync();
    const retainedPrimaryKey = h.primary._onKeyDown!;
    const retainedSecondaryKey = h.secondary._onKeyDown!;
    const failure = new Error('live key callback restoration failed');
    const event = { key: 'Enter' } as KeyboardEvent;
    const restoreKey = vi.fn(() => {
      expect(retainedSecondaryKey(event)).toBe('native');
      h.bridge.sync();
      throw failure;
    });
    Object.defineProperty(h.primary, '_onKeyDown', {
      configurable: true,
      get: () => retainedPrimaryKey,
      set: restoreKey,
    });

    let thrown: unknown;
    try {
      h.bridge.dispose();
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBe(failure);
    expect(h.secondary._onKeyDown).toBe(h.nativeKeyDown);
    expect(retainedPrimaryKey(event)).toBe('native');
    expect(h.nativeKeys).toEqual([
      { view: h.secondary, event },
      { view: h.primary, event },
    ]);
    expect(h.nativeEditableFocused).not.toHaveBeenCalled();
    expect(h.consumesKey).not.toHaveBeenCalled();
    expect(() => h.bridge.dispose()).not.toThrow();
    expect(restoreKey).toHaveBeenCalledOnce();
  });

  it('skips destroyed view properties while retiring their captured wrappers on sync', () => {
    const h = createRetirementHarness();
    h.bridge.sync();
    const retainedKey = h.secondary._onKeyDown!;
    h.destroyed.add(h.secondary);
    const deadProperty = vi.fn(() => {
      throw new Error('dead view property');
    });
    Object.defineProperty(h.secondary, '_onKeyDown', { get: deadProperty, set: deadProperty });

    expect(() => h.bridge.sync()).not.toThrow();

    const event = { key: 'j' } as KeyboardEvent;
    expect(retainedKey(event)).toBe('native');
    expect(h.nativeKeys).toEqual([{ view: h.secondary, event }]);
    expect(deadProperty).not.toHaveBeenCalled();
    expect(h.nativeEditableFocused).not.toHaveBeenCalled();
    expect(h.consumesKey).not.toHaveBeenCalled();
    h.bridge.dispose();
  });
});
