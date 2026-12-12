import { CleanupScope } from '../../core/cleanup';
import {
  cloneInto,
  cloneIntoWithFunctions,
  isDeadObject,
  nativeObjectIdentity,
} from '../../platform/cross-compartment';
import type { PdfWindow, ReaderRuntime } from './contracts';
import { currentReaderPresentation } from './presentation';
import type { InternalReaderRuntime, NativeReaderRuntime } from './private-types';
import {
  groupReaderSelectionPages,
  type ReaderSelectionPage,
  type ReaderSelectionPart,
} from './selection-pages';
import {
  activateReaderTextFilter,
  captureReaderTextAdmission,
  type ReaderTextAdmission,
  type ReaderTextSourceLocation,
} from './text-admission';

// Private surfaces from Zotero 10.0.8 Reader c3d467bf. PDF coordinates, offsets and objects stay in Toolkit.
interface PdfChar {
  readonly c: string;
  readonly rect: readonly number[];
  readonly inlineRect: readonly number[];
  readonly rotation?: number;
  readonly ignorable?: boolean;
  readonly spaceAfter?: boolean;
  readonly lineBreakAfter?: boolean;
  readonly paragraphBreakAfter?: boolean;
}
interface PdfTextPage {
  readonly chars: readonly PdfChar[];
  readonly viewBox: readonly number[];
}
interface NativeRange {
  readonly pageIndex: number;
  readonly anchorOffset: number;
  readonly headOffset: number;
  readonly anchor?: boolean;
  readonly head?: boolean;
  readonly collapsed?: boolean;
  readonly position: ReaderSelectionPart['position'];
  readonly text: string;
  readonly sortIndex: string;
}
type NativeRanges = readonly NativeRange[];
interface NativeProposal extends ReaderSelectionPart {
  readonly type?: string;
  readonly color?: string;
  readonly id?: string;
}
interface SelectionPopup {
  readonly rect: readonly number[];
  readonly annotation: NativeProposal;
}
type PopupKey = 'primaryViewSelectionPopup' | 'secondaryViewSelectionPopup';
interface NativeAnnotationManager {
  addAnnotation(annotation: NativeProposal): NativeProposal | null;
}
interface SelectionReader extends InternalReaderRuntime {
  readonly _annotationManager?: NativeAnnotationManager;
  readonly _state?: InternalReaderRuntime['_state'] &
    Partial<Record<PopupKey, SelectionPopup | null>>;
}
interface PagePaint {
  readonly pageIndex: number;
  _pushSelection(items: unknown[]): void;
}
interface SelectionView {
  readonly _iframe: HTMLIFrameElement;
  readonly _iframeWindow: Window;
  readonly _primary: boolean;
  readonly _nativeTextSelection?: { readonly enabled: boolean } | null;
  readonly _tool: { readonly type: string };
  readonly _selectedAnnotationIDs: readonly string[];
  readonly _pdfPages: Readonly<Record<number, PdfTextPage | undefined>>;
  readonly _pages: readonly PagePaint[];
  readonly action?: { readonly type: string } | null;
  _selectionRanges: NativeRanges;
  _render(pageIndexes?: readonly number[]): void;
  _getAnnotationFromSelectionRanges(
    raw: NativeRanges,
    type?: string,
    color?: string,
  ): NativeProposal | null;
  _onSetSelectionPopup(popup?: SelectionPopup): void;
  _onAddAnnotation(annotation: NativeProposal, select?: boolean): NativeProposal | null;
  _getPageLabel(pageIndex: number, fallback: boolean): string;
  _textAnnotationFocused(): boolean;
  pointerEventToPosition(event: PointerEvent): ReaderSelectionPart['position'] | null;
  getClientRectForPopup(position: ReaderSelectionPart['position']): readonly number[];
}

interface RangeFence {
  readonly range: NativeRange;
  readonly position: NativeRange['position'];
  readonly rects: NativeRange['position']['rects'];
  readonly pageIndex: number;
  readonly anchorOffset: number;
  readonly headOffset: number;
  readonly anchor?: boolean;
  readonly head?: boolean;
  readonly collapsed?: boolean;
  readonly chars: readonly PdfChar[] | undefined;
  page?: ReaderSelectionPage;
  paint?: NativeRanges;
}
interface Snapshot {
  readonly raw: NativeRanges;
  readonly fence: ReadonlyMap<number, RangeFence>;
  parts: readonly ReaderSelectionPart[] | null;
}
interface PopupReceipt {
  readonly fallback?: { readonly snapshot: Snapshot; readonly popup: SelectionPopup };
  readonly shown: SelectionPopup | undefined;
}
type DomSelectionFence = Pick<
  Selection,
  'anchorNode' | 'focusNode' | 'anchorOffset' | 'focusOffset' | 'rangeCount'
