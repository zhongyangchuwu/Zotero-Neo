import { CleanupFailure, type Cleanup } from '../../core/cleanup';
import { cloneInto, isDeadObject, sameNativeNode } from '../../platform/cross-compartment';
import { asElement } from '../../platform/dom';
import type { ReaderNativeOutlineEntry, ReaderRuntime } from './contracts';
import type { InternalReaderRuntime, NativeReaderRuntime } from './private-types';
import { readerWindow } from './host';

type ReaderSidebarState = Pick<
  NonNullable<InternalReaderRuntime['_state']>,
  'sidebarOpen' | 'sidebarView' | 'outline'
>;
type ReaderSidebarPane = NonNullable<ReaderSidebarState['sidebarView']>;
export function readerSidebarState(reader: ReaderRuntime): ReaderSidebarState | undefined {
  return (reader as NativeReaderRuntime)._internalReader?._state;
}

export function readerOpenSidebarPane(
  state: ReaderSidebarState | undefined,
): ReaderSidebarPane | null {
  const pane = state?.sidebarView;
  return state?.sidebarOpen &&
    (pane === 'outline' || pane === 'annotations' || pane === 'thumbnails')
    ? pane
    : null;
}
export function readerPageLabels(reader: ReaderRuntime): readonly string[] | undefined {
  return (reader as NativeReaderRuntime)._internalReader?._state?.pageLabels;
}
export function setReaderSidebar(
  reader: ReaderRuntime,
  pane: ReaderSidebarPane,
  current = () => true,
): void {
  if (!current()) return;
  const owner = reader as NativeReaderRuntime;
  const internal = owner._internalReader;
  const window = readerWindow(reader);
  if (!internal || !window || isDeadObject(window) || window.closed) return;
  const document = window.document;
  const wasOpen = internal._state?.sidebarOpen === true;
  const previous = internal._state?.sidebarView;
  internal.setSidebarView?.(pane);
  if (
    !current() ||
    owner._internalReader !== internal ||
    readerWindow(reader) !== window ||
    isDeadObject(window) ||
    window.closed ||
    window.document !== document
  )
    return;
  const state = internal._state;
  // An explicit focus request reasserts open, but must not undo a concurrent close.
  if (
    (state?.sidebarOpen === true) === wasOpen &&
    (state?.sidebarView === pane || state?.sidebarView === previous)
  )
    internal.toggleSidebar?.(true);
}
export function closeReaderSidebar(reader: ReaderRuntime): void {
  (reader as NativeReaderRuntime)._internalReader?.toggleSidebar?.(false);
}
export function readerSidebarContainsTarget(
  reader: ReaderRuntime,
  target: EventTarget | null,
): boolean {
  const element = asElement(target);
  const window = readerWindow(reader);
  return (
    !!element &&
    !isDeadObject(element) &&
    !!window &&
    !isDeadObject(window) &&
    sameNativeNode(window.document, element.ownerDocument) &&
    !!element.closest?.('#sidebarContainer')
  );
}
export function readerSidebarPaneForTarget(
  reader: ReaderRuntime,
  target: Element,
): ReaderSidebarPane | null {
  const window = readerWindow(reader);
  if (!window || isDeadObject(window) || window.closed || isDeadObject(target)) return null;
  const { document } = window;
  const pane = readerOpenSidebarPane(readerSidebarState(reader));
  if (
    !document ||
    !pane ||
    !target.isConnected ||
    !sameNativeNode(document, target.ownerDocument) ||
    readerSidebarTargetHidden(target)
  )
    return null;
  return document.getElementById(`${pane}View`)?.contains(target) ? pane : null;
}

/** Insert independent sections beside Zotero's panes, never into a pane's managed content. */
export function readerSidebarSectionAnchor(window: Window): HTMLElement | null {
  const content = window.document.getElementById('sidebarContent');
  return content?.isConnected && content.parentElement?.id === 'sidebarContainer' ? content : null;
}

export function readerSidebarTargetHidden(target: Element): boolean {
  return !!target.closest('.viewWrapper.hidden');
}
export function readerOutlineContainer(document: Document): HTMLElement | null {
  const root = document.getElementById('outlineView');
  return root?.isConnected ? root.parentElement : null;
}
export function readerSidebarFocusTarget(
  document: Document,
  pane: ReaderSidebarPane,
): HTMLElement | null {
  if (pane === 'outline') return document.getElementById('outlineView');
  if (pane === 'annotations')
    return (
      document.querySelector<HTMLElement>('#annotationsView .annotation.selected') ??
      document.querySelector<HTMLElement>('#annotationsView .annotation') ??
      document.getElementById('annotationsView')
    );
  return document.querySelector<HTMLElement>('#thumbnailsView .thumbnails');
}

/** Zotero can move PDF.js text-layer focus again to its screen-reader cursor. */
export function readerTextLayerFocused(document: Document): boolean {
  return (
    document.hasFocus() && !!document.activeElement?.matches('.textLayer, .a11y-cursor-target')
  );
}

