import { CleanupFailure, CleanupScope } from '../../core/cleanup';
import {
  cloneInto,
  cloneIntoWithFunctions,
  isDeadObject,
  listenToNativeEvent,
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
  captureReaderSelectionEndpoints,
  captureReaderTextAdmission,
  type ReaderSelectionEndpointsMatch,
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
interface NativeRange extends Pick<ReaderSelectionPart, 'position' | 'text' | 'sortIndex'> {
  readonly pageIndex: number;
  readonly anchorOffset: number;
  readonly headOffset: number;
  readonly anchor?: boolean;
  readonly head?: boolean;
  readonly collapsed?: boolean;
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

interface RangeSource extends NativeRange {
  readonly index: number;
  readonly range: NativeRange;
  readonly rects: NativeRange['position']['rects'];
  readonly page: PdfTextPage | undefined;
  readonly chars: readonly PdfChar[] | undefined;
  body?: ReaderSelectionPage;
  paint?: NativeRanges;
}
interface SelectionCapture {
  readonly raw: NativeRanges;
  readonly sources: ReadonlyMap<number, RangeSource>;
  readonly parts: readonly ReaderSelectionPart[] | null;
  saved?: NativeProposal | null;
}
interface PopupPublication {
  readonly shown?: SelectionPopup;
  readonly proposal?: TaggedProposal;
  readonly fallback?: SelectionPopup;
  readonly scope: CleanupScope;
  canPublish(): boolean;
  write(publication: PopupPublication, failure: CleanupFailure): void;
}
interface PopupSlot {
  desired: PopupPublication | null;
  writing?: boolean;
}
interface ClassifiedLayout {
  readonly admission: ReaderTextAdmission;
  readonly glyphs: WeakMap<readonly PdfChar[], Map<number, boolean>>;
}
interface Gesture {
  readonly pointerId: number;
  readonly startedAt: number;
  baseline?: NativeRanges;
  layout?: ClassifiedLayout;
  releaseStyle?: () => void;
  end?: 'pending' | ReaderSelectionEndpointsMatch | null;
  contextMenu?: boolean;
  selection?: SelectionCapture;
}
type Save = (annotation: NativeProposal, select?: boolean) => NativeProposal | null;
interface TaggedProposal {
  readonly manager: NativeAnnotationManager;
  readonly selection: SelectionCapture;
  readonly original: NativeProposal;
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
const popupSlots = new WeakMap<object, Partial<Record<PopupKey, PopupSlot>>>();

function positionToken(annotation: NativeProposal | null | undefined) {
  const position = annotation?.position;
  return position && typeof position === 'object' ? nativeObjectIdentity(position) : undefined;
}

function proposalRecord(annotation: NativeProposal | null | undefined, exact = false) {
  if (!annotation || typeof annotation !== 'object') return;
  if (isDeadObject(annotation)) return null;
  const direct = proposals.get(nativeObjectIdentity(annotation));
  if (direct !== undefined) return direct;
  const position = positionToken(annotation);
  const inherited = position && proposals.get(position);
  return inherited !== undefined && exact ? null : inherited;
}

function tagProposal(annotation: NativeProposal, proposal: TaggedProposal | null, shallow = true) {
  proposals.set(nativeObjectIdentity(annotation), proposal);
  const position = shallow && positionToken(annotation);
  if (position) proposals.set(position, proposal);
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

function installMethod(object: object, key: string, owner: Window, callback: object) {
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
  return { method, restore };
}

const managers = new WeakMap<NativeAnnotationManager, { count: number; restore: () => void }>();

/** Both split views share a manager, but only an exact native popup payload routes to its owner. */
function leasePopupCommit(manager: NativeAnnotationManager, owner: Window): () => void {
  let lease = managers.get(manager);
  if (!lease) {
    const save = manager.addAnnotation.bind(manager);
    const { restore } = installMethod(
      manager,
      'addAnnotation',
      owner,
      (annotation: NativeProposal) => {
        const record = proposalRecord(annotation);
        if (record === undefined) return save(annotation);
        return record?.manager === manager ? record.commit(record, annotation, save) : null;
      },
    );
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
    const { pageIndex, page, chars: pageChars } = source;
    if (source.collapsed) continue;
    const from = Math.min(source.anchorOffset, source.headOffset);
    const to = Math.max(source.anchorOffset, source.headOffset);
    if (
      !page ||
      !pageChars ||
      !Number.isInteger(from) ||
      !Number.isInteger(to) ||
      from < 0 ||
      to > pageChars.length ||
      from === to
    )
      return null;
    const chars = nativeObjectIdentity(pageChars);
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
    let { rects, text, sortIndex } = source;
    if (denied === to) {
      if (!rects.every(hasPositiveArea)) {
        rects = rects.filter(hasPositiveArea);
        changed = true;
      }
    } else {
      changed = true;
      const fragments: number[][] = [];
      let rect: number[] | undefined;
      let first = -1;
      const pieces: string[] = [];
      let gap = false;
      for (let offset = from; offset < to; offset += 1) {
        const char = chars[offset]!;
        const inline = char.inlineRect;
        if (
          offset === denied ||
          (offset > denied && !accepted(offset)) ||
          !hasPositiveArea(inline)
        ) {
          gap = true;
          rect = undefined;
          continue;
        }
        if (first < 0) first = offset;
        if (!char.ignorable) {
          if (gap && pieces.length && pieces.at(-1) !== ' ') pieces.push(' ');
          gap = false;
          pieces.push(char.c);
          if (char.spaceAfter || char.lineBreakAfter || char.paragraphBreakAfter) pieces.push(' ');
        }
        if (!rect) fragments.push((rect = [...inline]));
        else {
          rect[0] = Math.min(rect[0]!, inline[0]!);
          rect[1] = Math.min(rect[1]!, inline[1]!);
          rect[2] = Math.max(rect[2]!, inline[2]!);
          rect[3] = Math.max(rect[3]!, inline[3]!);
        }
        if (char.lineBreakAfter || char.paragraphBreakAfter) rect = undefined;
      }
      if (first < 0) continue;
      const top = Math.max(0, Math.floor(page.viewBox[3]! - page.viewBox[1]! - fragments[0]![3]!));
      rects = fragments;
      text = pieces.join('').trim();
      sortIndex = `${String(pageIndex).slice(0, 5).padStart(5, '0')}|${String(first).slice(0, 6).padStart(6, '0')}|${String(top).slice(0, 5).padStart(5, '0')}`;
    }
    if (!rects.length) {
      changed = true;
      continue;
    }
    const pageLabel = view._getPageLabel(pageIndex, true);
    const body = { pageIndex, rects, text, sortIndex, pageLabel };
    source.body = body;
    pages.push(body);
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
  const popupOwner = nativeObjectIdentity(internal);
  let panes = popupSlots.get(popupOwner);
  if (!panes) popupSlots.set(popupOwner, (panes = {}));
  const slot: PopupSlot = (panes[key] ??= { desired: null });
  const popupSelector = `.${primary ? 'primary' : 'secondary'}-view .selection-popup`;
  const originalRender = view._render;
  const nativeProposal = view._getAnnotationFromSelectionRanges;
  const setPopup = view._onSetSelectionPopup;
  const onAdd = view._onAddAnnotation.bind(view);
  const paintMethods = new Map<PagePaint, () => void>();
  const emptyPaint = nativeObjectIdentity(cloneInto<NativeRanges>([], owner));
  let gesture: Gesture | undefined;
  let popupMethod: object | undefined;
  // One frame for native rendering, including the call that temporarily substitutes ranges.
  let paintFrame: SelectionCapture | null | 'substituting' | undefined;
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
    gestures.get(window) === lease &&
    attached();
  const restorable = () => attached() && (gestures.get(window) ?? lease) === lease;
  const canPublish = () => {
    if (scope.disposed ? !restorable() : gestures.get(window) !== lease || !attached())
      return false;
    const method = view._onSetSelectionPopup;
    return (
      typeof method === 'function' &&
      nativeObjectIdentity(method) ===
        (scope.disposed ? nativeObjectIdentity(setPopup) : popupMethod)
    );
  };
  const nativePopup = () => {
    const shown = internal._state?.[key];
    return shown ? nativeObjectIdentity(shown) : undefined;
  };
  const ownedPopup = () => {
    const publication = slot.desired;
    return publication?.scope === scope && publication.proposal ? publication : undefined;
  };
  const visiblePopup = () => {
    const publication = ownedPopup();
    return publication?.shown &&
      canPublish() &&
      nativePopup() === publication.shown &&
      slot.desired === publication
      ? publication
      : undefined;
  };
  const writePopup: PopupPublication['write'] = (publication, failure) => {
    failure.run(() => setPopup.call(view, publication.shown));
    const selection = publication.proposal?.selection;
    if (slot.desired !== publication || !selection || !canPublish()) return;
    if (!live() || !rawMatches(selection)) {
      if (gesture?.selection === selection) retire(false);
      else withdrawPopup(publication);
    } else if (publication.shown !== publication.fallback) refresh(false);
  };
  const publish = (
    shown?: SelectionPopup,
    proposal?: TaggedProposal,
    fallback?: SelectionPopup,
    previous = slot.desired,
  ) => {
    if (!canPublish()) return;
    if (
      previous?.scope === scope &&
      previous.shown === shown &&
      previous.proposal === proposal &&
      (slot.writing || nativePopup() === shown)
    )
      return;
    if (slot.desired !== previous) return;
    let active: PopupPublication = {
      shown,
      proposal,
      fallback,
      scope,
      canPublish,
      write: writePopup,
    };
    slot.desired = active;
    if (slot.writing) return;
    // A setter may finish after its lease retires. Drain only the latest intent for this pane,
    // and only if the setter left its own value; an independent native write wins.
    slot.writing = true;
    const failure = new CleanupFailure();
    try {
      for (;;) {
        active.write(active, failure);
        const next: PopupPublication | null = slot.desired;
        if (
          !next ||
          next === active ||
          !next.canPublish() ||
          nativePopup() !== active.shown ||
          slot.desired !== next
        )
          break;
        active = next;
      }
      failure.rethrow();
    } finally {
      slot.writing = false;
      if (slot.desired?.scope.disposed) slot.desired = null;
    }
  };
  const ownsPopup = (target: EventTarget | null) =>
    !!visiblePopup() && !!targetElement(target)?.closest(popupSelector);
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
    return !!expected && expected(actual);
  };

  const sourceMatches = (source: RangeSource, range: NativeRange | undefined) =>
    range === source.range &&
    range.position === source.position &&
    range.position.rects === source.rects &&
    range.position.pageIndex === source.pageIndex &&
    range.pageIndex === source.pageIndex &&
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
  const releaseStyle = (intent: Gesture | undefined) => {
    const release = intent?.releaseStyle;
    if (intent) intent.releaseStyle = undefined;
    release?.();
  };
  const projectedParts = (selection: SelectionCapture | null | undefined) =>
    selection && gesture?.selection === selection && gesture.layout ? selection.parts : null;
  const canPaint = (
    selection: SelectionCapture,
    ranges: NativeRanges,
    source: RangeSource | undefined,
  ) =>
    !!projectedParts(selection) &&
    attached() &&
    view._selectionRanges === ranges &&
    (!source || sourceMatches(source, selection.raw[source.index]));
  const withdrawPopup = (publication: PopupPublication | undefined, handoff = false) => {
    if (!publication) return;
    const { shown, proposal, fallback } = publication;
    if (
      !proposal ||
      slot.desired !== publication ||
      !canPublish() ||
      (!slot.writing && nativePopup() !== shown)
    )
      return;
    const raw = fallback && rawMatches(proposal.selection) ? fallback : undefined;
    // Revalidating ranges can itself run native code that replaces the popup.
    const next =
      !handoff && raw && raw === shown ? nativeObjectIdentity(cloneInto(raw, owner)) : raw;
    if (slot.desired !== publication || (!slot.writing && nativePopup() !== shown)) return;
    // Only passive loss can honor a click already dispatched from a displaced popup.
    if (handoff && next) {
      tagProposal(next.annotation, proposal);
      publish(next, proposal, next, publication);
    } else publish(next, undefined, undefined, publication);
  };
  const retire = (
    repaint: boolean,
    loss?: 'layout' | 'dom',
    intent = gesture,
    publication = ownedPopup(),
  ) => {
    const projected = intent?.layout && intent.selection?.parts;
    if (gesture === intent && loss !== 'layout') gesture = undefined;
    if (intent) intent.layout = undefined;
    cleanup(() => releaseStyle(intent));
    cleanup(() => withdrawPopup(publication, !!loss));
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
    if (!intent?.baseline || paintFrame === 'substituting') return null;
    const old = intent.selection;
    try {
      const isLive = live();
      if (!isLive || !domMatches(intent)) {
        if (gesture === intent) retire(repaint, isLive ? 'dom' : undefined);
        return null;
      }
      if (gesture !== intent) return null;
      if (intent.layout && !intent.layout.admission.current() && gesture === intent)
        retire(repaint, 'layout');
      if (gesture !== intent || !attached()) return null;
      if (old && rawMatches(old)) return intent.selection === old ? old : null;
      const raw = view._selectionRanges;
      if (intent.end !== undefined || old?.raw === raw) {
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
        const { pageIndex, rects } = range.position;
        const page = view._pdfPages[pageIndex];
        if (sources.has(pageIndex)) break;
        sources.set(pageIndex, {
          ...range,
          index,
          range,
          rects,
          pageIndex,
          page,
          chars: page?.chars,
        });
      }
      if (sources.size !== raw.length) {
        retire(repaint);
        return null;
      }
      const selection: SelectionCapture = {
        raw,
        sources,
        parts: layout ? projectSelection(view, sources, layout) : null,
      };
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
      if (!slot.writing && slot.desired?.scope === scope) slot.desired = null;
      cleanup(() => failure.rethrow());
    },
  };

  const patch = (object: object, key: string, callback: object) => {
    const { method, restore } = installMethod(object, key, owner, callback);
    scope.add(restore);
    return method;
  };
  const eventFailed = (intent: Gesture | undefined, error: unknown) => {
    warn(error);
    if (gesture === intent) retire(false);
  };
  const listen = (type: string, callback: EventListener, target: EventTarget = window) =>
    listenToNativeEvent(
      scope,
      target,
      type,
      (event) => {
        if (scope.disposed) return;
        const intent = gesture;
        try {
          callback(event);
        } catch (error) {
          eventFailed(intent, error);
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
        eventFailed(intent, error);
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
      const { restore } = installMethod(page, '_pushSelection', owner, (items: unknown[]) => {
        const frame = paintFrame;
        if (frame === 'substituting') return paint.call(page, items);
        const selection = frame === undefined ? refresh(false) : frame;
        if (!selection) return paint.call(page, items);
        const { raw } = selection;
        const source = selection.sources.get(page.pageIndex);
        if (!canPaint(selection, raw, source)) return paint.call(page, items);
        if (source?.body && !source.paint) {
          const { pageIndex, rects, text, sortIndex } = source.body;
          const range = { ...source.range, text, sortIndex, position: { pageIndex, rects } };
          source.paint = nativeObjectIdentity(cloneInto([range], owner));
        }
        const projected = source?.paint ?? emptyPaint;
        if (!canPaint(selection, raw, source)) return;
        const size = items.length;
        paintFrame = 'substituting';
        let valid = false;
        try {
          // Only the native page painter sees the substituted array.
          view._selectionRanges = projected;
          paint.call(page, items);
          valid = canPaint(selection, projected, source);
        } finally {
          paintFrame = frame;
          if (!isDeadObject(view) && view._selectionRanges === projected)
            view._selectionRanges = raw;
          if (!valid) {
            items.length = size;
            if (gesture?.selection === selection) retire(false);
          }
        }
      });
      paintMethods.set(page, restore);
    }
  };

  const commit: TaggedProposal['commit'] = (proposal, annotation, save, select) => {
    const { selection, original, position } = proposal;
    const preview = selection.parts?.[0] ?? original;
    const { id, type, color } = annotation;
    if (
      paintFrame === 'substituting' ||
      slot.writing ||
      id ||
      (type !== 'highlight' && type !== 'underline')
    )
      return null;
    const authorized = () => {
      if (!live() || !rawMatches(selection)) return false;
      const token = positionToken(annotation);
      if (save) {
        const publication = visiblePopup();
        if (publication?.proposal !== proposal) return false;
        // A displaced projection and its exact fallback can authorize the same selection.
        if (
          publication.shown === publication.fallback &&
          token === positionToken(publication.shown?.annotation)
        )
          return matchesPart(annotation, original, true);
      } else if (gesture?.selection !== selection) return false;
      // The active tool recomputes sortIndex after obtaining its proposal.
      return token === position && matchesPart(annotation, preview, !!save);
    };
    if (!authorized()) return null;
    if (selection.saved !== undefined)
      return selection.saved?.type === type && selection.saved.color === color
        ? selection.saved
        : null;
    selection.saved = null; // Claim the selection, not an individual proposal object.
    refresh();
    if (!authorized()) return null;
    const publication = ownedPopup();
    const layout = gesture?.layout;
    const fallback = save ? publication?.shown === publication?.fallback : !layout;
    const parts = fallback ? [original] : projectedParts(selection);
    if (!parts) return null;
    const dispatch = save ?? onAdd;
    for (const part of parts) {
      if (!attached()) break;
      const request = cloneInto({ ...part, type, color }, owner);
      if (
        (!fallback && !layout?.admission.current()) ||
        !authorized() ||
        (save && slot.desired !== publication) ||
        (!fallback && projectedParts(selection) !== parts) ||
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
    if (scope.disposed || paintFrame === 'substituting' || !attached()) return;
    try {
      mountPagePaint();
    } catch (error) {
      warn(error);
      lease.stop();
      if (restorable()) originalRender.call(view, pages);
      return;
    }
    const previous = paintFrame;
    paintFrame = refresh(false);
    try {
      originalRender.call(view, pages);
    } finally {
      paintFrame = previous;
    }
  });
  patch(
    view,
    '_getAnnotationFromSelectionRanges',
    (raw: NativeRanges, type?: string, color?: string) => {
      if (scope.disposed || !attached()) return null;
      const substituting = paintFrame === 'substituting';
      const selection =
        !substituting && nativeObjectIdentity(raw) === view._selectionRanges ? refresh() : null;
      const parts = projectedParts(selection);
      const position = selection?.raw[0]?.position;
      const original = nativeProposal.call(view, raw, type, color);
      if (!original || typeof original !== 'object' || (!substituting && !parts)) return original;
      tagProposal(original, null, substituting);
      if (!parts || substituting) return original;
      // Native ranges arrive in page order, even for a reverse drag.
      if (
        !selection ||
        !position ||
        original.id ||
        typeof original.text !== 'string' ||
        typeof original.sortIndex !== 'string' ||
        positionToken(original) !== nativeObjectIdentity(position) ||
        refresh(false) !== selection ||
        projectedParts(selection) !== parts
      )
        return original;
      const rawProposal = cloneInto(original, owner);
      const part = parts[0] ?? rawProposal;
      const annotation = cloneInto({ ...original, ...part }, owner);
      tagProposal(annotation, {
        manager,
        selection,
        original: rawProposal,
        position: positionToken(annotation)!,
        commit,
      });
      return annotation;
    },
  );
  popupMethod = patch(view, '_onSetSelectionPopup', (requested?: SelectionPopup) => {
    if (scope.disposed || !canPublish()) return;
    const previous = slot.desired;
    const record = proposalRecord(requested?.annotation, true);
    if (record === null) return;
    if (!record || !requested)
      return publish(requested && nativeObjectIdentity(requested), undefined, undefined, previous);
    if (record.commit !== commit) return;
    const previousNative = nativePopup();
    const selection = refresh(false);
    const unchanged = () =>
      canPublish() &&
      live() &&
      slot.desired === previous &&
      nativePopup() === previousNative &&
      rawMatches(record.selection);
    if (!unchanged()) return;
    const parts = selection === record.selection ? projectedParts(selection) : null;
    if (!parts) {
      const publication = ownedPopup();
      if (
        publication?.proposal === record &&
        publication.shown === publication.fallback &&
        publication.fallback?.annotation === requested.annotation
      ) {
        const shown = nativeObjectIdentity(requested);
        publish(shown, record, shown, previous);
      }
      return;
    }
    const matches = () =>
      positionToken(requested.annotation) === record.position &&
      matchesPart(requested.annotation, record.selection.parts?.[0] ?? record.original, true);
    if (!matches()) return;
    const fallback = nativeObjectIdentity(
      cloneInto({ ...requested, annotation: record.original }, owner),
    );
    const part = parts[0];
    if (!part) {
      if (unchanged() && projectedParts(selection) === parts && matches())
        publish(undefined, record, fallback, previous);
      return;
    }
    const { pageIndex, rects } = part.position;
    let rect: readonly number[] | undefined;
    try {
      rect = view.getClientRectForPopup(cloneInto({ pageIndex, rects }, owner));
    } catch (error) {
      warn(error);
    }
    if (
      refresh(false) !== selection ||
      projectedParts(selection) !== parts ||
      !unchanged() ||
      !matches()
    )
      return;
    if (!Array.isArray(rect) || !hasPositiveArea(rect))
      return publish(fallback, undefined, undefined, previous);
    const shown = nativeObjectIdentity(cloneInto({ ...requested, rect }, owner));
    // SelectionPopup shallow-copies the annotation to apply the chosen type and color.
    shown.annotation = requested.annotation;
    if (unchanged() && projectedParts(selection) === parts && matches())
      publish(shown, record, fallback, previous);
  });
  patch(view, '_onAddAnnotation', (annotation: NativeProposal, select?: boolean) => {
    if (scope.disposed || !attached()) return null;
    const record = proposalRecord(annotation, true);
    if (record === undefined) return onAdd(annotation, select);
    return record?.commit === commit ? commit(record, annotation, undefined, select) : null;
  });
  scope.add(leasePopupCommit(manager, owner));

  listen('pointerdown', (event) => {
    const pointer = event as PointerEvent;
    if (pointer.isPrimary === false) return;
    if (paintFrame === 'substituting' && pointer.button === 0) return retire(false);
    const previous = gesture;
    if (pointer.button === 2 && previous?.end !== undefined && inViewer(pointer.target)) {
      previous.contextMenu = true;
      refresh();
    }
    if (pointer.button !== 0) return;
    const publication = ownedPopup();
    const intent: Gesture = { pointerId: pointer.pointerId, startedAt: pointer.timeStamp };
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
      if (previous) retire(true, undefined, previous, publication);
      else cleanup(() => withdrawPopup(publication));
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
      };
      intent.releaseStyle = release;
    } finally {
      if (!intent.layout) release();
    }
  });
  const isGesturePointer = (pointer: PointerEvent) =>
    gesture &&
    pointer.isPrimary !== false &&
    gesture.pointerId === pointer.pointerId &&
    pointer.timeStamp >= gesture.startedAt
      ? gesture
      : undefined;
  listen('pointermove', (event) => {
    const pointer = event as PointerEvent;
    const intent = isGesturePointer(pointer);
    // A mouse move with no primary button cannot extend an unreleased drag.
    if (
      intent &&
      intent.end === undefined &&
      pointer.pointerType === 'mouse' &&
      !(pointer.buttons & 1)
    )
      retire(true);
  });
  listen('pointerup', (event) => {
    const pointer = event as PointerEvent;
    const intent = isGesturePointer(pointer);
    if (!intent || intent.end !== undefined || pointer.button !== 0) return;
    // The host finalizes DOM endpoints on pointerup, but its PDF ranges are already selected.
    const selection = refresh();
    if (gesture !== intent || intent.end !== undefined) return;
    if (!selection) return retire(true);
    intent.end = 'pending';
    releaseStyle(intent);
    later(intent, () => {
      if (intent.end !== 'pending') return;
      if (refresh() !== selection || gesture !== intent) return;
      const dom = domRange();
      if (live() && gesture === intent && rawMatches(selection))
        intent.end = dom && captureReaderSelectionEndpoints(dom);
      else if (gesture === intent) retire(false);
    });
  });
  listen('pointercancel', (event) => {
    if (isGesturePointer(event as PointerEvent)) retire(true);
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
    const parts = projectedParts(selection);
    if (!selection || !parts) return;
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
