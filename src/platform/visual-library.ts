import {
  MAX_COMPARISON_PAPERS,
  type LibraryHost,
  type LibraryView,
  type LibraryWindow,
  type VisualRef,
} from '../core/visual-library';
import type { EcosystemJumpRequest } from '../core/ecosystem-jump';
import type { NavigationResult } from '../core/navigation';
import { visualLabel } from '../core/visual-label';
import { CleanupScope } from '../core/cleanup';
import { resolveVisual, ThumbnailCache, type IndexedPaper } from '../core/visual-target';
import { createAbortController } from './abort-controller';
import { isDeadObject, listenToNativeEvent, nativeObjectIdentity } from './cross-compartment';
import { paperProfileFiles } from './paper-profile-files';
import { loadCatalog, watchVisualIndex } from './visual-catalog';
import { equationServices } from './visual-equation';
import { exportPlan } from './visual-output';
import { VisualRenderer } from './visual-renderer';
import { unregisterZoteroMenu } from './zotero-app';

const CONTENT = 'chrome://zotero-neo-ui/content/visual-library';
const LAYOUT = 'comparisons.json';
interface TabOwner extends Window {
  Zotero_Tabs: {
    _tabs: readonly { lastFocusedElement?: Element | null }[];
    readonly selectedID: string | null;
    add(options: { type: string; title: string; data: { icon: string }; onClose(): void }): {
      id: string;
      container: Element;
    };
    select(id: string): void;
    close(id: string): void;
  };
  ZoteroPane?: { lastFocusedElement?: Element | null };
}
type OpenComparison = (IDs: ReadonlySet<number>, groupName?: string) => Promise<void>;
type GalleryJumpPort = {
  navigate(request: EcosystemJumpRequest, label?: string): Promise<NavigationResult>;
};

interface Tab {
  id: string;
  owner: TabOwner;
  browser: HTMLIFrameElement;
  signal: AbortSignal;
  ready: Promise<OpenComparison>;
  failed: boolean;
  dispose(): void;
}

// Serialize commits across fast close/reopen. The snapshot must outlive the tab's JS realm.
let saved = Promise.resolve();
function saveLayout(owner: Window, state: unknown) {
  const files = paperProfileFiles(owner, 'library', '');
  const snapshot = JSON.parse(JSON.stringify(state));
  const task = saved.then(() => files.write(LAYOUT, snapshot));
  saved = task.catch(() => {});
  return task;
}