>;
interface ClassifiedLayout {
  readonly admission: ReaderTextAdmission;
  readonly glyphs: WeakMap<readonly PdfChar[], Map<number, boolean>>;
}
interface Gesture {
  readonly baseline: NativeRanges;
  layout: ClassifiedLayout | null;
  readonly pointerId: number;
  end?: 'pending' | DomSelectionFence | null;
  contextMenu?: boolean;
  releaseStyle?: () => void;
  snapshot?: Snapshot;
}
type Save = (annotation: NativeProposal, select?: boolean) => NativeProposal | null;
interface CommitOwner {
  readonly manager: NativeAnnotationManager;
  commit(
    record: TaggedProposal,
    annotation: NativeProposal,
    save: Save,
    select?: boolean,
  ): NativeProposal | null;
}
interface TaggedProposal {
  readonly owner: CommitOwner;
  readonly snapshot: Snapshot;
  readonly original: NativeProposal;
  readonly generation: number;
  popup?: PopupReceipt;
  saved?: NativeProposal | null;
}

const gestures = new WeakMap<Window, { hasGesture: () => boolean; stop: () => void }>();
const proposals = new WeakMap<object, TaggedProposal | null>();

function positionToken(annotation: NativeProposal | null | undefined) {
  const position = annotation?.position;
  return position && typeof position === 'object' ? nativeObjectIdentity(position) : undefined;
}

function proposalRecord(annotation: NativeProposal | null | undefined) {
  if (!annotation || typeof annotation !== 'object') return;
  const direct = proposals.get(nativeObjectIdentity(annotation));
  if (direct !== undefined) return direct;
  const position = positionToken(annotation);
  return position && proposals.get(position);
}

/** Prevent the Reader UI callback from treating native mouse selection as a Neo Select operation. */
export function readerHasNativeBodyGesture(window: PdfWindow): boolean {
  return gestures.get(window)?.hasGesture() ?? false;
}

function installMethod(object: object, key: string, owner: Window, callback: object): () => void {
  const previous = Object.getOwnPropertyDescriptor(object, key);
  // Gecko Xrays hide function-valued properties on the cloned holder.
  const { callback: exported } = nativeObjectIdentity(cloneIntoWithFunctions({ callback }, owner));
  if (typeof exported !== 'function') throw new Error(`Cannot export native Reader method ${key}`);
  const method = nativeObjectIdentity(exported);
  const restore = () => {
    if (isDeadObject(object)) return;
    const current = Object.getOwnPropertyDescriptor(object, key)?.value;
    if (typeof current !== 'function' || nativeObjectIdentity(current) !== method) return;
    if (previous) Object.defineProperty(object, key, previous);
    else Reflect.deleteProperty(object, key);
  };
  try {
    Object.defineProperty(object, key, { configurable: true, writable: true, value: method });
  } catch (error) {
    // A native define trap can install the method and then report failure.
    try {
      restore();
    } catch {
      // Preserve the installation failure; the remaining patches still unwind.
    }
    throw error;
  }
  return restore;
}

const managers = new WeakMap<NativeAnnotationManager, { count: number; restore: () => void }>();

/** Both split views share a manager, but only an exact native popup payload routes to its owner. */
function leasePopupCommit(manager: NativeAnnotationManager, owner: Window): () => void {
  let lease = managers.get(manager);
  if (!lease) {
    const save = manager.addAnnotation.bind(manager);
    const restore = installMethod(manager, 'addAnnotation', owner, (annotation: NativeProposal) => {
      const record = proposalRecord(annotation);
      if (record === undefined) return save(annotation);
      if (!record) return null;
      const shown = record.popup?.shown?.annotation;
      return shown &&
        record.owner.manager === manager &&
        shown.text === annotation.text &&
        shown.pageLabel === annotation.pageLabel &&
        shown.sortIndex === annotation.sortIndex
        ? record.owner.commit(record, annotation, save)
        : null;
    });
    managers.set(manager, (lease = { count: 0, restore }));
  }
  const acquired = lease;
  acquired.count += 1;
  return () => {
    if (--acquired.count) return;
    managers.delete(manager);
    acquired.restore();
  };
}

