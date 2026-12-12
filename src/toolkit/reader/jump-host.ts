import { readerPresentationView } from './presentation';
import type { MainWindow } from '../../core/contracts';
import type { ReaderJumpLocation, ReaderJumpPosition } from '../../core/navigation';
import { cloneInto } from '../../platform/cross-compartment';
import type {
  ReaderRuntime as ReaderHandle,
  ReaderTimer,
  ReaderViewRuntime as ReaderViewHandle,
} from './contracts';
import type {
  PdfViewerRuntime,
  NativePdfWindow as PdfWindow,
  NativeReaderRuntime as ReaderRuntime,
  NativeReaderViewRuntime as ReaderViewRuntime,
} from './private-types';

interface ReaderTabsRuntime {
  readonly selectedID?: string;
  readonly _tabs?: readonly ReaderTabRuntime[];
  getTabIDByItemID?(itemID: number): string | undefined;
  select?(tabID: string, reopening?: boolean, options?: unknown): void;
}

interface ReaderTabRuntime {
  readonly id?: string;
  readonly type?: string;
  readonly data?: { readonly itemID?: number };
}

type ReaderWindowRuntime = MainWindow & {
  readonly Zotero_Tabs?: ReaderTabsRuntime;
  focus?(): void;
};

interface ReaderAttachmentRuntime {
  readonly id?: number;
  readonly libraryID?: number;
  readonly parentItemID?: number;
  readonly parentID?: number;
  readonly deleted?: boolean;
  readonly isInTrash?: () => boolean;
  isAttachment?(): boolean;
  getFilePathAsync?(): Promise<string | false>;
}

interface ReaderFileRuntime {
  exists?(): boolean;
  isReadable?(): boolean;
}

interface ReaderServiceRuntime {
  readonly _readers?: readonly ReaderRuntime[];
  getByTabID?(tabID: string): ReaderRuntime | null | undefined;
  open?(
    itemID: number,
    location?: unknown,
    options?: {
      readonly allowDuplicate?: boolean;
      readonly openInBackground?: boolean;
    },
  ): Promise<ReaderRuntime | void>;
}

interface ReaderHostRuntime {
  readonly Reader: ReaderServiceRuntime;
  readonly Items: { get(id: number): ReaderAttachmentRuntime | null | false };
  readonly File?: { pathToFile(path: string): ReaderFileRuntime };
  getMainWindow?(): MainWindow | null;
}

interface NativePdfPosition {
  readonly pageIndex: number;
  readonly top: number;
  readonly left: number;
}

interface RestoreTab {
  readonly id: string;
  readonly tab: ReaderTabRuntime | undefined;
  reader: ReaderRuntime | undefined;
}

const RESTORE_TIMEOUT_MS = 10_000;
const RESTORE_POLL_MS = 50;

function hostRuntime(): ReaderHostRuntime {
  return Zotero as unknown as ReaderHostRuntime;
}

function isReaderTabType(type: string | undefined): boolean {
  return type === 'reader' || type === 'reader-unloaded';
}

function parseNativePosition(value: unknown): NativePdfPosition | null {
  if (!value || typeof value !== 'object' || !('dest' in value)) return null;
  const destination = value.dest;
  if (!Array.isArray(destination) || destination.length < 4) return null;
  const pageIndex = destination[0];
  const mode = destination[1];
  const left = destination[2];
  const top = destination[3];
  if (
    typeof pageIndex !== 'number' ||
    !Number.isInteger(pageIndex) ||
    pageIndex < 0 ||
    !mode ||
    typeof mode !== 'object' ||
    !('name' in mode) ||
    mode.name !== 'XYZ' ||
    typeof left !== 'number' ||
    !Number.isFinite(left) ||
    typeof top !== 'number' ||
    !Number.isFinite(top)
  )
    return null;
  return { pageIndex, top, left };
}

function parseViewerPosition(location: PdfViewerRuntime['_location']): NativePdfPosition | null {
  if (
    !location ||
    !Number.isInteger(location.pageNumber) ||
    location.pageNumber < 1 ||
    !Number.isFinite(location.top) ||
    !Number.isFinite(location.left)
  )
    return null;
  return { pageIndex: location.pageNumber - 1, top: location.top, left: location.left };
}