/** Sends native navigation to the exact pane; establishes its active row before Enter. */
export function dispatchReaderSidebarKey(
  reader: ReaderRuntime,
  target: Element,
  key: string,
  current = () => true,
): void {
  const window = readerWindow(reader) as (Window & typeof globalThis) | undefined;
  const pane = readerSidebarPaneForTarget(reader, target);
  if (!window || isDeadObject(window) || !pane) return;
  const outline = pane === 'outline' ? target.ownerDocument.getElementById('outlineView') : null;
  if (outline && !outline.querySelector('.item')) return;
  const dispatch = (key: string): void => {
    (outline ?? target).dispatchEvent(
      new window.KeyboardEvent(
        'keydown',
        cloneInto({ key, bubbles: true, cancelable: true }, window),
      ),
    );
  };
  if (outline && key !== 'ArrowDown' && !outline.querySelector('.active')) {
    dispatch('ArrowDown');
    if (
      !current() ||
      readerWindow(reader) !== window ||
      target.ownerDocument.getElementById('outlineView') !== outline ||
      readerSidebarPaneForTarget(reader, target) !== pane ||
      !sameNativeNode(target, asElement(window.document.activeElement))
    )
      return;
  }
  if (key !== 'Enter' || outline?.querySelector('.active')) dispatch(key);
}

function containsOutlineNode(nodes: NodeList): boolean {
  for (const node of nodes) {
    const element = asElement(node);
    if (
      element &&
      (element.id === 'outlineView' ||
        element.id === 'sidebarContainer' ||
        element.querySelector('#outlineView'))
    )
      return true;
  }
  return false;
}

const OUTLINE_ADORNMENTS = '[data-zv-outline-badge], [data-zv-outline-count]';

export function readerOutlineMutation(record: MutationRecord): boolean {
  const target = asElement(record.target) ?? record.target.parentElement;
  if (
    !target ||
    target.closest('#zv-reader-marks, #zv-reader-captions, #annotationsView, #thumbnailsView')
  )
    return false;
  if (target.closest('#outlineView')) {
    if (record.type === 'attributes' || target.closest(OUTLINE_ADORNMENTS)) return false;
    if (record.type !== 'childList' || record.removedNodes.length) return true;
    for (const node of record.addedNodes)
      if (!asElement(node)?.matches(OUTLINE_ADORNMENTS)) return true;
    return false;
  }
  return (
    target.parentElement?.id === 'sidebarContent' ||
    (record.type === 'childList' &&
      (containsOutlineNode(record.addedNodes) || containsOutlineNode(record.removedNodes)))
  );
}

type SidebarObserver = (outlineChanged: boolean, outlineAppearanceChanged: boolean) => void;
const sidebarObservers = new WeakMap<
  Document,
  {
    listeners: Set<SidebarObserver>;
    observer: MutationObserver;
  }
>();

/** One native mutation stream per Reader document. Subscribers reconcile live state, not records. */
export function observeReaderSidebar(
  window: Window & typeof globalThis,
  document: Document,
  callback: SidebarObserver,
): Cleanup {
  let subscription = sidebarObservers.get(document);
  if (!subscription) {
    if (!window.MutationObserver) return () => {};
    const listeners = new Set<SidebarObserver>();
    const observer = new window.MutationObserver((records) => {
      if (sidebarObservers.get(document)?.listeners !== listeners) return;
      const outline = records.some(readerOutlineMutation);
      const appearance =
        outline ||
        records.some((record) => {
          if (record.type !== 'attributes') return false;
          const target = asElement(record.target);
          return (
            !!target && !!target.closest('#outlineView') && !target.closest(OUTLINE_ADORNMENTS)
          );
        });
      const failure = new CleanupFailure();
      for (const notify of [...listeners])
        if (listeners.has(notify)) failure.run(() => notify(outline, appearance));
      failure.rethrow();
    });
    subscription = { listeners, observer };
    sidebarObservers.set(document, subscription);
    try {
      observer.observe(
        document,
        cloneInto(
          {
            childList: true,
            subtree: true,
            characterData: true,
            attributes: true,
            attributeFilter: ['class', 'id', 'aria-label', 'aria-selected'],
          },
          window,
        ),
      );
    } catch (error) {
      sidebarObservers.delete(document);
      const failure = new CleanupFailure();
      failure.record(error);
      failure.run(() => observer.disconnect());
      failure.rethrow();
    }
  }
  const { listeners, observer } = subscription;
  // Resubscribing the same callback must not receive an old delivery mid-retirement.
  const listener: SidebarObserver = (outline, appearance) => callback(outline, appearance);
  listeners.add(listener);
  return () => {
    if (!listeners.delete(listener) || listeners.size) return;
    sidebarObservers.delete(document);
    if (!isDeadObject(observer)) observer.disconnect();
  };
}

