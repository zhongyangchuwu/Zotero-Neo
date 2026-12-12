import { CleanupFailure, CleanupScope } from '../../core/cleanup';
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

interface RangeSource {
  readonly index: number;
  readonly range: NativeRange;
  readonly position: NativeRange['position'];
  readonly rects: NativeRange['position']['rects'];
  readonly pageIndex: number;
  readonly anchorOffset: number;
  readonly headOffset: number;
  readonly anchor?: boolean;
  readonly head?: boolean;
  readonly collapsed?: boolean;
  readonly text: string;
  readonly sortIndex: string;
  readonly page: PdfTextPage | undefined;
  readonly chars: readonly PdfChar[] | undefined;
  body?: ReaderSelectionPage;
  paint?: NativeRanges;
}
interface SelectionCapture {
  readonly intent: Gesture;
  readonly raw: NativeRanges;
  readonly sources: ReadonlyMap<number, RangeSource>;
  parts: readonly ReaderSelectionPart[] | null;
  saved?: NativeProposal | null;
}
interface PopupPublication {
  readonly shown?: SelectionPopup;
  readonly proposal?: TaggedProposal;
  readonly fallback?: SelectionPopup;
}
type DomSelectionFence = Pick<
  Selection,
  'anchorNode' | 'focusNode' | 'anchorOffset' | 'focusOffset' | 'rangeCount'
>;
interface ClassifiedLayout {
  readonly admission: ReaderTextAdmission;
  readonly glyphs: WeakMap<readonly PdfChar[], Map<number, boolean>>;
  releaseStyle?: () => void;
}
interface Gesture {
  readonly pointerId: number;
  baseline?: NativeRanges;
  layout?: ClassifiedLayout;
  end?: 'pending' | DomSelectionFence | null;
  contextMenu?: boolean;
  selection?: SelectionCapture;
}
type Save = (annotation: NativeProposal, select?: boolean) => NativeProposal | null;
interface TaggedProposal {
  readonly manager: NativeAnnotationManager;
  readonly selection: SelectionCapture;
  readonly original: NativeProposal;
  readonly part: ReaderSelectionPart;
  readonly position: object;
  commit(
    proposal: TaggedProposal,
    annotation: NativeProposal,
    save?: Save,
    select?: boolean,
  ): NativeProposal | null;
}

interface GestureLease {
  hasGesture(): boolean;
  stop(): void;
}
const gestures = new WeakMap<Window, GestureLease>();
const proposals = new WeakMap<object, TaggedProposal | null>();

function positionToken(annotation: NativeProposal | null | undefined) {
  const position = annotation?.position;
  return position && typeof position === 'object' ? nativeObjectIdentity(position) : undefined;
}

function proposalRecord(annotation: NativeProposal | null | undefined) {
  if (!annotation || typeof annotation !== 'object') return;
  if (isDeadObject(annotation)) return null;
  const direct = proposals.get(nativeObjectIdentity(annotation));
  if (direct !== undefined) return direct;
  const position = positionToken(annotation);
  return position && proposals.get(position);
}

function tagProposal(annotation: NativeProposal, proposal: TaggedProposal): void {
  proposals.set(nativeObjectIdentity(annotation), proposal);
  proposals.set(positionToken(annotation)!, proposal);
}

function sameRects(left: NativeProposal['position']['rects'] | undefined, right: typeof left) {
  return (
    left === right ||
    (Array.isArray(left) &&
      Array.isArray(right) &&
      left.length === right.length &&
      left.every(
        (rect, i) =>
          Array.isArray(rect) &&
          rect.length === right[i]?.length &&
          rect.every((value, j) => value === right[i]![j]),
      ))
  );
}

