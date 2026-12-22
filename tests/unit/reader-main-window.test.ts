import { afterEach, describe, expect, it, vi } from 'vitest';
import type { MainWindow } from '../../src/core/contracts';
import { readerOwnerWindow, type ReaderRuntime } from '../../src/toolkit/reader';

function reader(window: unknown): ReaderRuntime {
  return { _window: window } as unknown as ReaderRuntime;
}

function mainWindow() {
  return {
    closed: false,
    location: { href: 'chrome://zotero/content/zoteroPane.xhtml' },
  } as unknown as MainWindow;
}

afterEach(() => vi.unstubAllGlobals());

describe('Reader library-window ownership', () => {
  it('retains the actual tab owner without substituting another Main window', () => {
    vi.stubGlobal('Components', { utils: { isDeadWrapper: () => false } });
    const owner = mainWindow();
    Reflect.set(owner, 'opener', mainWindow());
    expect(readerOwnerWindow(reader(owner))).toBe(owner);
  });

  it('rejects a closed owner even when its opener is still live', () => {
    vi.stubGlobal('Components', { utils: { isDeadWrapper: () => false } });
    const owner = mainWindow();
    Reflect.set(owner, 'opener', mainWindow());
    Reflect.set(owner, 'closed', true);
    expect(readerOwnerWindow(reader(owner))).toBeUndefined();
  });

  it('does not dereference a destroyed Reader window', () => {
    const dead = {
      get closed() {
        throw new Error('Destroyed window must not be read');
      },
    };
    vi.stubGlobal('Components', { utils: { isDeadWrapper: (value: unknown) => value === dead } });
    expect(readerOwnerWindow(reader(dead))).toBeUndefined();
    expect(readerOwnerWindow(reader(undefined))).toBeUndefined();
  });
});