async function mountLibrary(
  { owner, id, signal }: Tab,
  frame: LibraryWindow,
  scope: CleanupScope,
  comparisonPending: boolean,
  jumpPort: GalleryJumpPort | undefined,
): Promise<OpenComparison> {
  const renderer = new VisualRenderer(owner);
  const cache = new ThumbnailCache();
  let sources = new Map<string, IndexedPaper>();
  let view: LibraryView | undefined;
  let timer: number | undefined;
  let loading: Promise<void> | undefined;
  let dirty = false;
  let catalogReady = false;
  scope.add(() => {
    owner.clearTimeout(timer);
    renderer.destroy();
    sources.clear();
    cache.clear();
  });
  const target = (ref: VisualRef) => {
    signal.throwIfAborted();
    return resolveVisual(sources.get(ref.paper), ref);
  };
  const host: LibraryHost = {
    equationServices: (ref) => equationServices(owner, target(ref), signal),
    async preview(ref, longEdge, attempt) {
      attempt.throwIfAborted();
      const { item, box, paper, attachmentID } = target(ref);
      if (!Number.isFinite(longEdge)) throw new Error('Invalid crop size.');
      const size = Math.max(64, Math.min(3072, Math.round(longEdge)));
      const key = size <= 960 ? `${paper.hash}:${item.pageIndex}:${box.join(',')}:${size}` : '';
      const hit = key && cache.get(key);
      if (hit) return hit;
      const image = await renderer.render(
        attachmentID,
        paper.hash,
        item.pageIndex,
        box,
        size,
        attempt,
      );
      signal.throwIfAborted();
      attempt.throwIfAborted();
      if (key) cache.put(key, image);
      return image;
    },
    async jump(ref) {
      if (!jumpPort) throw new Error('Figure navigation is unavailable.');
      const { attachmentID, item, box, paper, panel } = target(ref);
      const attachment = await Zotero.Items.getAsync(attachmentID);
      if (!attachment || attachment.deleted) throw new Error('This attachment is unavailable.');
      const path = await attachment.getFilePathAsync();
      if (!path || (await IOUtils.computeHexDigest(path, 'sha256')) !== paper.hash)
        throw new Error('This attachment changed. Re-index the PDF.');
      signal.throwIfAborted();
      if (owner.Zotero_Tabs.selectedID !== id) throw new Error('The figure library is inactive.');
      const result = await jumpPort.navigate(
        {
          sourceWindow: owner,
          source: 'neo.gallery',
          target: {
            libraryID: attachment.libraryID,
            itemID: attachmentID,
            pageIndex: item.pageIndex,
            rect: box,
          },
          signal,
        },
        visualLabel(item, panel) || undefined,
      );
      if (result.kind === 'failed') throw result.error;
      if (result.kind !== 'completed' && result.kind !== 'unchanged')
        throw new Error('Could not open the figure in its PDF.');
    },
    save: (state) => saveLayout(owner, state),
    async exportNote(review) {
      const rows = review.rows.map(({ name, entries }) => ({ name, entries: entries.map(target) }));
      await exportPlan(
        owner,
        {
          reviewTitle: review.title,
          rows,
          discussion: review.discussion,
          footnotes: review.footnotes,
        },
        renderer,
        signal,
      );
    },
  };

  function refresh() {
    loading ??= (async () => {
      do {
        owner.clearTimeout(timer);
        timer = undefined;
        dirty = false;
        const result = await loadCatalog(owner, renderer, signal);
        signal.throwIfAborted();
        if (!dirty) {
          sources = result.papers;
          view!.update(
            Array.from(sources.values(), (entry) => entry.paper),
            result.unavailable,
          );
          catalogReady = true;
        }
      } while (dirty);
    })().finally(() => {
      loading = undefined;
    });
    return loading;
  }
  function reportFailure(error: unknown) {
    if (signal.aborted) return;
    if (!catalogReady) view?.update([], 1);
    Zotero.logError(error instanceof Error ? error : new Error(String(error)));
  }
  const schedule = () => {
    if (signal.aborted) return;
    dirty = true;
    owner.clearTimeout(timer);
    timer = owner.setTimeout(() => void refresh().catch(reportFailure), 150);
  };
  function publish(batch?: AbortSignal) {
    if (!batch || signal.aborted || batch.aborted || frame.document.hidden) return schedule();
    dirty = true;
    void refresh().catch(reportFailure);
    // Grid layout and IntersectionObserver dispatch happen on successive paints.
    // Let visible crops use the exclusive PDF slot before the next scan takes it.
    return new Promise<void>((resolve) => {
      let quiet = 0;
      let paint: number;
      const finish = () => {
        owner.cancelAnimationFrame(paint);
        owner.clearTimeout(limit);
        signal.removeEventListener('abort', finish);
        batch.removeEventListener('abort', finish);
        resolve();
      };
      const present = () => {
        quiet = loading || renderer.busy ? 0 : quiet + 1;
        if (quiet >= 2 || frame.document.hidden) finish();
        else paint = owner.requestAnimationFrame(present);
      };
      // A hidden tab, continuous scrolling or a slow crop cannot stall a batch.
      const limit = owner.setTimeout(finish, 2500);
      signal.addEventListener('abort', finish, { once: true });
      batch.addEventListener('abort', finish, { once: true });
      paint = owner.requestAnimationFrame(present);
    });
  }
  await saved;
  signal.throwIfAborted();
  const initial = await paperProfileFiles(owner, 'library', '').read(LAYOUT);
  signal.throwIfAborted();
  try {
    Services.scriptloader.loadSubScript(`${CONTENT}.js`, frame);
    if (!frame.NeoVisualLibrary) throw new Error('Figure library UI did not load.');
    view = frame.NeoVisualLibrary(host, initial, comparisonPending);
  } finally {
    delete frame.NeoVisualLibrary;
  }
  scope.add(() => {
    if (view && !isDeadObject(view) && !isDeadObject(frame)) view.destroy();
    view = undefined;
  });
  scope.add(watchVisualIndex(publish));
  const registration = Zotero.Notifier.registerObserver(
    {
      notify(event) {
        if (event !== 'redraw') schedule();
      },
    },
    ['item', 'collection', 'collection-item', 'tag', 'item-tag', 'trash'],
    'neo-visual-library',
  );
  scope.add(() => Zotero.Notifier.unregisterObserver(registration));
  void refresh().catch(reportFailure);
  return async (attachmentIDs, groupName) => {
    await refresh();
    signal.throwIfAborted();
    const ids = new Map<number, string>();
    for (const { attachmentID, paper } of sources.values()) {
      if (attachmentIDs.has(attachmentID)) ids.set(attachmentID, paper.id);
    }
    const selected: string[] = [];
    for (const attachmentID of attachmentIDs) {
      const id = ids.get(attachmentID);
      if (id !== undefined) selected.push(id);
    }
    view!.openComparison(selected, groupName);
  };
}

