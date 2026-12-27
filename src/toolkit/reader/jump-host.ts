import { readerPresentationView } from './presentation';
import type { MainWindow } from '../../core/contracts';
import type { EcosystemJumpTarget } from '../../core/ecosystem-jump';
import type { ReaderJumpLocation, ReaderJumpPosition } from '../../core/navigation';
import { cloneInto, nativeObjectIdentity } from '../../platform/cross-compartment';
import type {
  ReaderRuntime as ReaderHandle,
  ReaderLinkPosition,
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
  readonly selectedID: string | null;
  readonly _tabs: readonly ReaderTabRuntime[];
  select(tabID: string, reopening?: boolean): void;
}

interface ReaderTabRuntime {
  readonly id: string;
  readonly type: string;
  readonly data?: { readonly itemID?: number };
}

type ReaderWindowRuntime = MainWindow & {
  readonly Zotero_Tabs?: ReaderTabsRuntime;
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
  getByTabID(tabID: string): ReaderRuntime | undefined;
  open(
    itemID: number,
    location?: unknown,
    options?: {
      readonly allowDuplicate?: boolean;
      readonly openInBackground?: boolean;
      readonly window: MainWindow;
    },
  ): Promise<ReaderRuntime | undefined>;
}

interface ReaderHostRuntime {
  readonly Reader: ReaderServiceRuntime;
  readonly Items: { get(id: number): ReaderAttachmentRuntime | null | false };
  readonly File?: { pathToFile(path: string): ReaderFileRuntime };
}

interface NativePdfPosition {
  readonly pageIndex: number;
  readonly top: number;
  readonly left: number;
}

interface RestoreTab {
  readonly id: string;
  readonly tab: ReaderTabRuntime;
  reader: ReaderRuntime | undefined;
}

interface ReaderVisit {
  readonly itemID: number;
  readonly libraryID: number;
  /** Undefined means open a fresh tab even if this window already owns one. */
  readonly preferredTabID?: string | null;
}

interface PdfJump {
  readonly primary: boolean;
  readonly pageIndex: number;
  readonly top?: number;
  readonly left?: number;
  readonly rect?: EcosystemJumpTarget['rect'];
}

const RESTORE_TIMEOUT_MS = 10_000;
const RESTORE_POLL_MS = 50;

function hostRuntime(): ReaderHostRuntime {
  return Zotero as unknown as ReaderHostRuntime;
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
    !Number.isInteger(pageIndex) ||
    pageIndex < 0 ||
    !mode ||
    typeof mode !== 'object' ||
    !('name' in mode) ||
    mode.name !== 'XYZ' ||
    !Number.isFinite(left) ||
    !Number.isFinite(top)
  )
    return null;
  return { pageIndex, top, left };
}

// A centered PDF has a negative left margin in PDF units. Opening a
// sidebar changes that margin without any horizontal movement.
function horizontalAnchor(left: number, viewer: PdfViewerRuntime | undefined): number {
  const box = viewer?.container;
  return left < 0 && box && box.clientWidth > 0 && box.scrollWidth <= box.clientWidth ? 0 : left;
}

function parseViewerPosition(viewer: PdfViewerRuntime | undefined): NativePdfPosition | null {
  const location = viewer?._location;
  if (
    !location ||
    !Number.isInteger(location.pageNumber) ||
    location.pageNumber < 1 ||
    !Number.isFinite(location.top) ||
    !Number.isFinite(location.left)
  )
    return null;
  return {
    pageIndex: location.pageNumber - 1,
    top: location.top,
    left: horizontalAnchor(location.left, viewer),
  };
}

function pdfCoordinatesMatch(actual: NativePdfPosition, jump: PdfJump): boolean {
  return (
    actual.pageIndex === jump.pageIndex &&
    (jump.top === undefined || Math.abs(actual.top - jump.top) < 1) &&
    (jump.left === undefined || Math.abs(actual.left - jump.left) < 1)
  );
}