function sameNativePosition(left: NativePdfPosition, right: ReaderJumpPosition): boolean {
  return (
    left.pageIndex === right.pageIndex &&
    Math.abs(left.top - right.top) < 1 &&
    Math.abs(left.left - right.left) < 1
  );
}

function validLocation(location: ReaderJumpLocation): boolean {
  const position = location.position;
  return (
    location.kind === 'reader' &&
    typeof location.tabID === 'string' &&
    location.tabID.length > 0 &&
    typeof location.libraryID === 'number' &&
    Number.isInteger(location.libraryID) &&
    location.libraryID > 0 &&
    typeof location.itemID === 'number' &&
    Number.isInteger(location.itemID) &&
    location.itemID > 0 &&
    (!position ||
      (typeof position.primary === 'boolean' &&
        Number.isInteger(position.pageIndex) &&
        position.pageIndex >= 0 &&
        Number.isFinite(position.top) &&
        Number.isFinite(position.left)))
  );
}

export class ReaderJumpHostAdapter {
  captureJumpLocation(tabID: string, itemID?: number): ReaderJumpLocation | null {
    if (!tabID) return null;
    try {
      const reader = hostRuntime().Reader.getByTabID?.(tabID) ?? null;
      const readerItemID = reader?.itemID;
      if (reader && readerItemID !== undefined) {
        if (itemID !== undefined && itemID !== readerItemID) return null;
        return this.#captureReader(reader, tabID, readerItemID);
      }
      return itemID === undefined ? null : this.#identityLocation(tabID, itemID);
    } catch {
      return null;
    }
  }

  captureReader(
    readerHandle: ReaderHandle,
    tabID?: string,
    requestedView?: ReaderViewHandle,
    capturedPosition?: ReaderJumpPosition | null,
  ): ReaderJumpLocation | null {
    try {
      const reader = readerHandle as ReaderRuntime;
      const id = tabID ?? reader.tabID;
      const itemID = reader.itemID;
      return id && itemID !== undefined
        ? this.#captureReader(reader, id, itemID, requestedView, capturedPosition)
        : null;
    } catch {
      // A retired Gecko Reader wrapper can throw even when reading its identity.
      return null;
    }
  }