function glyphSource(pageIndex: number, char: PdfChar): ReaderTextSourceLocation {
  return {
    pageIndex,
    rect: char.rect,
    sourceBlockId: null,
    vertical: Math.abs((char.rotation ?? 0) % 180) === 90,
  };
}

function hasPositiveArea(rect: readonly number[]): boolean {
  const [left, top, right, bottom] = rect;
  return (
    rect.length === 4 &&
    Number.isFinite(left) &&
    Number.isFinite(top) &&
    Number.isFinite(right) &&
    Number.isFinite(bottom) &&
    right! > left! &&
    bottom! > top!
  );
}

function projectSelection(
  view: SelectionView,
  fence: ReadonlyMap<number, RangeFence>,
  layout: ClassifiedLayout,
): readonly ReaderSelectionPart[] | null {
  const pages: ReaderSelectionPage[] = [];
  let changed = false;
  for (const source of fence.values()) {
    const { range, pageIndex } = source;
    if (range.collapsed) continue;
    const page = view._pdfPages[pageIndex];
    const from = Math.min(range.anchorOffset, range.headOffset);
    const to = Math.max(range.anchorOffset, range.headOffset);
    if (
      !page ||
      !Number.isInteger(from) ||
      !Number.isInteger(to) ||
      from < 0 ||
      to > page.chars.length ||
      from === to
    )
      return null;
    const chars = nativeObjectIdentity(page.chars);
    let admissionByOffset = layout.glyphs.get(chars);
    if (!admissionByOffset) layout.glyphs.set(chars, (admissionByOffset = new Map()));
    let denied: number[] | undefined;
    for (let offset = from; offset < to; offset += 1) {
      // Readiness is an origin gate. Unknown glyphs on later pages pass, but a known
      // non-body glyph never comes back merely because its page isn't prepared.
      let accepted = admissionByOffset.get(offset);
      if (accepted === undefined) {
        accepted = layout.admission.accepts(glyphSource(pageIndex, chars[offset]!));
        admissionByOffset.set(offset, accepted);
      }
      if (!accepted) {
        (denied ??= []).push(offset);
      }
    }
    if (!denied) {
      const original = range.position.rects;
      let rects = original;
      for (const rect of original) {
        if (hasPositiveArea(rect)) continue;
        rects = Array.from(original).filter(hasPositiveArea);
        changed = true;
        break;
      }
      if (!rects.length) {
        changed = true;
        continue;
      }
      source.page = {
        pageIndex,
        rects,
        text: range.text,
        sortIndex: range.sortIndex,
        pageLabel: view._getPageLabel(pageIndex, true),
      };
      pages.push(source.page);
      continue;
    }
    changed = true;
    if (denied.length === to - from) continue;

    const fragments: number[][] = [];
    let rect: number[] | undefined;
    let first = -1;
    const text: string[] = [];
    let skip = 0;
    let gap = false;
    const endRun = () => {
      if (rect) fragments.push(rect);
      rect = undefined;
    };
    for (let offset = from; offset < to; offset += 1) {
      const char = page.chars[offset]!;
      if (offset === denied[skip]) {
        skip += 1;
        gap = true;
        endRun();
        continue;
      }
      const inline = char.inlineRect;
      if (!hasPositiveArea(inline)) {
        gap = true;
        endRun();
        continue;
      }
      if (first < 0) first = offset;
      if (!char.ignorable) {
        if (gap && text.length && text.at(-1) !== ' ') text.push(' ');
        gap = false;
        text.push(char.c);
        if (char.spaceAfter || char.lineBreakAfter || char.paragraphBreakAfter) text.push(' ');
      }
      if (!rect) rect = [...inline];
      else {
        rect[0] = Math.min(rect[0]!, inline[0]!);
        rect[1] = Math.min(rect[1]!, inline[1]!);
        rect[2] = Math.max(rect[2]!, inline[2]!);
        rect[3] = Math.max(rect[3]!, inline[3]!);
      }
      if (char.lineBreakAfter || char.paragraphBreakAfter) endRun();
    }
    endRun();
    if (first < 0) continue;
    const firstRect = fragments[0]!;
    const top = Math.max(0, Math.floor(page.viewBox[3]! - page.viewBox[1]! - firstRect[3]!));
    source.page = {
      pageIndex,
      rects: fragments,
      text: text.join('').trim(),
      sortIndex: `${String(pageIndex).slice(0, 5).padStart(5, '0')}|${String(first).slice(0, 6).padStart(6, '0')}|${String(top).slice(0, 5).padStart(5, '0')}`,
      pageLabel: view._getPageLabel(pageIndex, true),
    };
    pages.push(source.page);
  }
  const parts = groupReaderSelectionPages(pages);
  return changed || parts.length > 1 ? parts : null;
}