/** One native tab owns the editable profile layout, even in a multi-window session. */
export class VisualLibrary {
  #menu: string | false = false;
  #tab?: Tab;
  #destroyed = false;
  constructor(
    readonly title: () => string,
    readonly jumpPort?: GalleryJumpPort,
    readonly onHistoryKey?: (owner: Window, event: KeyboardEvent) => void,
  ) {}

  register(pluginID: string) {
    this.#destroyed = false;
    if (this.#menu || !Zotero.MenuManager) return;
    this.#menu = Zotero.MenuManager.registerMenu({
      pluginID,
      menuID: 'neo-visual-library',
      target: 'main/menubar/tools',
      menus: [
        {
          menuType: 'menuitem',
          onShowing: (_, { menuElem }) => {
            menuElem.setAttribute('label', this.title());
            menuElem.setAttribute('data-neo-visual-library', '');
          },
          onCommand: (_, { menuElem }) => {
            const owner = menuElem.ownerDocument.defaultView;
            if (owner && this.#menu) this.#select(this.#open(owner, false));
          },
        },
      ],
    });
  }

  async openComparison(
    owner: Window,
    attachmentIDs: readonly number[],
    groupName?: string,
  ): Promise<void> {
    const selected = new Set<number>();
    for (const id of attachmentIDs) {
      if (!Number.isSafeInteger(id) || id < 1) throw new Error('Invalid PDF attachment ID.');
      selected.add(id);
      if (selected.size > MAX_COMPARISON_PAPERS)
        throw new Error(`Select at most ${MAX_COMPARISON_PAPERS} PDFs to compare.`);
    }
    if (!selected.size) throw new Error('Select at least one indexed PDF to compare.');
    const tab = this.#open(owner, true);
    const open = await tab.ready;
    const { signal } = tab;
    signal.throwIfAborted();
    const stopped = Promise.withResolvers<never>();
    const abort = () => stopped.reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    try {
      await Promise.race([open(selected, groupName), stopped.promise]);
      this.#select(tab);
    } finally {
      signal.removeEventListener('abort', abort);
    }
  }

