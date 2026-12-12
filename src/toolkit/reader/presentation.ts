import { isDeadObject } from '../../platform/cross-compartment';
import type { ReaderRuntime } from './contracts';
import type {
  InternalReaderRuntime,
  NativeReaderRuntime,
  NativeReaderViewRuntime,
} from './private-types';

function liveInternalReader(reader: ReaderRuntime): InternalReaderRuntime | undefined {
  if (isDeadObject(reader)) return undefined;
  const internal = (reader as NativeReaderRuntime)._internalReader;
  return internal && !isDeadObject(internal) ? internal : undefined;
}

function displayedView(
  internal: InternalReaderRuntime | undefined,
  primary: boolean,
): NativeReaderViewRuntime | undefined {
  if (!internal) return undefined;
  return primary
    ? (internal._primarySDTView ??
        (internal._state?.primaryReadingModeEnabled ? undefined : internal._primaryView))
    : (internal._secondarySDTView ??
        (internal._state?.secondaryReadingModeEnabled ? undefined : internal._secondaryView));
}

export function readerPresentationView(
  reader: ReaderRuntime,
  primary: boolean,
): NativeReaderViewRuntime | undefined {
  const view = displayedView(liveInternalReader(reader), primary);
  return view && !isDeadObject(view) ? view : undefined;
}

export function readerHasPresentation(
  reader: ReaderRuntime,
  view: NativeReaderViewRuntime,
): boolean {
  if (isDeadObject(view)) return false;
  const internal = liveInternalReader(reader);
  return displayedView(internal, true) === view || displayedView(internal, false) === view;
}

/** Resolve each split's displayed presentation, including the native Reading Mode overlay. */
export function readerPresentationViews(reader: ReaderRuntime): readonly NativeReaderViewRuntime[] {
  const views: NativeReaderViewRuntime[] = [];
  const internal = liveInternalReader(reader);
  const primary = displayedView(internal, true);
  const secondary = displayedView(internal, false);
  if (primary && !isDeadObject(primary)) views.push(primary);
  if (secondary && !isDeadObject(secondary)) views.push(secondary);
  return views;
}

interface ViewLease {
  readonly view: NativeReaderViewRuntime;
  readonly current: () => boolean;
}
const leases = new WeakMap<Window, ViewLease>();

/** Bind private native capabilities to one exact presentation; cleanup cannot retire a successor. */
export function leaseReaderPresentation(
  window: Window,
  view: NativeReaderViewRuntime,
  current: () => boolean,
): () => void {
  const lease = { view, current };
  leases.set(window, lease);
  return () => {
    if (leases.get(window) === lease) leases.delete(window);
  };
}

export function currentReaderPresentation(window: Window): NativeReaderViewRuntime | null {
  const lease = leases.get(window);
  return lease?.current() && leases.get(window) === lease ? lease.view : null;
}

export function readerReadingMode(window: Window): boolean {
  return window.document.getElementById?.('sdt-content')?.id === 'sdt-content';
}