const STYLE = `
[data-zv-outline-navigation] {
  --zv-outline-section: #4c78a8; --zv-outline-subsection: #6d7b91;
  --zv-outline-figure: #95551f; --zv-outline-table: #286f5e;
}
html[data-color-scheme="dark"] [data-zv-outline-navigation] {
  --zv-outline-section: #82b1e5; --zv-outline-subsection: #a5b4ca;
  --zv-outline-figure: #e0a06b; --zv-outline-table: #72bdac;
}
#sidebarContent > .viewWrapper[data-zv-outline-navigation]:not(.hidden) {
  display: flex; flex-direction: column; height: 100%; min-height: 0;
}
[data-zv-outline-navigation] > #outlineView {
  flex: 1 1 auto; min-height: 0; height: auto; overflow: auto;
}
#outlineView .zv-outline-badge {
  display: inline-flex; flex: none; align-items: center; gap: 3px;
  margin-inline-end: 6px; padding: 0 4px; border: 1px solid currentColor;
  border-radius: 3px; color: inherit; font-size: 10px; font-weight: 600;
  line-height: 16px; vertical-align: middle;
}
#outlineView .zv-outline-badge[data-zv-outline-kind="section"] {
  --zv-outline-tone: var(--zv-outline-section);
}
#outlineView .zv-outline-badge[data-zv-outline-kind="subsection"] {
  --zv-outline-tone: var(--zv-outline-subsection);
}
#outlineView .zv-outline-badge[data-zv-outline-kind="figure"] {
  --zv-outline-tone: var(--zv-outline-figure);
}
#outlineView .zv-outline-badge[data-zv-outline-kind="table"] {
  --zv-outline-tone: var(--zv-outline-table);
}
#outlineView .zv-outline-badge[data-zv-outline-kind] {
  border-color: var(--zv-outline-tone, currentColor);
  background-color: color-mix(in srgb, var(--zv-outline-tone, currentColor) 12%, transparent);
}
#outlineView .zv-outline-count {
  display: inline-flex; flex: none; margin-inline: 6px;
  font-size: 11px; opacity: .65;
}
`;
export interface ReaderOutlineDecoration {
  readonly rowIndex: number;
  readonly badge: { readonly kind: string; readonly label: string; readonly text: string } | null;
  readonly count: { readonly label: string; readonly text: string } | null;
}

/** Reversible host decoration only; authored hierarchy/kind/ordinal policy stays in the feature. */
export class ReaderSidebarDecoration {
  #style: HTMLStyleElement | null = null;
  #decorated = new Set<HTMLElement>();
  update(document: Document, rows: readonly ReaderOutlineDecoration[]): HTMLElement | null {
    const wrapper = readerOutlineContainer(document);
    if (!wrapper) return null;
    if (!this.#style) {
      this.#style = document.createElement('style');
      this.#style.id = 'zv-native-sidebar-style';
      this.#style.textContent = STYLE;
      document.head.appendChild(this.#style);
    }
    wrapper.setAttribute('data-zv-outline-navigation', '');
    const decorated = new Set<HTMLElement>([wrapper]);
    const outline = document.getElementById('outlineView');
    for (const { rowIndex, badge, count } of rows) {
      const row = document
        .getElementById(`outline-${rowIndex}`)
        ?.querySelector<HTMLElement>('.item');
      const title = row?.querySelector<HTMLElement>('.title');
      if (!row || !title || !outline?.contains(row)) continue;
      for (const name of ['badge', 'count'] as const) {
        const model = name === 'badge' ? badge : count;
        const marker = `data-zv-outline-${name}`;
        let element = row.querySelector<HTMLElement>(`[${marker}]`);
        if (!model) {
          element?.remove();
          continue;
        }
        if (!element) {
          element = document.createElement('span');
          element.className = `zv-outline-${name}`;
          element.setAttribute('role', 'img');
          element.setAttribute(marker, '');
        }
        const parent = title.parentElement;
        const adjacent =
          name === 'badge' ? element.nextSibling === title : element.previousSibling === title;
        if (parent && (element.parentElement !== parent || !adjacent))
          parent.insertBefore(element, name === 'badge' ? title : title.nextSibling);
        if (
          name === 'badge' &&
          badge &&
          element.getAttribute('data-zv-outline-kind') !== badge.kind
        )
          element.setAttribute('data-zv-outline-kind', badge.kind);
        if (element.getAttribute('aria-label') !== model.label)
          element.setAttribute('aria-label', model.label);
        if (element.getAttribute('title') !== model.label)
          element.setAttribute('title', model.label);
        if (element.textContent !== model.text) element.textContent = model.text;
        decorated.add(element);
      }
    }
    for (const old of this.#decorated) if (!decorated.has(old)) this.clear(old);
    this.#decorated = decorated;
    return wrapper;
  }
  dispose(): void {
    const failure = new CleanupFailure();
    const style = this.#style;
    this.#style = null;
    const decorated = this.#decorated;
    this.#decorated = new Set();
    for (const element of decorated) failure.run(() => this.clear(element));
    failure.run(() => {
      if (style && !isDeadObject(style)) style.remove();
    });
    failure.rethrow();
  }
  private clear(element: HTMLElement): void {
    if (isDeadObject(element)) return;
    if (
      element.hasAttribute('data-zv-outline-badge') ||
      element.hasAttribute('data-zv-outline-count')
    ) {
      element.remove();
      return;
    }
    element.removeAttribute('data-zv-outline-navigation');
  }
}