  #captureReader(
    reader: ReaderRuntime,
    tabID: string,
    itemID: number,
    requestedView?: ReaderViewHandle,
    capturedPosition?: ReaderJumpPosition | null,
  ): ReaderJumpLocation | null {
    const identity = this.#identityLocation(tabID, itemID);
    if (!identity) return null;
    const view = (requestedView as ReaderViewRuntime | undefined) ?? this.#activeView(reader);
    if (!view) return identity;
    const position =
      capturedPosition === undefined ? this.#readViewPosition(reader, view) : capturedPosition;
    return position ? { ...identity, position } : identity;
  }

  captureViewPosition(
    readerHandle: ReaderHandle,
    viewHandle: ReaderViewHandle,
  ): ReaderJumpPosition | null {
    try {
      return this.#readViewPosition(readerHandle as ReaderRuntime, viewHandle as ReaderViewRuntime);
    } catch {
      return null;
    }
  }

  #readViewPosition(reader: ReaderRuntime, view: ReaderViewRuntime): ReaderJumpPosition | null {
    const primary = this.#viewPrimary(reader, view);
    if (primary === null) return null;
    const pdfWindow = view._iframeWindow as PdfWindow | undefined;
    const viewer = pdfWindow?.PDFViewerApplication?.pdfViewer;
    viewer?.update?.();
    const position =
      parseViewerPosition(viewer?._location) ??
      parseNativePosition(view._history?._currentLocation);
    return position ? { ...position, primary } : null;
  }

  hasViewMoved(
    reader: ReaderHandle,
    view: ReaderViewHandle,
    origin: ReaderJumpPosition,
  ): boolean | null {
    const current = this.captureViewPosition(reader, view);
    if (!current) return null;
    return current.primary === origin.primary && sameNativePosition(current, origin) ? false : true;
  }

  captureHardLocation(
    readerHandle: ReaderHandle,
    viewHandle: ReaderViewHandle,
    location: unknown,
  ): ReaderJumpLocation | null {
    try {
      const reader = readerHandle as ReaderRuntime;
      const tabID = reader.tabID;
      const itemID = reader.itemID;
      if (!tabID || itemID === undefined) return null;
      const position = parseNativePosition(location);
      if (!position) return null;
      const identity = this.#identityLocation(tabID, itemID);
      const primary = this.#viewPrimary(reader, viewHandle as ReaderViewRuntime);
      return identity && primary !== null
        ? { ...identity, position: { ...position, primary } }
        : null;
    } catch {
      return null;
    }
  }

  async restoreJumpLocation(
    window: MainWindow,
    location: ReaderJumpLocation,
    isCurrent: () => boolean,
    beforeNavigate: (reader: ReaderHandle) => void,
  ): Promise<string | null> {
    try {
      if (!validLocation(location) || !isCurrent()) return null;
      const { itemID, libraryID, position } = location;
      const deadline = Date.now() + RESTORE_TIMEOUT_MS;
      const owner = window as ReaderWindowRuntime;
      const tabs = owner.Zotero_Tabs;
      if (!tabs?.select) return null;
      const service = hostRuntime().Reader;
      let selectedID = tabs.selectedID;
      let target: RestoreTab | null = null;
      const current = (): boolean => {
        if (Date.now() >= deadline || !isCurrent() || owner.Zotero_Tabs !== tabs) return false;
        const captured = target;
        if (captured) {
          const nativeTabs = tabs._tabs;
          const tab = nativeTabs?.find((candidate) => candidate.id === captured.id);
          if (captured.tab ? tab !== captured.tab : nativeTabs && !tab) return false;
          if (tab && !this.#tabMatches(tab, itemID, captured.reader !== undefined)) return false;
          if (captured.reader) {
            if (
              !this.#readerMatches(captured.reader, owner, captured.id, itemID) ||
              !this.#registrationMatches(service, captured.id, captured.reader)
            )
              return false;
          }
        }
        return tabs.selectedID === selectedID;
      };

      const attachment = this.#availableAttachment(itemID, libraryID);
      if (!attachment || !current()) return null;
      const readable = await this.#bounded(this.#attachmentReadable(attachment), current, deadline);
      if (!readable?.value || !current()) return null;

      target = this.#existingTab(owner, tabs, itemID, location.tabID);
      if (!target) {
        if (!(await this.#focusOwnerWindow(owner, current, deadline)) || !current()) return null;
        const opening = service.open?.(itemID, undefined, {
          allowDuplicate: true,
          openInBackground: true,
        });
        if (!opening) return null;
        const opened = await this.#bounded(Promise.resolve(opening), current, deadline);
        if (!opened || !current()) return null;
        if (opened.value !== undefined) {
          const reader = opened.value;
          const id = reader.tabID;
          if (typeof id !== 'string' || !id || !this.#readerMatches(reader, owner, id, itemID))
            return null;
          target = await this.#waitUntil(
            current,
            () => {
              const nativeTabs = tabs._tabs;
              const tab = nativeTabs?.find((candidate) => candidate.id === id);
              if ((nativeTabs && !tab) || !this.#registrationMatches(service, id, reader))
                return null;
              return { id, tab, reader };
            },
            deadline,
          );
        } else {
          target = this.#existingTab(owner, tabs, itemID, location.tabID);
        }
      }
      if (!target || !current()) return null;
      const { id, tab } = target;
      if (!target.reader) {
        selectedID = id;
        tabs.select(id, false);
        const reader = await this.#waitUntil(
          current,
          () => {
            const registered = this.#registeredReader(id, service);
            return registered &&
              this.#readerMatches(registered, owner, id, itemID) &&
              tab?.type === 'reader'
              ? registered
              : null;
          },
          deadline,
        );
        if (!reader) return null;
        target.reader = reader;
      }

      const reader = target.reader;
      if (!current()) return null;
      if (reader._isReaderInitialized !== true) {
        const init = reader._initPromise;
        if (!init || !current() || !(await this.#bounded(Promise.resolve(init), current, deadline)))
          return null;
        if ((reader as ReaderRuntime)._isReaderInitialized !== true) return null;
      }
      if (!this.#availableAttachment(itemID, libraryID) || !current()) return null;
      if (selectedID !== id) {
        selectedID = id;
        tabs.select(id, true);
      }
      if (!current()) return null;
      if (position) {
        const restored = await this.#restoreView(
          reader,
          position,
          current,
          deadline,
          beforeNavigate,
        );
        return restored && current() ? id : null;
      }

      const focused = await this.#bounded(Promise.resolve(reader.focus?.()), current, deadline);
      return focused && current() ? id : null;
    } catch {
      // Native getters, callbacks and thenables can fail if their Reader is retired.
      return null;
    }
  }

  async #restoreView(
    reader: ReaderRuntime,
    position: ReaderJumpPosition,
    current: () => boolean,
    deadline: number,
    beforeNavigate: (reader: ReaderHandle) => void,
  ): Promise<boolean> {
    const initialWindow = readerPresentationView(reader, position.primary)?._iframeWindow as
      | PdfWindow
      | undefined;
    if (initialWindow && !initialWindow.PDFViewerApplication) return false;
    const target = await this.#waitUntil(
      current,
      () => {
        const view = readerPresentationView(reader, position.primary);
        const window = view?._iframeWindow as PdfWindow | undefined;
        const viewer = window?.PDFViewerApplication?.pdfViewer;
        return view && window && viewer && typeof view.navigate === 'function'
          ? { view, window, viewer, document: window.document }
          : null;
      },
      deadline,
    );
    if (!target) return false;
    const { view, window, viewer, document } = target;
    const exact = () =>
      current() &&
      readerPresentationView(reader, position.primary) === view &&
      view._iframeWindow === window &&
      window.document === document &&
      window.PDFViewerApplication?.pdfViewer === viewer;
    if (!exact()) return false;
    beforeNavigate(reader);
    if (!exact()) return false;
    const destination = cloneInto(
      { dest: [position.pageIndex, { name: 'XYZ' }, position.left, position.top, null] } as const,
      window,
    );
    const options = cloneInto({ skipHistory: true }, window);
    const navigate = view.navigate;
    if (!navigate || !exact()) return false;
    const navigated = await this.#bounded(
      Promise.resolve(navigate.call(view, destination, options)),
      exact,
      deadline,
    );
    if (!navigated) return false;
    const arrived = () => {
      viewer.update?.();
      const actual = parseViewerPosition(viewer._location);
      return actual && sameNativePosition(actual, position) ? true : null;
    };
    if (!(await this.#waitUntil(exact, arrived, deadline)) || !exact()) return false;

    reader._internalReader?.focusView?.(position.primary);
    if (!exact()) return false;
    view.focus?.();
    if (!exact()) return false;
    window.focus();
    return exact() && arrived() === true && exact();
  }

  #identityLocation(tabID: string, itemID: number): ReaderJumpLocation | null {
    const item = this.#availableAttachment(itemID);
    if (!item || typeof item.libraryID !== 'number' || !Number.isInteger(item.libraryID))
      return null;
    return { kind: 'reader', tabID, libraryID: item.libraryID, itemID };
  }

  #availableAttachment(itemID: number, libraryID?: number): ReaderAttachmentRuntime | null {
    try {
      const item = hostRuntime().Items.get(itemID);
      if (
        !item ||
        item.id !== itemID ||
        !Number.isInteger(item.libraryID) ||
        (libraryID !== undefined && item.libraryID !== libraryID) ||
        !item.isAttachment?.() ||
        item.deleted === true ||
        item.isInTrash?.() === true
      )
        return null;
      const parentID = item.parentItemID ?? item.parentID;
      if (typeof parentID === 'number' && parentID > 0) {
        const parent = hostRuntime().Items.get(parentID);
        if (!parent || parent.deleted === true || parent.isInTrash?.() === true) return null;
      }
      return item;
    } catch {
      return null;
    }
  }

  async #attachmentReadable(item: ReaderAttachmentRuntime): Promise<boolean> {
    try {
      const path = await item.getFilePathAsync?.();
      if (!path) return false;
      const file = hostRuntime().File?.pathToFile(path);
      return file?.exists?.() === true && file.isReadable?.() === true;
    } catch {
      return false;
    }
  }

  #activeView(reader: ReaderRuntime): ReaderViewRuntime | null {
    const internal = reader._internalReader;
    const primary = readerPresentationView(reader, true);
    const secondary = readerPresentationView(reader, false);
    if (internal?._lastView === primary && primary) return primary;
    if (internal?._lastView === secondary && secondary) return secondary;
    const isPrimary = internal?._lastViewPrimary ?? internal?._state?.primary;
    if (isPrimary === false && secondary) return secondary;
    if (isPrimary === true && primary) return primary;
    return primary ?? secondary ?? null;
  }

  #viewPrimary(reader: ReaderRuntime, view: ReaderViewRuntime): boolean | null {
    if (readerPresentationView(reader, true) === view) return true;
    if (readerPresentationView(reader, false) === view) return false;
    return null;
  }

  #tabMatches(tab: ReaderTabRuntime, itemID: number, loaded = false): boolean {
    const tabItemID = tab.data?.itemID;
    return (
      (loaded ? tab.type === 'reader' : isReaderTabType(tab.type)) &&
      (tabItemID === undefined || tabItemID === itemID)
    );
  }

  #registeredReader(id: string, service = hostRuntime().Reader): ReaderRuntime | undefined {
    return service.getByTabID?.(id) ?? service._readers?.find((reader) => reader.tabID === id);
  }

  #registrationMatches(service: ReaderServiceRuntime, id: string, reader: ReaderRuntime): boolean {
    const registered = this.#registeredReader(id, service);
    return registered === reader || (!registered && !service.getByTabID && !service._readers);
  }

  #readerMatches(
    reader: ReaderRuntime,
    owner: ReaderWindowRuntime,
    id: string,
    itemID: number,
  ): boolean {
    return (
      reader.tabID === id &&
      reader.itemID === itemID &&
      reader._window === owner &&
      reader._isTabClosed !== true
    );
  }

  #existingTab(
    owner: ReaderWindowRuntime,
    tabs: ReaderTabsRuntime,
    itemID: number,
    preferredTabID: string,
  ): RestoreTab | null {
    const match = (tab: ReaderTabRuntime | undefined, hint = false): RestoreTab | null => {
      if (!tab?.id || !this.#tabMatches(tab, itemID)) return null;
      const { id } = tab;
      const reader = this.#registeredReader(id);
      if (reader) {
        if (!this.#readerMatches(reader, owner, id, itemID)) return null;
      } else if (!hint && tab.data?.itemID !== itemID) {
        return null;
      }
      return { id, tab, reader };
    };
    const nativeTabs = tabs._tabs;
    const preferred = match(nativeTabs?.find((tab) => tab.id === preferredTabID));
    if (preferred) return preferred;
    for (const tab of nativeTabs ?? []) {
      if (tab.id === preferredTabID) continue;
      const candidate = match(tab);
      if (candidate) return candidate;
    }
    const hintedID = tabs.getTabIDByItemID?.(itemID);
    return match(
      nativeTabs?.find((tab) => tab.id === hintedID),
      true,
    );
  }

  async #focusOwnerWindow(
    owner: ReaderWindowRuntime,
    current: () => boolean,
    deadline: number,
  ): Promise<boolean> {
    const host = hostRuntime();
    if (host.getMainWindow?.() === owner) return true;
    owner.focus?.();
    return (
      (await this.#waitUntil(
        current,
        () => (host.getMainWindow?.() === owner ? true : null),
        deadline,
      )) === true
    );
  }

  async #waitUntil<T>(
    current: () => boolean,
    read: () => T | null,
    deadline: number,
  ): Promise<T | null> {
    while (current()) {
      const value = read();
      if (value !== null) return current() ? value : null;
      await new Promise<void>((resolve) =>
        setTimeout(resolve, Math.min(RESTORE_POLL_MS, Math.max(0, deadline - Date.now()))),
      );
    }
    return null;
  }

  async #bounded<T>(
    promise: Promise<T>,
    current: () => boolean,
    deadline: number,
  ): Promise<{ readonly value: T } | null> {
    let timer: ReaderTimer | undefined;
    const result = promise.then((value) => ({ value }));
    const retired = Promise.withResolvers<null>();
    const check = () => {
      const remaining = deadline - Date.now();
      try {
        if (remaining > 0 && current()) {
          timer = setTimeout(check, Math.min(RESTORE_POLL_MS, remaining));
          return;
        }
      } catch {
        // Unreadable ownership is retired just as a replaced tab is.
      }
      retired.resolve(null);
    };
    check();
    try {
      return await Promise.race([result, retired.promise]);
    } finally {
      clearTimeout(timer);
    }
  }
}