function matchesPart(annotation: NativeProposal, part: ReaderSelectionPart, sort: boolean) {
  const { position, id } = annotation;
  return (
    !id &&
    !!position &&
    annotation.text === part.text &&
    annotation.pageLabel === part.pageLabel &&
    (!sort || annotation.sortIndex === part.sortIndex) &&
    position.pageIndex === part.position.pageIndex &&
    sameRects(position.rects, part.position.rects) &&
    sameRects(position.nextPageRects, part.position.nextPageRects)
  );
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
      return record?.manager === manager ? record.commit(record, annotation, save) : null;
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
  sources: ReadonlyMap<number, RangeSource>,
  layout: ClassifiedLayout,
): readonly ReaderSelectionPart[] | null {
  const pages: ReaderSelectionPage[] = [];
  let changed = false;
  for (const source of sources.values()) {
    const { pageIndex, page } = source;
    if (source.collapsed) continue;
    const from = Math.min(source.anchorOffset, source.headOffset);
    const to = Math.max(source.anchorOffset, source.headOffset);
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
    let byOffset = layout.glyphs.get(chars);
    if (!byOffset) layout.glyphs.set(chars, (byOffset = new Map()));
    const cache = byOffset;
    const accepted = (offset: number) => {
      const known = cache.get(offset);
      if (known !== undefined) return known;
      // Unknown glyphs on later pages pass; only the origin requires a prepared layout.
      const admitted = layout.admission.accepts(glyphSource(pageIndex, chars[offset]!));
      cache.set(offset, admitted);
      return admitted;
    };
    let denied = from;
    while (denied < to && accepted(denied)) denied += 1;
    if (denied === to) {
      const original = source.rects;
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
      source.body = {
        pageIndex,
        rects,
        text: source.text,
        sortIndex: source.sortIndex,
        pageLabel: view._getPageLabel(pageIndex, true),
      };
      pages.push(source.body);
      continue;
    }
    changed = true;

    const fragments: number[][] = [];
    let rect: number[] | undefined;
    let first = -1;
    const text: string[] = [];
    let gap = false;
    const endRun = () => {
      if (rect) fragments.push(rect);
      rect = undefined;
    };
    for (let offset = from; offset < to; offset += 1) {
      const char = page.chars[offset]!;
      if (offset === denied || (offset > denied && !accepted(offset))) {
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
    source.body = {
      pageIndex,
      rects: fragments,
      text: text.join('').trim(),
      sortIndex: `${String(pageIndex).slice(0, 5).padStart(5, '0')}|${String(first).slice(0, 6).padStart(6, '0')}|${String(top).slice(0, 5).padStart(5, '0')}`,
      pageLabel: view._getPageLabel(pageIndex, true),
    };
    pages.push(source.body);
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
    typeof candidate._getPageLabel !== 'function' ||
    typeof candidate._textAnnotationFocused !== 'function' ||
    typeof candidate.getClientRectForPopup !== 'function' ||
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
  let popup: PopupPublication = {};
  let publishing: PopupPublication | undefined;
  let render: SelectionCapture | null | undefined;
  let painting = false;
  let logged = false;
  const warn = (error: unknown) => {
    if (logged) return;
    logged = true;
    debug(`Native Body-Only selection: ${String(error)}`);
  };
  const cleanup = (release: () => void) => {
    try {
      release();
    } catch (error) {
      warn(error);
    }
  };

  const attached = () =>
    !isDeadObject(host) &&
    !isDeadObject(internal) &&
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
    currentReaderPresentation(window) === presentation &&
    gestures.get(window) === lease;
  const restorable = () => attached() && (gestures.get(window) ?? lease) === lease;
  const nativePopup = () => {
    const shown = internal._state?.[key];
    return shown ? nativeObjectIdentity(shown) : undefined;
  };
  const publish = (next: PopupPublication) => {
    if (
      next.shown === popup.shown &&
      next.proposal === popup.proposal &&
      (publishing || nativePopup() === next.shown)
    )
      return;
    popup = next;
    if (publishing) return;
    let failure: CleanupFailure | undefined;
    try {
      // Native publication can reenter before assigning the outer popup.
      do {
        publishing = popup;
        try {
          setPopup(publishing.shown);
        } catch (error) {
          (failure ??= new CleanupFailure()).record(error);
        }
        const { proposal, fallback, shown } = publishing;
        if (
          popup === publishing &&
          proposal &&
          shown !== fallback &&
          restorable() &&
          (!live() || !rawMatches(proposal.selection))
        )
          retire(false, undefined, proposal.selection.intent);
      } while (popup !== publishing && restorable() && nativePopup() === publishing.shown);
      failure?.rethrow();
    } finally {
      publishing = undefined;
    }
  };
  const ownsPopup = (target: EventTarget | null) =>
    !!popup.proposal &&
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
  const domMatches = (intent: Gesture) => {
    const expected = intent.end;
    if (expected === undefined || expected === 'pending') return true;
    const actual = domRange();
    if (!actual) {
      if (intent.contextMenu || ownsPopup(ownerDocument.activeElement)) intent.end = null;
      return intent.end === null;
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

  const sourceMatches = (source: RangeSource, range: NativeRange | undefined) =>
    range === source.range &&
    range.position === source.position &&
    range.position.rects === source.rects &&
    range.position.pageIndex === source.pageIndex &&
    range.anchorOffset === source.anchorOffset &&
    range.headOffset === source.headOffset &&
    range.anchor === source.anchor &&
    range.head === source.head &&
    range.collapsed === source.collapsed &&
    range.text === source.text &&
    range.sortIndex === source.sortIndex &&
    view._pdfPages[source.pageIndex] === source.page &&
    source.page?.chars === source.chars;
  const rawMatches = ({ raw, sources }: SelectionCapture) => {
    if (view._selectionRanges !== raw || raw.length !== sources.size) return false;
    let index = 0;
    for (const source of sources.values()) if (!sourceMatches(source, raw[index++])) return false;
    return true;
  };
  const releaseStyle = (layout: ClassifiedLayout | undefined) => {
    const release = layout?.releaseStyle;
    if (layout) layout.releaseStyle = undefined;
    release?.();
  };
  const retire = (
    repaint: boolean,
    keep?: 'gesture' | 'popup',
    intent: Gesture | null | undefined = gesture,
  ) => {
    const selection = intent?.selection;
    const projected = selection?.parts;
    const layout = intent?.layout;
    if (gesture === intent && keep !== 'gesture') gesture = undefined;
    if (intent) intent.layout = undefined;
    if (selection) selection.parts = null;
    cleanup(() => releaseStyle(layout));
    cleanup(() => {
      const { shown, fallback, proposal } = popup;
      if (
        !proposal ||
        (intent && proposal.selection.intent !== intent) ||
        !restorable() ||
        (publishing !== popup && nativePopup() !== shown)
      )
        return;
      const raw = fallback && rawMatches(proposal.selection) ? fallback : undefined;
      // Only passive loss can honor a click already dispatched from a displaced popup.
      if (keep && raw) {
        tagProposal(raw.annotation, proposal);
        publish({ shown: raw, fallback: raw, proposal });
      } else
        publish({
          shown: raw && (raw === shown ? nativeObjectIdentity(cloneInto(raw, owner)) : raw),
        });
    });
    if (
      repaint &&
      projected &&
      (!gesture || gesture === intent || !gesture.baseline) &&
      restorable()
    )
      cleanup(() => originalRender.call(view));
  };
  const refresh = (repaint = true): SelectionCapture | null => {
    const intent = gesture;
    if (!intent?.baseline || painting) return null;
    const old = intent.selection;
    try {
      const isLive = live();
      if (!isLive || !domMatches(intent)) {
        if (gesture === intent) retire(repaint, isLive ? 'popup' : undefined);
        return null;
      }
      if (gesture !== intent) return null;
      if (intent.layout && !intent.layout.admission.current() && gesture === intent)
        retire(repaint, 'gesture', intent);
      if (gesture !== intent || !attached()) return null;
      if (old && rawMatches(old)) return intent.selection === old ? old : null;
      const raw = view._selectionRanges;
      if ((intent.end !== undefined && intent.end !== 'pending') || old?.raw === raw) {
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
      const layout = intent.layout;
      const end = intent.end;
      const sources = new Map<number, RangeSource>();
      for (let index = 0; index < raw.length; index += 1) {
        const range = raw[index]!;
        const { position, anchorOffset, headOffset, anchor, head, collapsed, text, sortIndex } =
          range;
        const { pageIndex, rects } = position;
        const page = view._pdfPages[pageIndex];
        sources.set(pageIndex, {
          index,
          range,
          position,
          rects,
          pageIndex,
          anchorOffset,
          headOffset,
          anchor,
          head,
          collapsed,
          text,
          sortIndex,
          page,
          chars: page?.chars,
        });
      }
      const selection: SelectionCapture = { intent, raw, sources, parts: null };
      if (sources.size !== raw.length) {
        retire(repaint);
        return null;
      }
      if (layout) selection.parts = projectSelection(view, sources, layout);
      if (
        (layout && !layout.admission.current()) ||
        !live() ||
        gesture !== intent ||
        intent.layout !== layout ||
        intent.end !== end ||
        intent.selection !== old ||
        !rawMatches(selection)
      ) {
        if (gesture === intent && intent.selection === old) retire(repaint);
        return null;
      }
      return (intent.selection = selection);
    } catch (error) {
      warn(error);
      if (gesture === intent) retire(false);
      return null;
    }
  };
  const lease: GestureLease = {
    hasGesture: () => {
      const selection = refresh();
      return (
        !!gesture?.baseline &&
        (gesture.end === undefined || gesture.end === 'pending' || !!selection)
      );
    },
    stop: () => {
      const published = gestures.get(window) === lease;
      if (published) gestures.delete(window);
      const failure = new CleanupFailure();
      scope.dispose(failure);
      if (published) retire(true);
      cleanup(() => failure.rethrow());
    },
  };

  const patch = (object: object, method: string, callback: object) =>
    scope.add(installMethod(object, method, owner, callback));
  const listen = (type: string, callback: EventListener, target: EventTarget = window) =>
    scope.addEventListener(
      target,
      type,
      (event) => {
        if (scope.disposed) return;
        const intent = gesture;
        try {
          callback(event);
        } catch (error) {
          warn(error);
          if (gesture === intent) retire(false);
        }
      },
      true,
    );
  const later = (intent: Gesture, run: () => void) => {
    void Promise.resolve().then(() => {
      if (gesture !== intent) return;
      try {
        run();
      } catch (error) {
        warn(error);
        if (gesture === intent) retire(false);
      }
    });
  };

  const mountPagePaint = () => {
    for (const [page, restore] of paintMethods) {
      if (view._pages.includes(page)) continue;
      paintMethods.delete(page);
      restore();
    }
    for (const page of view._pages) {
      if (paintMethods.has(page)) continue;
      const paint = page._pushSelection;
      if (typeof paint !== 'function') throw new Error('Native PDF page has no selection painter');
      const restore = installMethod(page, '_pushSelection', owner, (items: unknown[]) => {
        if (painting) return paint.call(page, items);
        const selection = render === undefined ? refresh(false) : render;
        if (!selection?.parts) return paint.call(page, items);
        const { raw, intent } = selection;
        const source = selection.sources.get(page.pageIndex);
        if (
          !attached() ||
          gesture !== intent ||
          view._selectionRanges !== raw ||
          (source && !sourceMatches(source, raw[source.index]))
        )
          return paint.call(page, items);
        const body = source?.body;
        const projected =
          source && body
            ? (source.paint ??= nativeObjectIdentity(
                cloneInto<NativeRanges>(
                  [
                    {
                      ...source.range,
                      sortIndex: body.sortIndex,
                      text: body.text,
                      position: { pageIndex: body.pageIndex, rects: body.rects },
                    },
                  ],
                  owner,
                ),
              ))
            : emptyPaint;
        if (!attached() || gesture !== intent || view._selectionRanges !== raw) return;
        const size = items.length;
        painting = true;
        let valid = false;
        try {
          // Only the native page painter sees the substituted array.
          view._selectionRanges = projected;
          paint.call(page, items);
          valid =
            attached() &&
            gesture === intent &&
            !!selection.parts &&
            view._selectionRanges === projected &&
            (!source || sourceMatches(source, raw[source.index]));
        } finally {
          painting = false;
          if (!isDeadObject(view) && view._selectionRanges === projected)
            view._selectionRanges = raw;
          if (!valid) {
            items.length = size;
            if (gesture === intent) retire(false);
          }
        }
      });
      paintMethods.set(page, restore);
    }
  };

  const commit: TaggedProposal['commit'] = (proposal, annotation, save, select) => {
    const { selection, original, part, position } = proposal;
    const { id, type, color } = annotation;
    if (painting || publishing || id || (type !== 'highlight' && type !== 'underline')) return null;
    const matchesPayload = () => {
      const token = positionToken(annotation);
      // The active tool recomputes sortIndex after obtaining its proposal.
      if (token === position) return matchesPart(annotation, part, !!save);
      return (
        !!save &&
        popup.shown === popup.fallback &&
        token === positionToken(popup.shown?.annotation) &&
        matchesPart(annotation, original, true)
      );
    };
    const authorized = () =>
      live() &&
      rawMatches(selection) &&
      matchesPayload() &&
      (save
        ? popup.proposal === proposal && !!popup.shown && nativePopup() === popup.shown
        : gesture === selection.intent && selection.intent.selection === selection);
    if (!authorized()) return null;
    if (selection.saved !== undefined)
      return selection.saved?.type === type && selection.saved.color === color
        ? selection.saved
        : null;
    selection.saved = null; // Claim the selection, not an individual proposal object.
    refresh();
    if (!authorized()) return null;
    const publication = popup;
    const layout = selection.intent.layout;
    const fallback = save ? publication.shown === publication.fallback : !layout;
    const parts = fallback ? [original] : selection.parts;
    if (!parts) return null;
    const dispatch = save ?? onAdd;
    for (const part of parts) {
      if (!attached()) break;
      const request = cloneInto({ ...part, type, color }, owner);
      if (
        (!fallback && !layout?.admission.current()) ||
        (save && popup !== publication) ||
        !authorized() ||
        (!fallback && (selection.parts !== parts || selection.intent.layout !== layout)) ||
        annotation.id ||
        annotation.type !== type ||
        annotation.color !== color
      )
        break;
      const saved = dispatch(request, selection.saved ? false : select);
      if (
        !saved ||
        isDeadObject(saved) ||
        typeof saved.id !== 'string' ||
        !saved.id ||
        saved.type !== type ||
        saved.position?.pageIndex !== part.position.pageIndex ||
        saved.text !== part.text ||
        saved.sortIndex !== part.sortIndex
      )
        break;
      selection.saved ??= saved;
    }
    return selection.saved;
  };

  scope.add(() => {
    for (const restore of paintMethods.values()) cleanup(restore);
    paintMethods.clear();
  });
  mountPagePaint();
  patch(view, '_render', (pages?: readonly number[]) => {
    if (scope.disposed || painting || !attached()) return;
    try {
      mountPagePaint();
    } catch (error) {
      warn(error);
      lease.stop();
      if (restorable()) originalRender.call(view, pages);
      return;
    }
    const previous = render;
    render = refresh(false);
    try {
      originalRender.call(view, pages);
    } finally {
      render = previous;
    }
  });
  patch(
    view,
    '_getAnnotationFromSelectionRanges',
    (raw: NativeRanges, type?: string, color?: string) => {
      if (scope.disposed || !attached()) return null;
      const selection =
        !painting && nativeObjectIdentity(raw) === view._selectionRanges ? refresh() : null;
      const parts = selection?.parts;
      const position = selection?.raw[0]?.position;
      const original = nativeProposal.call(view, raw, type, color);
      if (!original || typeof original !== 'object') return original;
      if (painting) {
        const token = positionToken(original);
        proposals.set(nativeObjectIdentity(original), null);
        if (token) proposals.set(token, null);
        return original;
      }
      if (!parts) return original;
      proposals.set(nativeObjectIdentity(original), null);
      // Native ranges arrive in page order, even for a reverse drag.
      if (
        !selection ||
        !position ||
        original.id ||
        typeof original.text !== 'string' ||
        typeof original.sortIndex !== 'string' ||
        positionToken(original) !== nativeObjectIdentity(position) ||
        refresh(false) !== selection ||
        selection.parts !== parts
      )
        return original;
      const rawProposal = cloneInto(original, owner);
      const part = parts[0] ?? rawProposal;
      const annotation = cloneInto({ ...original, ...part }, owner);
      tagProposal(annotation, {
        manager,
        selection,
        part,
        original: rawProposal,
        position: positionToken(annotation)!,
        commit,
      });
      return annotation;
    },
  );
  patch(view, '_onSetSelectionPopup', (requested?: SelectionPopup) => {
    if (scope.disposed || !attached()) return;
    const record = proposalRecord(requested?.annotation);
    if (record === null) return;
    if (!record || !requested)
      return publish({ shown: requested ? nativeObjectIdentity(requested) : undefined });
    if (
      record.manager !== manager ||
      record.commit !== commit ||
      proposals.get(nativeObjectIdentity(requested.annotation)) !== record
    )
      return;
    const previous = popup;
    const previousNative = nativePopup();
    const selection = refresh(false);
    if (!live() || popup !== previous || nativePopup() !== previousNative) return;
    const parts = selection && selection === record.selection ? selection.parts : null;
    if (!parts) {
      if (
        popup.proposal === record &&
        popup.shown === popup.fallback &&
        requested.annotation === popup.shown?.annotation
      ) {
        const shown = nativeObjectIdentity(requested);
        publish({ shown, fallback: shown, proposal: record });
      }
      return;
    }
    if (
      positionToken(requested.annotation) !== record.position ||
      !matchesPart(requested.annotation, record.part, true)
    )
      return;
    const fallback = nativeObjectIdentity(
      cloneInto({ ...requested, annotation: record.original }, owner),
    );
    const part = parts[0];
    if (!part) return publish({ fallback, proposal: record });
    const { pageIndex, rects } = part.position;
    const rect = view.getClientRectForPopup(cloneInto({ pageIndex, rects }, owner));
    if (
      refresh(false) !== selection ||
      selection?.parts !== parts ||
      popup !== previous ||
      nativePopup() !== previousNative ||
      positionToken(requested.annotation) !== record.position ||
      !matchesPart(requested.annotation, record.part, true)
    )
      return;
    if (!Array.isArray(rect) || !hasPositiveArea(rect)) return publish({ shown: fallback });
    const shown = nativeObjectIdentity(cloneInto({ ...requested, rect }, owner));
    // SelectionPopup shallow-copies the annotation to apply the chosen type and color.
    Object.defineProperty(shown, 'annotation', {
      configurable: true,
      enumerable: true,
      writable: true,
      value: requested.annotation,
    });
    publish({ shown, fallback, proposal: record });
  });
  patch(view, '_onAddAnnotation', (annotation: NativeProposal, select?: boolean) => {
    if (scope.disposed || !attached()) return null;
    const record = proposalRecord(annotation);
    if (record === undefined) return onAdd(annotation, select);
    return record?.commit === commit && proposals.get(nativeObjectIdentity(annotation)) === record
      ? commit(record, annotation, undefined, select)
      : null;
  });
  scope.add(leasePopupCommit(manager, owner));

  listen('pointerdown', (event) => {
    const pointer = event as PointerEvent;
    if (pointer.isPrimary === false) return;
    if (painting && pointer.button === 0) return retire(false);
    const previous = gesture;
    if (pointer.button === 2 && previous?.end !== undefined && inViewer(pointer.target)) {
      previous.contextMenu = true;
      refresh();
    }
    if (pointer.button !== 0) return;
    const intent: Gesture = { pointerId: pointer.pointerId };
    gesture = intent;
    let mayExtend = false;
    try {
      mayExtend = !!(
        pointer.shiftKey &&
        previous?.selection &&
        domMatches(previous) &&
        rawMatches(previous.selection) &&
        previous.layout?.admission.current()
      );
    } finally {
      retire(true, undefined, previous ?? null);
    }
    if (
      gesture !== intent ||
      !live() ||
      view._nativeTextSelection?.enabled ||
      !inViewer(pointer.target) ||
      !['pointer', 'highlight', 'underline'].includes(view._tool.type)
    ) {
      if (gesture === intent) retire(false);
      return;
    }
    intent.baseline = view._selectionRanges;
    if (pointer.altKey || (pointer.shiftKey && !mayExtend && intent.baseline.length)) return;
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
    const admissible = () =>
      admission.current() &&
      live() &&
      gesture === intent &&
      intent.end === undefined &&
      view._pdfPages[position.pageIndex]?.chars === chars;
    if (!admission.ready(source) || !admission.accepts(source) || !admissible()) return;
    const release = activateReaderTextFilter(window);
    try {
      if (!admissible()) return;
      intent.layout = {
        admission,
        glyphs: new WeakMap([[nativeObjectIdentity(chars), new Map([[offset, true]])]]),
        releaseStyle: release,
      };
    } finally {
      if (!intent.layout) release();
    }
  });
  listen('pointerup', (event) => {
    const intent = gesture;
    const pointer = event as PointerEvent;
    if (
      !intent ||
      pointer.isPrimary === false ||
      intent.end !== undefined ||
      intent.pointerId !== pointer.pointerId ||
      pointer.button !== 0
    )
      return;
    intent.end = 'pending';
    releaseStyle(intent.layout);
    refresh();
    // Native pointerup can publish or save before it finalizes the DOM endpoints.
    later(intent, () => {
      if (intent.end !== 'pending') return;
      const selection = refresh();
      if (gesture !== intent) return;
      if (!selection) return retire(true);
      const dom = domRange();
      const end = dom && {
        anchorNode: dom.anchorNode,
        focusNode: dom.focusNode,
        anchorOffset: dom.anchorOffset,
        focusOffset: dom.focusOffset,
        rangeCount: dom.rangeCount,
      };
      if (live() && gesture === intent && rawMatches(selection)) intent.end = end;
      else if (gesture === intent) retire(false);
    });
  });
  listen('pointercancel', (event) => {
    if (gesture?.pointerId === (event as PointerEvent).pointerId) retire(true);
  });
  listen(
    'selectionchange',
    () => {
      if (gesture?.end !== undefined && gesture.end !== 'pending') refresh();
    },
    document,
  );
  const refocus = () => {
    const intent = gesture;
    refresh();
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
    if (inViewer(target) && refresh() && gesture) gesture.contextMenu = true;
  });
  listen('focus', ({ target }) => {
    if (target === window) refocus();
  });
  listen('blur', ({ target }) => {
    const intent = gesture;
    if (!intent || target !== window) return;
    later(intent, () => {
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
  listen('pagehide', () => retire(false));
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
    const selection = refresh();
    if (!selection?.parts) return;
    const { parts } = selection;
    const normalize = (text: string) => text.normalize('NFC').replace(/\s+/gu, ' ').trim();
    const text = normalize(parts.map((part) => part.text).join(' '));
    // Keep native rich formats only if its earlier capture listener serialized the same part.
    if (
      selection.raw.length > 2 ||
      parts.length !== 1 ||
      normalize(clipboardData.getData('text/plain')) !== text
    )
      clipboardData.clearData();
    clipboardData.setData('text/plain', text);
    event.preventDefault();
    event.stopPropagation();
  });
  gestures.set(window, lease);
  return lease.stop;
}

function editable(target: EventTarget | null): boolean {
  return !!targetElement(target)?.closest(
    'input, textarea, select, [contenteditable]:not([contenteditable="false"])',
  );
}