function atPdfDestination(
  actual: NativePdfPosition,
  jump: PdfJump,
  viewer: PdfViewerRuntime,
  view: ReaderViewRuntime,
  position: ReaderLinkPosition | undefined,
): boolean {
  if (position) {
    const container = viewer.container;
    const rect = view.getPositionBoundingViewRect?.(position);
    // The native PDF View returns the crop in scroll-container coordinates.
    return !!(
      container &&
      rect &&
      container.clientWidth > 0 &&
      container.clientHeight > 0 &&
      rect[0]! < container.scrollLeft + container.clientWidth &&
      rect[1]! < container.scrollTop + container.clientHeight &&
      rect[2]! > container.scrollLeft &&
      rect[3]! > container.scrollTop
    );
  }
  if (jump.top === undefined && jump.left === undefined)
    return (viewer.currentPageNumber ?? actual.pageIndex + 1) === jump.pageIndex + 1;
  return pdfCoordinatesMatch(actual, jump);
}

function validLocation(location: ReaderJumpLocation): boolean {
  const position = location.position;
  return (
    location.kind === 'reader' &&
    typeof location.tabID === 'string' &&
    location.tabID.length > 0 &&
    Number.isInteger(location.libraryID) &&
    location.libraryID > 0 &&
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

/** Resolve only the supplied library; an ID plus a key must describe the same target. */
export async function resolveEcosystemJumpItem(
  target: EcosystemJumpTarget,
): Promise<{ readonly itemID: number; readonly attachment: boolean } | null> {
  const { attachmentKey, itemID, libraryID } = target;
  const item =
    attachmentKey !== undefined
      ? await Zotero.Items.getByLibraryAndKeyAsync(libraryID, attachmentKey)
      : itemID === undefined
        ? null
        : await Zotero.Items.getAsync(itemID);
  if (!item || item.deleted || item.libraryID !== libraryID) return null;
  if (attachmentKey === undefined && item.id !== itemID) return null;
  const attachment = item.isAttachment();
  if (
    attachmentKey !== undefined &&
    (!attachment ||
      item.key !== attachmentKey ||
      (itemID !== undefined && item.id !== itemID && item.parentItemID !== itemID))
  )
    return null;
  return { itemID: item.id, attachment };
}

export class ReaderJumpHostAdapter {
  captureJumpLocation(tabID: string, itemID?: number): ReaderJumpLocation | null {
    if (!tabID) return null;
    try {
      const reader = hostRuntime().Reader.getByTabID(tabID);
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
      parseViewerPosition(viewer) ?? parseNativePosition(view._history?._currentLocation);
    return position ? { ...position, primary } : null;
  }

  hasViewMoved(
    reader: ReaderHandle,
    view: ReaderViewHandle,
    origin: ReaderJumpPosition,
  ): boolean | null {
    const current = this.captureViewPosition(reader, view);
    if (!current) return null;
    return current.primary !== origin.primary || !pdfCoordinatesMatch(current, origin);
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
      const view = viewHandle as ReaderViewRuntime;
      const primary = this.#viewPrimary(reader, view);
      if (!identity || primary === null) return null;
      const viewer = (view._iframeWindow as PdfWindow | undefined)?.PDFViewerApplication?.pdfViewer;
      return {
        ...identity,
        position: { ...position, left: horizontalAnchor(position.left, viewer), primary },
      };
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
      if (!validLocation(location)) return null;
      const { itemID, libraryID, position, tabID: preferredTabID } = location;
      return await this.#visitReader(
        window,
        { itemID, libraryID, preferredTabID },
        isCurrent,
        async (reader, tabID, current, deadline) => {
          if (position)
            return (await this.#navigateView(reader, position, current, deadline, beforeNavigate))
              ? tabID
              : null;
          return (await this.#wait(
            current,
            deadline,
            Promise.resolve(reader.focus?.()).then(() => true),
          ))
            ? tabID
            : null;
        },
      );
    } catch {
      // Native getters, callbacks and thenables can fail if their Reader is retired.
      return null;
    }
  }

  async navigateJump(
    window: MainWindow,
    itemID: number,
    target: EcosystemJumpTarget,
    openInNewTab: boolean,
    isCurrent: () => boolean,
  ): Promise<ReaderJumpLocation | null> {
    const { libraryID, pageIndex, top, left, rect } = target;
    return this.#visitReader(
      window,
      {
        itemID,
        libraryID,
        preferredTabID: openInNewTab
          ? undefined
          : ((window as ReaderWindowRuntime).Zotero_Tabs?.selectedID ?? null),
      },
      isCurrent,
      async (reader, tabID, current, deadline) => {
        if (pageIndex === undefined) {
          const focused = await this.#wait(
            current,
            deadline,
            Promise.resolve(reader.focus?.()).then(() => true),
          );
          if (!focused) return null;
          // A newly opened Reader can receive focus before PDF.js restores
          // the saved page. A tab-only receipt would lose the opening point.
          const view = this.#activeView(reader);
          const initialized = view?.initializedPromise;
          const exact = () => current() && this.#activeView(reader) === view;
          if (
            initialized &&
            !(await this.#wait(
              exact,
              deadline,
              Promise.resolve(initialized).then((ready) => ready !== false),
            ))
          )
            return null;
          if (!view || !(view._iframeWindow as PdfWindow | undefined)?.PDFViewerApplication)
            return this.#captureReader(reader, tabID, itemID);
          return this.#wait(exact, deadline, () => {
            if (view._scrolling) return null;
            const location = this.#captureReader(reader, tabID, itemID, view);
            return location?.position ? location : null;
          });
        }
        const position = await this.#navigateView(
          reader,
          { primary: true, pageIndex, top, left, rect },
          current,
          deadline,
        );
        return position ? { kind: 'reader', tabID, libraryID, itemID, position } : null;
      },
    );
  }

  async #visitReader<T>(
    window: MainWindow,
    { itemID, libraryID, preferredTabID }: ReaderVisit,
    isCurrent: () => boolean,
    visit: (
      reader: ReaderRuntime,
      tabID: string,
      current: () => boolean,
      deadline: number,
    ) => Promise<T | null>,
  ): Promise<T | null> {
    if (!isCurrent()) return null;
    const deadline = Date.now() + RESTORE_TIMEOUT_MS;
    const owner = window as ReaderWindowRuntime;
    const tabs = owner.Zotero_Tabs;
    if (owner.closed === true || !tabs) return null;
    const host = hostRuntime();
    const service = host.Reader;
    let selectedID = tabs.selectedID;
    let target: RestoreTab | null = null;
    const current = (): boolean => {
      if (
        Date.now() >= deadline ||
        !isCurrent() ||
        owner.closed === true ||
        owner.Zotero_Tabs !== tabs ||
        host.Reader !== service
      )
        return false;
      if (target) {
        const { id, tab, reader } = target;
        if (
          tabs._tabs.find((candidate) => candidate.id === id) !== tab ||
          !this.#tabMatches(tab, itemID, reader !== undefined) ||
          (reader &&
            (!this.#readerMatches(reader, owner, id, itemID) || service.getByTabID(id) !== reader))
        )
          return false;
      }
      return tabs.selectedID === selectedID;
    };

    const attachment = this.#availableAttachment(itemID, libraryID);
    if (!attachment || !current()) return null;
    if (!(await this.#wait(current, deadline, this.#attachmentReadable(attachment)))) return null;
    if (!current()) return null;

    if (preferredTabID !== undefined)
      target = this.#existingTab(owner, service, tabs, itemID, preferredTabID);
    if (!target) {
      const opened = await this.#wait(
        current,
        deadline,
        service.open(itemID, undefined, {
          allowDuplicate: true,
          openInBackground: true,
          window: owner,
        }),
      );
      if (!opened || !current()) return null;
      const id = opened.tabID;
      if (!id || !this.#readerMatches(opened, owner, id, itemID)) return null;
      const tab = tabs._tabs.find((candidate) => candidate.id === id);
      if (!tab || service.getByTabID(id) !== opened) return null;
      target = { id, tab, reader: opened };
    }
    if (!current()) return null;
    const { id, tab } = target;
    if (!target.reader) {
      selectedID = id;
      tabs.select(id, false);
      const reader = await this.#wait(current, deadline, () => {
        const registered = service.getByTabID(id);
        return this.#readerMatches(registered, owner, id, itemID) && tab.type === 'reader'
          ? registered
          : null;
      });
      if (!reader) return null;
      target.reader = reader;
    }

    const reader = target.reader;
    if (!current()) return null;
    if (reader._isReaderInitialized !== true) {
      const init = reader._initPromise;
      if (
        !init ||
        !current() ||
        !(await this.#wait(
          current,
          deadline,
          Promise.resolve(init).then(() => true),
        )) ||
        (reader as ReaderRuntime)._isReaderInitialized !== true
      )
        return null;
    }
    if (!this.#availableAttachment(itemID, libraryID) || !current()) return null;
    if (selectedID !== id) {
      selectedID = id;
      tabs.select(id, true);
    }
    if (!current()) return null;
    const result = await visit(reader, id, current, deadline);
    return current() ? result : null;
  }

  async #navigateView(
    reader: ReaderRuntime,
    jump: PdfJump,
    current: () => boolean,
    deadline: number,
    beforeNavigate?: (reader: ReaderHandle) => void,
  ): Promise<ReaderJumpPosition | null> {
    const { primary, pageIndex, left, top, rect } = jump;
    const initialView = readerPresentationView(reader, primary);
    const initialWindow = initialView?._iframeWindow as PdfWindow | undefined;
    if (initialWindow && !initialWindow.PDFViewerApplication && !initialView?.initializedPromise)
      return null;
    const target = await this.#wait(current, deadline, () => {
      const view = readerPresentationView(reader, primary);
      const window = view?._iframeWindow as PdfWindow | undefined;
      const viewer = window?.PDFViewerApplication?.pdfViewer;
      return view &&
        window &&
        viewer &&
        viewer.pagesCount !== 0 &&
        typeof view.navigate === 'function'
        ? { view, window, viewer, document: window.document }
        : null;
    });
    if (!target) return null;
    const { view, window, viewer, document } = target;
    const exact = () =>
      current() &&
      readerPresentationView(reader, primary) === view &&
      view._iframeWindow === window &&
      window.closed !== true &&
      window.document === document &&
      window.PDFViewerApplication?.pdfViewer === viewer;
    if (!exact()) return null;
    const initialized = view.initializedPromise;
    // Native PDF initialization can restore its saved viewport after PDF.js
    // exposes a pages count. Do not race that final native write.
    if (
      initialized &&
      !(await this.#wait(
        exact,
        deadline,
        Promise.resolve(initialized).then((ready) => ready !== false),
      ))
    )
      return null;
    beforeNavigate?.(reader);
    if (!exact()) return null;
    if (viewer.pagesCount !== undefined && pageIndex >= viewer.pagesCount) return null;
    // Both native calls need the Reader-realm position. Gecko hides the
    // plugin object's pageIndex from getPositionBoundingViewRect.
    const crop = rect
      ? nativeObjectIdentity(cloneInto({ position: { pageIndex, rects: [rect] } }, window))
      : undefined;
    if (beforeNavigate && viewer.scrollPageIntoView && left !== undefined && top !== undefined) {
      // A history restore isn't a PDF link. goToDestination installs a
      // delayed focus handler that can scroll back over the next traversal.
      const options = cloneInto(
        {
          pageNumber: pageIndex + 1,
          destArray: [pageIndex, { name: 'XYZ' }, left, top, null] as const,
          allowNegativeOffset: true,
        },
        window,
      );
      if (!exact()) return null;
      viewer.scrollPageIntoView(options);
    } else {
      const destination =
        crop ??
        cloneInto(
          left === undefined && top === undefined
            ? { pageIndex }
            : ({ dest: [pageIndex, { name: 'XYZ' }, left ?? null, top ?? null, null] } as const),
          window,
        );
      // This operation already owns the single coordinator receipt.
      const options = cloneInto(
        crop ? { skipHistory: true, behavior: 'instant' as const } : { skipHistory: true },
        window,
      );
      const navigate = view.navigate;
      if (!navigate || !exact()) return null;
      const navigation = Promise.resolve(navigate.call(view, destination, options)).then(
        () => true,
      );
      if (!(await this.#wait(exact, deadline, navigation))) return null;
    }
    const arrived = () => {
      if (view._scrolling) return null;
      viewer.update?.();
      const actual = parseViewerPosition(viewer);
      return actual && atPdfDestination(actual, jump, viewer, view, crop?.position) ? actual : null;
    };
    if (!(await this.#wait(exact, deadline, arrived)) || !exact()) return null;

    reader._internalReader?.focusView?.(primary);
    if (!exact()) return null;
    view.focus?.();
    if (!exact()) return null;
    window.focus();
    const settled = exact() && arrived();
    return settled && exact() ? { ...settled, primary } : null;
  }

  #identityLocation(tabID: string, itemID: number): ReaderJumpLocation | null {
    const item = this.#availableAttachment(itemID);
    if (typeof item?.libraryID !== 'number') return null;
    return { kind: 'reader', tabID, libraryID: item.libraryID, itemID };
  }

  #availableAttachment(itemID: number, libraryID?: number): ReaderAttachmentRuntime | null {
    const { Items } = hostRuntime();
    const item = Items.get(itemID);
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
      const parent = Items.get(parentID);
      if (!parent || parent.deleted === true || parent.isInTrash?.() === true) return null;
    }
    return item;
  }

  async #attachmentReadable(item: ReaderAttachmentRuntime): Promise<boolean> {
    const path = await item.getFilePathAsync?.();
    if (!path) return false;
    const file = hostRuntime().File?.pathToFile(path);
    return file?.exists?.() === true && file.isReadable?.() === true;
  }

  #activeView(reader: ReaderRuntime): ReaderViewRuntime | null {
    const internal = reader._internalReader;
    const primary = readerPresentationView(reader, true);
    const secondary = readerPresentationView(reader, false);
    if (internal?._lastView === primary && primary) return primary;
    if (internal?._lastView === secondary && secondary) return secondary;
    const isPrimary = internal?._lastViewPrimary ?? internal?._state?.primary;
    if (isPrimary === false && secondary) return secondary;
    return primary ?? secondary ?? null;
  }

  #viewPrimary(reader: ReaderRuntime, view: ReaderViewRuntime): boolean | null {
    if (readerPresentationView(reader, true) === view) return true;
    if (readerPresentationView(reader, false) === view) return false;
    return null;
  }

  #tabMatches(tab: ReaderTabRuntime, itemID: number, loaded = false): boolean {
    const { type } = tab;
    return (
      tab.data?.itemID === itemID &&
      (type === 'reader' || (!loaded && (type === 'reader-unloaded' || type === 'reader-loading')))
    );
  }

  #readerMatches(
    reader: ReaderRuntime | undefined,
    owner: ReaderWindowRuntime,
    id: string,
    itemID: number,
  ): reader is ReaderRuntime {
    return (
      reader !== undefined &&
      reader.tabID === id &&
      reader.itemID === itemID &&
      reader._window === owner &&
      reader._isTabClosed !== true
    );
  }

  #existingTab(
    owner: ReaderWindowRuntime,
    service: ReaderServiceRuntime,
    tabs: ReaderTabsRuntime,
    itemID: number,
    preferredTabID: string | null,
  ): RestoreTab | null {
    const match = (tab: ReaderTabRuntime | undefined): RestoreTab | null => {
      if (!tab || !this.#tabMatches(tab, itemID)) return null;
      const { id } = tab;
      const reader = service.getByTabID(id);
      if (reader && !this.#readerMatches(reader, owner, id, itemID)) return null;
      return { id, tab, reader: tab.type === 'reader' ? reader : undefined };
    };
    if (preferredTabID) {
      const preferred = match(tabs._tabs.find((tab) => tab.id === preferredTabID));
      if (preferred) return preferred;
    }
    for (const tab of tabs._tabs) {
      if (tab.id === preferredTabID) continue;
      const candidate = match(tab);
      if (candidate) return candidate;
    }
    return null;
  }

  #wait<T>(
    current: () => boolean,
    deadline: number,
    source: (() => T | null) | Promise<T>,
  ): Promise<T | null> {
    const { promise, resolve } = Promise.withResolvers<T | null>();
    let timer: ReaderTimer | null | undefined;
    const settle = (value: T | null) => {
      if (timer === null) return;
      clearTimeout(timer);
      timer = null;
      try {
        resolve(value !== null && current() ? value : null);
      } catch {
        resolve(null);
      }
    };
    const check = () => {
      try {
        if (!current()) return settle(null);
        const value = typeof source === 'function' ? source() : null;
        if (value !== null) return settle(value);
        timer = setTimeout(check, Math.min(RESTORE_POLL_MS, Math.max(0, deadline - Date.now())));
      } catch {
        settle(null);
      }
    };
    if (typeof source !== 'function') void source.then(settle, () => settle(null));
    check();
    return promise;
  }
}
