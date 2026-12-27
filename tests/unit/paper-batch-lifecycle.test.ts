// @vitest-environment jsdom
import { expect, it, vi } from 'vitest';
import { PaperBatch } from '../../src/platform/paper-batch';
import { withPaperBatch } from '../../src/platform/paper-engine';

vi.mock('../../src/platform/paper-engine', () => ({ withPaperBatch: vi.fn() }));
vi.mock('../../src/platform/paper-model', () => ({ paperModelInstalled: async () => true }));

it('evicts cached batch menu items in every window without touching other plugins', () => {
  const windows = [window, { document: document.implementation.createHTMLDocument() }];
  const batch = new PaperBatch((key) => key);
  const own = 'neo\\@test-neo-paper-batch-item';
  const sibling = `${own}-other`;
  vi.stubGlobal('Zotero', {
    getMainWindows: () => windows,
    MenuManager: {
      registerMenu: ({ menuID }: { menuID: string }) => `neo\\@test-${menuID}`,
      unregisterMenu: () => true,
    },
  });
  const menus = windows.map(({ document }) => {
    const menu = document.createElement('div');
    for (const key of [own, sibling]) {
      const item = document.createElement('menuitem');
      item.classList.add('zotero-custom-menu-item', key);
      menu.append(item);
    }
    document.body.append(menu);
    return menu;
  });
  try {
    batch.register('neo@test');
    batch.destroy();
    for (const menu of menus) {
      expect(menu.childElementCount).toBe(1);
      expect(menu.firstElementChild?.classList.contains(sibling)).toBe(true);
    }
  } finally {
    for (const menu of menus) menu.remove();
    vi.unstubAllGlobals();
  }
});

it('removes the closed owner’s footer and does not admit another batch while local IO drains', async () => {
  const waitingForPath = Promise.withResolvers<void>();
  const path = Promise.withResolvers<false>();
  const engineReleased = Promise.withResolvers<void>();
  type MenuContext = { menuElem: HTMLElement; items: unknown[] };
  type Menu = {
    menuID: string;
    menus: { onCommand(event: Event, context: MenuContext): void }[];
  };
  const menu = new Map<string, Menu>();
  const batch = new PaperBatch((key) => key);
  const parent = {
    id: 1,
    isRegularItem: () => true,
    getAttachments: () => [2],
    getDisplayTitle: () => 'Article',
  };
  const attachment = {
    id: 2,
    parentItem: parent,
    isRegularItem: () => false,
    isPDFAttachment: () => true,
    getFilePathAsync: () => {
      waitingForPath.resolve();
      return path.promise;
    },
  };
  vi.stubGlobal('Components', { utils: { waiveXrays: (value: object) => value } });
  vi.stubGlobal('IOUtils', {});
  vi.stubGlobal('Zotero', {
    getMainWindows: () => [window],
    MenuManager: {
      registerMenu: (options: Menu) => {
        menu.set(options.menuID, options);
        return options.menuID;
      },
      unregisterMenu: (id: string) => menu.delete(id),
    },
    Items: { get: () => attachment, getAsync: () => Promise.resolve(attachment) },
  });
  const scan = vi.fn();
  vi.mocked(withPaperBatch).mockImplementation(async (_owner, signal, run) => {
    const stop = Promise.withResolvers<never>();
    const abort = () => stop.reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    try {
      return await Promise.race([run(scan), stop.promise]);
    } finally {
      signal.removeEventListener('abort', abort);
      // Let the caller observe the rejected engine slot while the file path is still held.
      queueMicrotask(engineReleased.resolve);
    }
  });
  const body = document.createElement('main');
  body.id = 'appcontent';
  document.body.append(body);
  try {
    batch.register('paper-batch-test');
    const show = menu.get('neo-paper-batch-item')!.menus[0].onCommand!;
    const context = {
      menuElem: document.createElement('button'),
      items: [parent, attachment],
    };
    const open = () => show(new Event('command'), context);
    const footer = () => body.querySelector<HTMLElement>('[data-neo-paper-batch]');
    open();
    expect(footer()?.dataset.total).toBe('1');
    const force = footer()?.querySelector<HTMLInputElement>(
      '[data-neo-paper-batch-action="force"]',
    );
    expect(force?.checked).toBe(false);
    expect(withPaperBatch).not.toHaveBeenCalled();
    footer()?.querySelector<HTMLButtonElement>('[data-neo-paper-batch-action="start"]')?.click();
    await waitingForPath.promise;
    const pane = { lastFocusedElement: force };
    const previousTab = { lastFocusedElement: body };
    const queueTab = { lastFocusedElement: footer()?.querySelector('button') };
    vi.stubGlobal('ZoteroPane', pane);
    vi.stubGlobal('Zotero_Tabs', { _tabs: [previousTab, queueTab] });

    batch.close(window);
    expect(pane.lastFocusedElement).toBeNull();
    expect(queueTab.lastFocusedElement).toBeNull();
    expect(previousTab.lastFocusedElement).toBe(body);
    await engineReleased.promise;
    const deleting = vi.fn(async () => {});
    const removal = batch.withAdmissionStopped(deleting);
    expect(deleting).not.toHaveBeenCalled();
    await expect(batch.enqueue(window, [2], true, () => {})).resolves.toEqual({
      queued: 0,
      skipped: 1,
    });
    open();
    expect(footer()).toBeNull();

    path.resolve(false);
    await removal;
    expect(deleting).toHaveBeenCalledOnce();
    await vi.waitFor(() => {
      open();
      expect(footer()?.dataset.state).toBe('confirm');
    });
    expect(scan).not.toHaveBeenCalled();
  } finally {
    path.resolve(false);
    batch.destroy();
    body.remove();
    vi.unstubAllGlobals();
  }
});
