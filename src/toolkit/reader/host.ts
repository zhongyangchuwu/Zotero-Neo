import type { MainWindow } from '../../core/contracts';
import type { ReaderEventRuntime, ReaderRuntime, ReaderViewRuntime } from './contracts';
import type { NativeReaderRuntime } from './private-types';
import { isDeadObject } from '../../platform/cross-compartment';
import { readerPresentationViews } from './presentation';

type ReaderEventName = 'renderToolbar' | 'renderTextSelectionPopup';
export type ReaderEventListener = (event: ReaderEventRuntime) => void;

interface ReaderService {
  readonly _readers: readonly ReaderRuntime[];
  getByTabID(tabID: string): ReaderRuntime | undefined;
  registerEventListener(
    name: ReaderEventName,
    listener: ReaderEventListener,
    pluginID: string,
  ): void;
  unregisterEventListener(name: ReaderEventName, listener: ReaderEventListener): void;
}

type OwnerWindow = MainWindow & {
  readonly Zotero_Tabs?: {
    readonly selectedID?: string | null;
  };
};

function readerService(): ReaderService {
  // Native host service shape is confined to Toolkit.
  const host = Zotero as unknown as { readonly Reader: ReaderService };
  return host.Reader;
}

export function registerReaderEvent(
  name: ReaderEventName,
  listener: ReaderEventListener,
  pluginID: string,
): void {
  readerService().registerEventListener(name, listener, pluginID);
}

export function unregisterReaderEvent(name: ReaderEventName, listener: ReaderEventListener): void {
  readerService().unregisterEventListener(name, listener);
}

/** Snapshot the native inventory so cleanup and attachment can safely reenter Zotero. */
export function readerInventory(): readonly ReaderRuntime[] {
  return readerService()._readers.slice();
}

export function readerByTabID(tabID: string): ReaderRuntime | null {
  return readerService().getByTabID(tabID) ?? null;
}

export function readerSelectedTabID(window: MainWindow): string | undefined {
  const owner = window as OwnerWindow;
  return owner.Zotero_Tabs?.selectedID ?? undefined;
}

export function readerInstanceID(reader: ReaderRuntime): string | undefined {
  // Opaque handles are the actual host objects.
  const native = reader as NativeReaderRuntime;
  return native._instanceID;
}

export function readerOwnerWindow(reader: ReaderRuntime): MainWindow | undefined {
  const native = reader as NativeReaderRuntime;
  const owner = native._window;
  return owner && !isDeadObject(owner) && !owner.closed ? owner : undefined;
}

export function readerWindow(reader: ReaderRuntime): Window | undefined {
  const native = reader as NativeReaderRuntime;
  return native._iframeWindow;
}

export function readerPrimaryWindow(reader: ReaderRuntime): Window | undefined {
  const native = reader as NativeReaderRuntime;
  return native._internalReader?._primaryView?._iframeWindow;
}

export function readerIsClosed(reader: ReaderRuntime): boolean {
  const native = reader as NativeReaderRuntime;
  return native._isTabClosed === true;
}

export function readerViewForWindow(
  reader: ReaderRuntime,
  window: Window,
): ReaderViewRuntime | null {
  return readerPresentationViews(reader).find((view) => view._iframeWindow === window) ?? null;
}

/** Exact owner/tab eligibility used by native producer receipts. */
export function readerTabIsActive(reader: ReaderRuntime): boolean {
  const { tabID } = reader;
  const owner = readerOwnerWindow(reader);
  return !!tabID && !!owner && !readerIsClosed(reader) && readerSelectedTabID(owner) === tabID;
}