  #select(tab: Tab) {
    if (
      isDeadObject(tab.owner) ||
      tab.owner.closed ||
      isDeadObject(tab.browser) ||
      !tab.browser.isConnected
    )
      tab.dispose();
    tab.signal.throwIfAborted();
    tab.owner.Zotero_Tabs.select(tab.id);
    tab.owner.focus();
  }

  #open(window: Window, comparisonPending: boolean): Tab {
    if (this.#destroyed || isDeadObject(window) || window.closed)
      throw new Error('The figure library window is unavailable.');
    const active = this.#tab;
    if (
      active &&
      !active.failed &&
      !isDeadObject(active.owner) &&
      !active.owner.closed &&
      !isDeadObject(active.browser) &&
      active.browser.isConnected
    )
      return active;
    this.close();
    const owner = nativeObjectIdentity(window) as TabOwner;
    const scope = new CleanupScope();
    const lifetime = createAbortController();
    const { signal } = lifetime;
    const ready = Promise.withResolvers<OpenComparison>();
    // The Tools menu can open a tab without an API caller awaiting it.
    void ready.promise.catch(() => {});
    const dispose = () => {
      if (signal.aborted) return;
      if (this.#tab?.dispose === dispose) this.#tab = undefined;
      lifetime.abort(new Error('The figure library tab was closed.'));
      ready.reject(signal.reason);
      scope.dispose();
    };
    const tabs = owner.Zotero_Tabs;
    const { id, container } = tabs.add({
      type: 'neo-visuals',
      title: this.title(),
      data: { icon: 'image' },
      onClose: dispose,
    });
    try {
      // The privileged tab is a local chrome document. Do not set remote="false":
      // on Gecko 153 the presence of the attribute selects a remote process.
      const browser = owner.document.createXULElement('browser') as unknown as HTMLIFrameElement;
      // ZoteroPane remembers the last blurred element, including controls
      // inside this chrome browser. Clear only focus owned by the closed tab,
      // after the view tears down and before Zotero removes the tab panel.
      scope.add(() => {
        if (isDeadObject(browser) || isDeadObject(owner)) return;
        const content = browser.contentDocument;
        const forget = (slot: { lastFocusedElement?: Element | null }) => {
          const node = slot.lastFocusedElement;
          if (!node || isDeadObject(node)) return;
          if (
            nativeObjectIdentity(node) === nativeObjectIdentity(browser) ||
            (content && nativeObjectIdentity(node.ownerDocument) === nativeObjectIdentity(content))
          )
            slot.lastFocusedElement = null;
        };
        if (owner.ZoteroPane) forget(owner.ZoteroPane);
        tabs._tabs?.forEach(forget);
      });
      const tab: Tab = { owner, id, browser, signal, ready: ready.promise, failed: false, dispose };
      this.#tab = tab;
      browser.setAttribute('type', 'content');
      browser.setAttribute('disableglobalhistory', 'true');
      browser.setAttribute('flex', '1');
      browser.setAttribute('src', `${CONTENT}.html`);
      const onHistoryKey = this.onHistoryKey;
      const historyKey: EventListener | undefined =
        onHistoryKey &&
        ((event) => {
          if (!signal.aborted && tabs.selectedID === id && !event.defaultPrevented)
            onHistoryKey(owner, event as KeyboardEvent);
        });
      if (historyKey) listenToNativeEvent(scope, owner.document, 'keydown', historyKey);
      let mounting = false;
      listenToNativeEvent(scope, owner, 'unload', dispose, { once: true });
      listenToNativeEvent(
        scope,
        browser,
        'load',
        () => {
          if (mounting || scope.disposed) return;
          const frame = browser.contentWindow;
          if (!frame || frame.document.documentURI !== `${CONTENT}.html`) return;
          mounting = true;
          const content = nativeObjectIdentity(frame) as LibraryWindow;
          listenToNativeEvent(scope, content, 'pagehide', dispose, { once: true });
          if (historyKey) listenToNativeEvent(scope, content, 'keydown', historyKey);
          void mountLibrary(tab, content, scope, comparisonPending, this.jumpPort).then(
            ready.resolve,
            (error: unknown) => {
              if (signal.aborted) return;
              tab.failed = true;
              ready.reject(error);
              const message = content.document.createElement('p');
              message.setAttribute('role', 'alert');
              message.textContent =
                'Cannot load the figure library. Check the Neo profile directory.';
              content.document.body.replaceChildren(message);
              Zotero.logError(error instanceof Error ? error : new Error(String(error)));
            },
          );
        },
        true,
      );
      container.append(browser);
      return tab;
    } catch (error) {
      dispose();
      if (!isDeadObject(owner) && !owner.closed) tabs.close(id);
      throw error;
    }
  }

  close(window?: Window) {
    const tab = this.#tab;
    if (!tab || (window && (isDeadObject(window) || nativeObjectIdentity(window) !== tab.owner)))
      return;
    tab.dispose();
    if (!isDeadObject(tab.owner) && !tab.owner.closed) tab.owner.Zotero_Tabs.close(tab.id);
  }

  destroy() {
    this.#destroyed = true;
    const menu = this.#menu;
    this.#menu = false;
    try {
      if (menu) unregisterZoteroMenu(menu);
    } finally {
      this.close();
    }
  }
}
