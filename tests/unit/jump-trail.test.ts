// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MainWindow } from '../../src/core/contracts';
import type { ReaderJumpLocation } from '../../src/core/navigation';
import { JumpTrailOverlay } from '../../src/main/jump-trail';
import type { NavigationTrailSnapshot } from '../../src/navigation/history';
import { ThemeManager } from '../../src/ui/theme';
import { nativeTabs } from '../fixtures/library-view';

const main = window as unknown as MainWindow;
const logger = { debug: () => {}, diagnostic: () => {} };
const pdf: ReaderJumpLocation = {
  kind: 'reader',
  tabID: 'closed-pdf',
  itemID: 12,
  libraryID: 1,
  position: { primary: false, pageIndex: 6, top: 402, left: 25 },
  trail: { source: 'Gallery', label: 'eq-4', pageIndex: 8, rect: [25, 40, 80, 90] },
};
const live: ReaderJumpLocation = {
  kind: 'reader',
  tabID: 'reader',
  itemID: 13,
  libraryID: 1,
  position: { primary: true, pageIndex: 3, top: 220, left: 0 },
};
const snapshot: NavigationTrailSnapshot = {
  locations: [
    { kind: 'tab', tabID: 'library' },
    { kind: 'tab', tabID: 'closed-bases', trail: { source: 'Bases' } },
    pdf,
    live,
    { ...pdf, trail: { source: 'Refs', label: '[18]' } },
    { ...pdf, itemID: 99, tabID: 'missing-pdf', trail: { source: 'PDF' } },
  ],
  index: 3,
  revision: 1,
};

let trail: JumpTrailOverlay;
let theme: ThemeManager;
const tabs = nativeTabs({
  selectedID: 'reader',
  _tabs: [
    { id: 'reader', type: 'reader', title: 'Reader attachment' },
    { id: 'library', type: 'library', title: 'My Library' },
  ],
});

beforeEach(() => {
  trail = new JumpTrailOverlay();
  theme = new ThemeManager(window, {
    get: <T extends boolean | number | string>(_key: string, fallback: T): T => fallback,
    observe: () => () => {},
  });
  tabs.selectedID = 'reader';
  Reflect.set(window, 'Zotero_Tabs', tabs);
  vi.stubGlobal('Zotero', {
    Items: {
      get: (id: number) =>
        id === 12 || id === 13
          ? {
              id,
              libraryID: 1,
              isAttachment: () => true,
              parentItemID: id === 12 ? 7 : undefined,
              parentItem:
                id === 12 ? { getDisplayTitle: () => 'A paper about signals' } : undefined,
              getDisplayTitle: () => 'Attachment title',
            }
          : false,
    },
  });
});