function targetElement(target: EventTarget | null): Element | null {
  const element = target as Element | null;
  return typeof element?.closest === 'function' ? element : (element?.parentElement ?? null);
}

/** Lease native desktop PDF selection to one exact mounted Reader presentation. */
export function leaseNativeBodySelection(
  reader: ReaderRuntime,
  window: PdfWindow,
  current: () => boolean,
  debug: (message: string) => void,
): () => void {
  const scope = new CleanupScope();
  try {
    // A reused Window must not capture our retiring wrappers as its native methods.
    gestures.get(window)?.stop();
    if (gestures.has(window)) return () => {};
    return mountNativeBodySelection(reader, window, current, debug, scope);
  } catch (error) {
    scope.dispose();
    debug(`Native Body-Only selection: ${String(error)}`);
    return () => {};
  }
}

function mountNativeBodySelection(
  reader: ReaderRuntime,
  window: PdfWindow,
  current: () => boolean,
  debug: (message: string) => void,
  scope: CleanupScope,
): () => void {
  const host = reader as NativeReaderRuntime;
  const owner = host._iframeWindow;
  const internal = host._internalReader as SelectionReader | undefined;
  const presentation = currentReaderPresentation(window);
  const candidate = presentation as unknown as SelectionView | null;
  const annotationManager = internal?._annotationManager;
  if (
    !owner ||
    !internal ||
    !candidate ||
    candidate._iframeWindow !== window ||
    candidate._nativeTextSelection?.enabled ||
    typeof candidate._getAnnotationFromSelectionRanges !== 'function' ||
    typeof candidate._render !== 'function' ||
    typeof candidate.pointerEventToPosition !== 'function' ||
    typeof candidate._onSetSelectionPopup !== 'function' ||
    typeof candidate._onAddAnnotation !== 'function' ||
    typeof annotationManager?.addAnnotation !== 'function'
  )
    return () => {};
  const view = nativeObjectIdentity(candidate);
  const manager = nativeObjectIdentity(annotationManager);
  const document = window.document;
  const ownerDocument = owner.document;
  const primary = view._primary;
  const key: PopupKey = primary ? 'primaryViewSelectionPopup' : 'secondaryViewSelectionPopup';
  const popupSelector = `.${primary ? 'primary' : 'secondary'}-view .selection-popup`;
  const originalRender = view._render;
  const nativeProposal = view._getAnnotationFromSelectionRanges;
  const setPopup = view._onSetSelectionPopup.bind(view);
  const onAdd = view._onAddAnnotation.bind(view);
  const paintMethods = new Map<PagePaint, () => void>();
  const emptyPaint = nativeObjectIdentity(cloneInto<NativeRanges>([], owner));
  let gesture: Gesture | undefined;
  let generation = 0;
  let popup: PopupReceipt | undefined;
  // `false` confines temporary native range substitution to Page._pushSelection.
  let renderSelection: Snapshot | null | false = null;
  let logged = false;
  const warn = (error: unknown) => {
    if (logged) return;
    logged = true;
    debug(`Native Body-Only selection: ${String(error)}`);
  };

  const attached = () =>
    !isDeadObject(view) &&
    !isDeadObject(window) &&
    !isDeadObject(owner) &&
    !host._isTabClosed &&
    host._internalReader === internal &&
    internal._annotationManager === annotationManager &&
    host._iframeWindow === owner &&
    window.document === document &&
    owner.document === ownerDocument &&
    view._iframeWindow === window &&
    (primary ? internal._primaryView : internal._secondaryView) === presentation;
  const live = () =>
    gestures.get(window) === lease &&
    attached() &&
    current() &&
    currentReaderPresentation(window) === presentation;
  const restorable = () => attached() && (gestures.get(window) ?? lease) === lease;
  const nativePopup = () => {
    const shown = internal._state?.[key];
    return shown ? nativeObjectIdentity(shown) : shown;
  };
  const publishPopup = (next: PopupReceipt) => {
    popup = next;
    try {
      setPopup(next.shown);
    } finally {
      // A host callback may publish a successor before the outer native assignment returns.
      if (popup !== next && restorable() && nativePopup() === next.shown) setPopup(popup?.shown);
    }
  };
  const ownsPopup = (target: EventTarget | null) =>
    !!popup?.fallback &&
    !!popup.shown &&
    nativePopup() === popup.shown &&
    !!targetElement(target)?.closest(popupSelector);
  const inViewer = (target: EventTarget | null) =>
    !!targetElement(target)?.closest('#viewerContainer') && !editable(target);

  const domRange = () => {
    const selection = window.getSelection();
    return selection?.rangeCount &&
      !selection.isCollapsed &&
      selection.anchorNode &&
      selection.focusNode
      ? selection
      : null;
  };
  const domMatches = (intent: Gesture, expected: DomSelectionFence | null): boolean => {
    const actual = domRange();
    if (!actual) {
      // A Chrome menu or the owning popup can clear DOM selection but leave canvas ranges intact.
      if (intent.contextMenu || ownsPopup(ownerDocument.activeElement)) intent.end = null;
      return !intent.end;
    }
    return (
      !!expected &&
      actual.anchorNode === expected.anchorNode &&
      actual.focusNode === expected.focusNode &&
      actual.anchorOffset === expected.anchorOffset &&
      actual.focusOffset === expected.focusOffset &&
      actual.rangeCount === expected.rangeCount
    );
  };
  const releaseStyle = (intent: Gesture) => {
    const release = intent.releaseStyle;
    intent.releaseStyle = undefined;
    release?.();
  };
  const rawMatches = ({ raw, fence }: Snapshot): boolean => {
    if (view._selectionRanges !== raw || raw.length !== fence.size) return false;
    let index = 0;
    for (const expected of fence.values()) {
      const range = raw[index++];
      if (
        range !== expected.range ||
        range.position !== expected.position ||
        range.position.rects !== expected.rects ||
        range.position.pageIndex !== expected.pageIndex ||
        range.anchorOffset !== expected.anchorOffset ||
        range.headOffset !== expected.headOffset ||
        range.anchor !== expected.anchor ||
        range.head !== expected.head ||
        range.collapsed !== expected.collapsed ||
        view._pdfPages[expected.pageIndex]?.chars !== expected.chars
      )
        return false;
    }
    return true;
  };
  const restorePopup = (selection: Snapshot | undefined) => {
    const { fallback, shown } = popup ?? {};
    if (!fallback) return;
    popup = undefined;
    if (restorable() && nativePopup() === shown)
      publishPopup({
        shown:
          selection === fallback.snapshot && rawMatches(selection) ? fallback.popup : undefined,
      });
  };
  const retire = (repaint: boolean) => {
    const old = gesture;
    gesture = undefined;
    if (!old) return;
    releaseStyle(old);
    restorePopup(old.snapshot);
    if (repaint && !gesture && old.snapshot?.parts && restorable()) originalRender.call(view);
  };
  const sync = (repaint = true): Snapshot | null => {
    const intent = gesture;
    if (!intent || renderSelection === false) return null;
    try {
      const end = intent.end;
      if (!live() || (end !== undefined && end !== 'pending' && !domMatches(intent, end))) {
        if (gesture === intent) retire(repaint);
        return null;
      }
      const old = intent.snapshot;
      if (intent.layout && !intent.layout.admission.current()) {
        // Losing the captured layout cannot turn a later publication into this gesture's layout.
        intent.layout = null;
        const projected = old?.parts;
        if (old) old.parts = null;
        releaseStyle(intent);
        restorePopup(old);
        if (repaint && gesture === intent && projected && attached()) originalRender.call(view);
      }
      if (gesture !== intent) return null;
      if (old && rawMatches(old)) return old;
      const raw = view._selectionRanges;
      if ((end !== undefined && end !== 'pending') || old?.raw === raw) {
        retire(repaint);
        return null;
      }
      if (
        raw === intent.baseline ||
        !raw.length ||
        raw[0]?.collapsed ||
        view.action?.type !== 'selectText'
      )
        return null;
      const fence = new Map<number, RangeFence>();
      for (const range of raw) {
        const { position, anchorOffset, headOffset, anchor, head, collapsed } = range;
        const { pageIndex, rects } = position;
        fence.set(pageIndex, {
          range,
          position,
          pageIndex,
          rects,
          anchorOffset,
          headOffset,
          anchor,
          head,
          collapsed,
          chars: view._pdfPages[pageIndex]?.chars,
        });
      }
      const selection: Snapshot = {
        raw,
        fence,
        parts:
          intent.layout && fence.size === raw.length
            ? projectSelection(view, fence, intent.layout)
            : null,
      };
      if (!live() || gesture !== intent || !rawMatches(selection)) return null;
      return (intent.snapshot = selection);
    } catch (error) {
      if (gesture === intent) retire(false);
      warn(error);
      return null;
    }
  };
  const hasGesture = (): boolean => {
    const selection = sync();
    return !!gesture && (gesture.end === undefined || gesture.end === 'pending' || !!selection);
  };
  const stop = (): void => {
    const published = gestures.get(window) === lease;
    if (published) gestures.delete(window);
    scope.dispose();
    try {
      retire(published);
    } catch (error) {
      warn(error);
    }
  };
  const lease = { hasGesture, stop };

  const mountPagePaint = () => {
    for (const [page, restore] of paintMethods) {
      if (view._pages.includes(page)) continue;
      paintMethods.delete(page);
      restore();
    }
    for (const page of view._pages) {
      if (paintMethods.has(page) || typeof page._pushSelection !== 'function') continue;
      const paint = page._pushSelection;
      const restore = installMethod(page, '_pushSelection', owner, (items: unknown[]) => {
        const raw = view._selectionRanges;
        const previous = renderSelection;
        const selection =
          previous && previous.raw === raw && previous === gesture?.snapshot && live()
            ? previous
            : sync(false);
        if (!selection?.parts) return paint.call(page, items);
        const source = selection.fence.get(page.pageIndex);
        const data = source?.page;
        const projected =
          source && data
            ? (source.paint ??= nativeObjectIdentity(
                cloneInto<NativeRanges>(
                  [
                    {
                      ...source.range,
                      sortIndex: data.sortIndex,
                      text: data.text,
                      position: { pageIndex: data.pageIndex, rects: data.rects },
                    },
                  ],
                  owner,
                ),
              ))
            : emptyPaint;
        // The native painter alone sees the projected range; pointer logic retains native offsets.
        renderSelection = false;
        try {
          view._selectionRanges = projected;
          paint.call(page, items);
        } finally {
          renderSelection = previous;
          if (view._selectionRanges === projected) view._selectionRanges = raw;
        }
      });
      paintMethods.set(page, restore);
    }
  };

  const writes: CommitOwner = {
    manager,
    commit(record, annotation, save, select) {
      const receipt = record.popup;
      const ownsWrite = () => {
        if (record.generation !== generation || !live()) return false;
        if (!receipt) return true;
        const shown = nativePopup();
        return (
          record.popup === receipt && (shown === receipt.shown || shown === receipt.fallback?.popup)
        );
      };
      const { id, type, color } = annotation;
      if (id || (type !== 'highlight' && type !== 'underline') || !ownsWrite()) return null;
      if (record.saved !== undefined) return record.saved;
      record.saved = null; // Claim before any native callback can deliver this payload again.
      const selection = sync();
      if (!ownsWrite() || !rawMatches(record.snapshot)) return null;
      const parts = (selection === record.snapshot && selection.parts) || [record.original];
      // Native saves are synchronous but can reenter Reader. An accepted first part is not undone.
      for (const part of parts) {
        const request = cloneInto({ ...annotation, ...part, type, color }, owner);
        if (record.saved ? record.generation !== generation || !live() : !ownsWrite()) break;
        const { pageIndex } = part.position;
        const saved = save(request, record.saved ? false : select);
        if (
          typeof saved?.id !== 'string' ||
          !saved.id ||
          saved.type !== type ||
          saved.position?.pageIndex !== pageIndex
        )
          break;
        record.saved ??= saved;
      }
      return record.saved;
    },
  };

  const patch = (object: object, method: string, callback: object) =>
    scope.add(installMethod(object, method, owner, callback));
  const listen = (type: string, callback: EventListener, target: EventTarget = window) =>
    scope.addEventListener(target, type, callback, true);

  scope.add(() => {
    for (const restore of paintMethods.values()) {
      try {
        restore();
      } catch (error) {
        warn(error);
      }
    }
    paintMethods.clear();
  });
  mountPagePaint();
  patch(view, '_render', (pages?: readonly number[]) => {
    if (scope.disposed || !attached()) return;
    if (renderSelection === false) return originalRender.call(view, pages);
    try {
      mountPagePaint();
    } catch (error) {
      stop();
      warn(error);
      return originalRender.call(view, pages);
    }
    const previous = renderSelection;
    renderSelection = sync(false);
    try {
      originalRender.call(view, pages);
    } finally {
      renderSelection = previous;
    }
  });
  patch(
    view,
    '_getAnnotationFromSelectionRanges',
    (raw: NativeRanges, type?: string, color?: string) => {
      if (scope.disposed || !attached()) return null;
      const selection =
        renderSelection !== false && nativeObjectIdentity(raw) === view._selectionRanges
          ? sync()
          : null;
      // Native ranges arrive in page order, even for a reverse drag; Reader reuses the first position.
      const source = selection?.raw[0]?.position;
      const original = nativeProposal.call(view, raw, type, color);
      if (!original || !source || !selection?.parts) return original;
      if (typeof original !== 'object') return null;
      if (
        original.id ||
        typeof original.text !== 'string' ||
        typeof original.sortIndex !== 'string' ||
        positionToken(original) !== nativeObjectIdentity(source) ||
        sync(false) !== selection
      ) {
        proposals.set(nativeObjectIdentity(original), null);
        return original;
      }
      if (!selection.parts) return original;
      const projected = cloneInto({ ...original, ...selection.parts[0] }, owner);
      const record: TaggedProposal = {
        owner: writes,
        snapshot: selection,
        original: cloneInto(original, owner),
        generation,
      };
      proposals.set(nativeObjectIdentity(projected), record);
      proposals.set(positionToken(projected)!, record);
      return projected;
    },
  );
  patch(view, '_onSetSelectionPopup', (requested?: SelectionPopup) => {
    if (scope.disposed || !attached()) return;
    const record = proposalRecord(requested?.annotation);
    if (record === null) return;
    if (!record || !requested)
      return publishPopup({ shown: requested && nativeObjectIdentity(requested) });
    const previous = popup;
    if (
      record.owner !== writes ||
      proposals.get(nativeObjectIdentity(requested.annotation)) !== record ||
      record.generation !== generation ||
      !live()
    )
      return;
    const selection = sync(false);
    if (popup !== previous || !live()) return;
    const raw = nativeObjectIdentity(
      cloneInto({ ...requested, annotation: record.original }, owner),
    );
    if (selection !== record.snapshot || !selection.parts) {
      if (!nativePopup()) publishPopup({ shown: raw });
      return;
    }
    const part = selection.parts[0];
    const previousNative = nativePopup();
    let shown: SelectionPopup | undefined;
    if (part) {
      const rect = view.getClientRectForPopup(
        cloneInto({ pageIndex: part.position.pageIndex, rects: part.position.rects }, owner),
      );
      if (
        sync(false) !== selection ||
        !selection.parts ||
        popup !== previous ||
        nativePopup() !== previousNative
      )
        return;
      if (!Array.isArray(rect) || !hasPositiveArea(rect)) return publishPopup({ shown: raw });
      shown = nativeObjectIdentity(cloneInto({ ...requested, rect }, owner));
      // SelectionPopup shallow-copies the annotation to apply the chosen type and color.
      Object.defineProperty(shown, 'annotation', {
        configurable: true,
        enumerable: true,
        writable: true,
        value: requested.annotation,
      });
    }
    publishPopup((record.popup = { shown, fallback: { snapshot: selection, popup: raw } }));
  });
  patch(view, '_onAddAnnotation', (annotation: NativeProposal, select?: boolean) => {
    if (scope.disposed || !attached()) return null;
    const record = proposalRecord(annotation);
    if (record === undefined) return onAdd(annotation, select);
    return record?.owner === writes && proposals.get(nativeObjectIdentity(annotation)) === record
      ? writes.commit(record, annotation, onAdd, select)
      : null;
  });
  scope.add(leasePopupCommit(manager, owner));

  listen('pointerdown', (event) => {
    const pointer = event as PointerEvent;
    if (pointer.isPrimary === false) return;
    if (pointer.button === 2 && gesture && gesture.end !== undefined && inViewer(pointer.target)) {
      gesture.contextMenu = true;
      sync();
    }
    if (pointer.button !== 0) return;
    const start = ++generation;
    const previous = sync();
    if (generation !== start) return;
    const mayExtend = !!gesture?.layout && !!previous;
    retire(true);
    if (
      generation !== start ||
      !live() ||
      view._nativeTextSelection?.enabled ||
      !inViewer(pointer.target) ||
      !['pointer', 'highlight', 'underline'].includes(view._tool.type)
    )
      return;
    const intent: Gesture = {
      baseline: view._selectionRanges,
      layout: null,
      pointerId: pointer.pointerId,
    };
    gesture = intent;
    if (pointer.altKey || (pointer.shiftKey && !mayExtend && intent.baseline.length)) return;
    try {
      const admission = captureReaderTextAdmission(window);
      if (!admission?.current()) return;
      const position = view.pointerEventToPosition(pointer);
      const point = position?.rects?.[0];
      if (!position || !point) return;
      const [x, y] = point;
      const chars = view._pdfPages[position.pageIndex]?.chars;
      if (!chars || x === undefined || y === undefined) return;
      const offset = chars.findIndex(
        ({ rect }) =>
          x >= rect[0]! && y >= rect[1]! && x <= rect[2]! && y <= rect[3]! && hasPositiveArea(rect),
      );
      if (offset < 0) return;
      const source = glyphSource(position.pageIndex, chars[offset]!);
      if (
        !admission.ready(source) ||
        !admission.accepts(source) ||
        !admission.current() ||
        !live() ||
        gesture !== intent
      )
        return;
      const release = activateReaderTextFilter(window);
      if (gesture !== intent || intent.end !== undefined || !live()) {
        release();
        return;
      }
      intent.releaseStyle = release;
      intent.layout = {
        admission,
        glyphs: new WeakMap([[nativeObjectIdentity(chars), new Map([[offset, true]])]]),
      };
    } catch (error) {
      warn(error);
    }
  });
  listen('pointerup', (event) => {
    const intent = gesture;
    if (
      !intent ||
      intent.end !== undefined ||
      intent.pointerId !== (event as PointerEvent).pointerId
    )
      return;
    intent.end = 'pending';
    releaseStyle(intent);
    sync();
    // Native pointerup may publish the popup or save before it finalizes the DOM endpoints.
    void Promise.resolve().then(() => {
      if (gesture !== intent) return;
      const selection = sync();
      if (gesture !== intent) return;
      if (!selection) return retire(true);
      const dom = domRange();
      intent.end = dom && {
        anchorNode: dom.anchorNode,
        focusNode: dom.focusNode,
        anchorOffset: dom.anchorOffset,
        focusOffset: dom.focusOffset,
        rangeCount: dom.rangeCount,
      };
    });
  });
  listen('pointercancel', (event) => {
    if (
      gesture &&
      (gesture.end === undefined || gesture.end === 'pending') &&
      gesture.pointerId === (event as PointerEvent).pointerId
    ) {
      generation += 1;
      retire(true);
    }
  });
  listen(
    'selectionchange',
    () => {
      if (gesture?.end !== undefined && gesture.end !== 'pending') sync();
    },
    document,
  );
  const refocus = () => {
    const intent = gesture;
    sync();
    if (intent) intent.contextMenu = false;
  };
  listen('focusin', ({ target }) => {
    if (
      target === window ||
      target === document ||
      target === document.body ||
      target === document.documentElement ||
      inViewer(target)
    )
      refocus();
    else retire(true);
  });
  const leave = ({ target }: Event) => {
    if (target !== view._iframe && !ownsPopup(target)) retire(true);
  };
  listen('focusin', leave, ownerDocument);
  listen('pointerdown', leave, ownerDocument);
  listen('contextmenu', ({ target }) => {
    if (inViewer(target) && sync() && gesture) gesture.contextMenu = true;
  });
  listen('focus', ({ target }) => {
    if (target === window) refocus();
  });
  listen('blur', ({ target }) => {
    const intent = gesture;
    if (!intent || target !== window) return;
    void Promise.resolve().then(() => {
      if (gesture !== intent) return;
      if (!attached()) return retire(false);
      const active = ownerDocument.activeElement;
      if (
        !ownsPopup(active) &&
        !intent.contextMenu &&
        !(active === view._iframe && ownerDocument.hasFocus())
      )
        retire(true);
    });
  });
  listen('pagehide', () => {
    generation += 1;
    retire(false);
  });
  listen('copy', (event) => {
    const { clipboardData, target } = event as ClipboardEvent;
    if (
      !clipboardData ||
      !gesture ||
      view._selectedAnnotationIDs.length ||
      view._textAnnotationFocused() ||
      editable(target)
    )
      return;
    const selection = sync();
    if (!selection?.parts) return;
    // The earlier native capture listener already wrote clipboard data. Keep its rich formats
    // only when it could serialize the same one legal part.
    const { parts } = selection;
    if (selection.raw.length > 2 || parts.length !== 1) clipboardData.clearData();
    clipboardData.setData(
      'text/plain',
      parts
        .map(({ text }) => text)
        .join(' ')
        .normalize('NFC')
        .replace(/\s+/gu, ' ')
        .trim(),
    );
    event.preventDefault();
    event.stopPropagation();
  });
  gestures.set(window, lease);
  return stop;
}

function editable(target: EventTarget | null): boolean {
  return !!targetElement(target)?.closest(
    'input, textarea, select, [contenteditable]:not([contenteditable="false"])',
  );
}