afterEach(() => {
  trail.close();
  theme.dispose();
  document.body.replaceChildren();
  Reflect.deleteProperty(window, 'Zotero_Tabs');
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function open(pin?: (location: ReaderJumpLocation, current: () => boolean) => Promise<boolean>) {
  const jump = vi.fn();
  trail.show(main, theme, { snapshot, language: 'en', logger, isCurrent: () => true, jump, pin });
  const root = document.querySelector('.neo-jump-trail')!;
  const list = root.querySelector('[role=listbox]')!;
  const row = (index: number) =>
    root.querySelector<HTMLElement>(`[role=option][data-index="${index}"]`)!;
  const preview = () => root.querySelector('[data-trail-preview]')?.textContent;
  return { root, list, row, preview, jump };
}

function press(key: string) {
  const event = new KeyboardEvent('keydown', { key, cancelable: true });
  trail.onKeyDown(event);
  expect(event.defaultPrevented).toBe(true);
}

function focusable() {
  const element = document.createElement('button');
  document.body.append(element);
  element.focus();
  return element;
}

describe('Jump Trail overlay', () => {
  it('distinguishes current, back and forward while previewing the selected target without navigating', () => {
    focusable();
    const view = open();
    expect(document.activeElement).toBe(view.list);
    expect(view.row(3).getAttribute('aria-current')).toBe('true');
    expect(view.row(3).getAttribute('data-source')).toBe('PDF');
    expect(view.preview()).toContain('Page 4 · Primary view');
    press('k');
    expect(view.row(2).getAttribute('aria-selected')).toBe('true');
    expect(view.row(2).getAttribute('data-source')).toBe('Gallery');
    expect(view.row(2).hasAttribute('aria-disabled')).toBe(false);
    expect(view.row(3).getAttribute('aria-current')).toBe('true');
    expect(view.preview()).toBe(
      'Back · Gallery · A paper about signals · eq-4 · Page 9 · Secondary view',
    );
    press('ArrowDown');
    press('j');
    expect(view.row(4).getAttribute('data-source')).toBe('Refs');
    expect(view.preview()).toContain('Forward · Refs · A paper about signals · [18]');
    expect(view.jump).not.toHaveBeenCalled();
    expect(view.row(0).getAttribute('data-source')).toBe('Library');
  });

  it('cancels a requested reopen without stealing focus while a navigation is settling', async () => {
    const origin = focusable();
    const pending = Promise.withResolvers<void>();
    trail.defer(
      pending.promise,
      () => true,
      () => open(),
    );
    press('Escape');
    pending.resolve();
    await pending.promise;
    expect(document.activeElement).toBe(origin);
    expect(document.querySelector('.neo-jump-trail')).toBeNull();
  });

  it('keeps an unavailable pointer target legible and permits click-to-jump to a closed PDF', () => {
    const origin = focusable();
    const view = open();
    const removed = view.row(1);
    removed.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
    expect(removed.getAttribute('data-source')).toBe('Bases');
    expect(removed.getAttribute('aria-disabled')).toBe('true');
    expect(removed.getAttribute('aria-selected')).toBe('true');
    expect(view.preview()).toContain('Target unavailable');
    press('Enter');
    removed.click();
    expect(view.row(5).getAttribute('aria-disabled')).toBe('true');
    expect(view.jump).not.toHaveBeenCalled();
    expect(view.root.isConnected).toBe(true);
    view.row(2).querySelector('span')!.click();
    expect(view.jump).toHaveBeenCalledExactlyOnceWith(2);
    expect(view.root.isConnected).toBe(false);
    expect(document.activeElement).toBe(origin);
  });

  it('closes without navigation on Enter at current or Escape after preview, restoring nested Reader focus', () => {
    const outer = document.createElement('iframe');
    document.body.append(outer);
    const inner = outer.contentDocument!.createElement('iframe');
    outer.contentDocument!.body.append(inner);
    const target = inner.contentDocument!.createElement('button');
    inner.contentDocument!.body.append(target);
    vi.stubGlobal('Services', { focus: { focusedWindow: inner.contentWindow } });
    const focus = vi.spyOn(target, 'focus');
    vi.spyOn(inner.contentWindow!, 'focus').mockImplementation(() => outer.focus());
    // JSDOM propagates focus only one frame up; establish the outer browser as well.
    outer.focus();
    target.focus();
    const current = open();
    focus.mockClear();
    press('Enter');
    expect(current.jump).not.toHaveBeenCalled();
    expect(current.root.isConnected).toBe(false);
    expect(focus).toHaveBeenCalledOnce();
    expect(document.activeElement).toBe(outer);
    target.focus();
    focus.mockClear();
    const back = open();
    press('ArrowUp');
    press('Escape');
    expect(back.jump).not.toHaveBeenCalled();
    expect(back.root.isConnected).toBe(false);
    expect(focus).toHaveBeenCalledOnce();
  });

  it('pins the selected Reader location without navigating and restores focus only on success', async () => {
    const origin = focusable();
    const pin = vi
      .fn<(location: ReaderJumpLocation) => Promise<boolean>>()
      .mockResolvedValueOnce(false)
      .mockResolvedValueOnce(true);
    const view = open(pin);
    press('ArrowUp');
    press('p');
    await vi.waitFor(() => expect(view.preview()).toContain('Could not pin this location'));
    expect(document.activeElement).toBe(view.list);
    press('p');
    await vi.waitFor(() => expect(view.root.isConnected).toBe(false));
    expect(pin.mock.calls.map(([location]) => location)).toEqual([pdf, pdf]);
    expect(view.jump).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(origin);
  });

  it('revokes a deferred pin when Escape closes the overlay on the same Reader tab', async () => {
    const ready = Promise.withResolvers<void>();
    const admitted = vi.fn();
    const view = open(async (location, current) => {
      await ready.promise;
      if (!current()) return false;
      admitted(location);
      return true;
    });
    press('p');
    press('Escape');
    ready.resolve();
    await ready.promise;
    expect(admitted).not.toHaveBeenCalled();
    expect(view.root.isConnected).toBe(false);
  });

  it('does not let a late pin close a replacement overlay or retake focus after a tab change', async () => {
    const { promise, resolve } = Promise.withResolvers<boolean>();
    focusable();
    const view = open(() => promise);
    press('p');
    tabs.select('library');
    trail.sync();
    expect(view.root.isConnected).toBe(false);
    focusable();
    const replacement = open();
    resolve(true);
    await Promise.resolve();
    expect(replacement.root.isConnected).toBe(true);
    expect(document.activeElement).toBe(replacement.list);
  });
});
