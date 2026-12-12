import { isDeadObject } from '../../platform/cross-compartment';
import { CleanupFailure } from '../../core/cleanup';
import { readerReadingMode } from './presentation';
import type { NativePdfWindow } from './private-types';
import { pdfPageIndex, pdfPageView, pdfTextPage } from './painted-text-layer';
import { pdfTextRect } from './selection-pages';
import { readingSourceBlockId } from './reading-text';

export interface ReaderTextSourceLocation {
  readonly pageIndex: number | null;
  readonly rect: readonly number[] | null;
  readonly sourceBlockId: string | null;
  /** PDF.js rotated text has font leading across its short axis, as on arXiv margin labels. */
  readonly vertical?: boolean;
}

export interface ReaderTextAdmission {
  readonly current: () => boolean;
  readonly ready: (location: ReaderTextSourceLocation) => boolean;
  readonly accepts: (location: ReaderTextSourceLocation) => boolean;
}

export type ReaderSelectionEndpointsMatch = (latest: Selection | null) => boolean;

/** Fence a derived result against changes to the DOM selection's endpoints. */
export function captureReaderSelectionEndpoints(
  selection: Selection,
): ReaderSelectionEndpointsMatch {
  const { anchorNode, anchorOffset, focusNode, focusOffset, rangeCount } = selection;
  return (latest: Selection | null) =>
    !!latest &&
    latest.anchorNode === anchorNode &&
    latest.anchorOffset === anchorOffset &&
    latest.focusNode === focusNode &&
    latest.focusOffset === focusOffset &&
    latest.rangeCount === rangeCount;
}

/** A live Range can move in place, and Gecko can publish a replacement at the same offsets. */
export function captureReaderSelection(window: Window, selection: Selection): () => boolean {
  const { document } = window;
  const matches = captureReaderSelectionEndpoints(selection);
  const unchanged = (index: number) => {
    const range = selection.getRangeAt(index);
    const { startContainer, startOffset, endContainer, endOffset } = range;
    return () =>
      selection.getRangeAt(index) === range &&
      range.startContainer === startContainer &&
      range.startOffset === startOffset &&
      range.endContainer === endContainer &&
      range.endOffset === endOffset;
  };
  const first = selection.rangeCount && unchanged(0);
  const rest =
    selection.rangeCount > 1
      ? Array.from({ length: selection.rangeCount - 1 }, (_, index) => unchanged(index + 1))
      : null;
  return () =>
    window.document === document &&
    window.getSelection() === selection &&
    matches(selection) &&
    (!first || first()) &&
    (!rest || rest.every((check) => check()));
}

export function normalizeAnnotationText(value: string): string {
  return value.normalize('NFKC').replace(/\n/g, ' ').replace(/ {2,}/g, ' ').trim();
}

interface Admission extends ReaderTextAdmission {
  readonly id: string;
  readonly document: Document;
  readonly validate: () => boolean | Promise<boolean>;
  readonly marked: Map<HTMLElement, string | null>;
  readonly dispose: () => void;
  visits: number;
}
const admissions = new WeakMap<Window, Admission>();
interface SelectFilter {
  readonly admission: Admission;
  readonly releaseStyle: () => void;
  invalid: boolean;
}
const selectFilters = new WeakMap<Window, SelectFilter>();
const filterCurrent = (window: Window, filter: SelectFilter) =>
  !filter.invalid && filter.admission.current() && selectFilters.get(window) === filter;
const ATTRIBUTE = 'data-zv-text-excluded';
let nextAdmission = 0;

function restoreAttribute(element: HTMLElement, previous: string | null, id: string): void {
  if (isDeadObject(element) || element.getAttribute(ATTRIBUTE) !== id) return;
  if (previous === null) element.removeAttribute(ATTRIBUTE);
  else element.setAttribute(ATTRIBUTE, previous);
}

/** Mark current layout without changing native selection until an admitted gesture starts. */
export function leaseReaderTextAdmission(
  window: Window,
  accepts: Admission['accepts'],
  current: () => boolean,
  validate: Admission['validate'] = () => true,
  ready: ReaderTextAdmission['ready'] = (location) =>
    (location.pageIndex !== null && location.rect !== null) || !!location.sourceBlockId,
): () => void {
  admissions.get(window)?.dispose();
  const document = window.document;
  const marked = new Map<HTMLElement, string | null>();
  let disposed = false;
  const id = String(++nextAdmission);
  const admission: Admission = {
    id,
    document,
    accepts,
    ready,
    validate,
    marked,
    visits: 0,
    current: () =>
      !disposed && !isDeadObject(window) && current() && !disposed && window.document === document,
    dispose: () => {
      if (disposed) return;
      disposed = true;
      if (admissions.get(window) === admission) admissions.delete(window);
      const failure = new CleanupFailure();
      const filter = selectFilters.get(window);
      if (filter?.admission === admission) failure.run(filter.releaseStyle);
      for (const [element, previous] of marked)
        failure.run(() => restoreAttribute(element, previous, id));
      marked.clear();
      failure.rethrow();
    },
  };
  admissions.set(window, admission);
  return admission.dispose;
}

/** Capture a single layout publication; it cannot become current again after replacement. */
export function captureReaderTextAdmission(window: Window): ReaderTextAdmission | null {
  const admission = admissions.get(window);
  if (!admission?.current()) return null;
  return {
    accepts: admission.accepts,
    ready: admission.ready,
    current: () => admission.current() && admission.validate() === true && admission.current(),
  };
}

/** The document owns this rule only while an admitted mouse or Neo Select gesture is active. */
export function activateReaderTextFilter(window: Window): () => void {
  const document = window.document;
  const style = document.createElement('style');
  style.setAttribute('data-zv-body-filter', '');
  style.textContent =
    ':is(.textLayer, #sdt-content) [data-zv-text-excluded] { user-select:none !important; }';
  document.documentElement.appendChild(style);
  return () => {
    if (!isDeadObject(style)) style.remove();
  };
}

/** Latch Neo Select intent at its anchor. Warming a page never takes over an existing selection. */
export function beginReaderTextSelection(window: Window, anchor: Text): (() => void) | null {
  const admission = admissions.get(window);
  const previous = selectFilters.get(window);
  if (
    !admission?.current() ||
    admission.validate() !== true ||
    textExcluded(window, admission, anchor) !== false ||
    !admission.current()
  )
    return null;
  const releaseStyle = activateReaderTextFilter(window);
  if (
    admissions.get(window) !== admission ||
    selectFilters.get(window) !== previous ||
    window.document !== admission.document
  ) {
    releaseStyle();
    return null;
  }
  const filter = { admission, releaseStyle, invalid: false };
  selectFilters.set(window, filter);
  return () => {
    if (selectFilters.get(window) === filter) selectFilters.delete(window);
    releaseStyle();
  };
}

/** Recheck source ownership before copying or saving a filtered snapshot; never accept a replacement lease. */
export async function validateReaderSelection(window: Window): Promise<boolean> {
  const filter = selectFilters.get(window);
  if (!filter) return true;
  const { admission } = filter;
  const invalidate = (): false => {
    filter.invalid = true;
    filter.releaseStyle();
    return false;
  };
  if (!filterCurrent(window, filter)) return invalidate();
  const selection = window.getSelection();
  const unchanged = selection && captureReaderSelection(window, selection);
  let valid = false;
  try {
    valid = await admission.validate();
  } catch {
    // Missing or changed source geometry cannot authorize a filtered write.
  }
  if (!valid || !filterCurrent(window, filter)) return invalidate();
  return unchanged?.() ?? false;
}

/** Keep a stale filtered intent distinguishable from a gesture that started unfiltered. */
export function readerSelectionIsFiltered(window: Window): boolean {
  return selectFilters.has(window);
}

/** Read PDF source coordinates or the native SDT block identity without exposing private view objects. */
function sourceLocation(window: Window, text: Text, bounds?: DOMRect): ReaderTextSourceLocation {
  if (readerReadingMode(window))
    return { pageIndex: null, rect: null, sourceBlockId: readingSourceBlockId(text) };
  const page = pdfTextPage(text);
  const pageIndex = pdfPageIndex(page);
  if (!page || !Number.isInteger(pageIndex) || pageIndex < 0)
    return { pageIndex: null, rect: null, sourceBlockId: null };
  const viewer = (window as NativePdfWindow).PDFViewerApplication?.pdfViewer;
  const viewport = pdfPageView(viewer, pageIndex)?.viewport;
  if (!viewport?.convertToPdfPoint) return { pageIndex: null, rect: null, sourceBlockId: null };
  if (!bounds) {
    const range = window.document.createRange();
    range.selectNodeContents(text);
    bounds = range.getBoundingClientRect();
  }
  const rect = pdfTextRect(bounds, page.getBoundingClientRect(), viewport);
  const rotation = Number.parseFloat(
    text.parentElement?.style?.getPropertyValue('--rotate') ?? '0',
  );
  return {
    pageIndex,
    rect,
    sourceBlockId: null,
    vertical: Number.isFinite(rotation) && Math.abs(rotation % 180) === 90,
  };
}

function textExcluded(window: Window, admission: Admission, text: Text, bounds?: DOMRect) {
  const location = sourceLocation(window, text, bounds);
  return admission.ready(location) ? !admission.accepts(location) : undefined;
}

function markReaderTextNode(
  window: Window,
  admission: Admission,
  text: Text,
  bounds?: DOMRect,
): boolean {
  const excluded = textExcluded(window, admission, text, bounds);
  if (!admission.current()) return false;
  const element = text.parentElement;
  if (element) {
    if (excluded) {
      if (!admission.marked.has(element)) {
        admission.marked.set(element, element.getAttribute(ATTRIBUTE));
        element.setAttribute(ATTRIBUTE, admission.id);
      }
    } else if (admission.marked.has(element)) {
      restoreAttribute(element, admission.marked.get(element) ?? null, admission.id);
      admission.marked.delete(element);
    }
  }
  if (++admission.visits % 128 === 0)
    for (const [element, previous] of admission.marked)
      if (isDeadObject(element) || !element.isConnected) {
        restoreAttribute(element, previous, admission.id);
        admission.marked.delete(element);
      }
  return !excluded;
}

/** Mark the current text layer; only an admitted Neo Select gesture hides nodes from motions. */
export function readerTextNodeAllowed(window: Window, text: Text, bounds?: DOMRect): boolean {
  const admission = admissions.get(window);
  if (!admission?.current()) return true;
  const allowed = markReaderTextNode(window, admission, text, bounds);
  const filter = selectFilters.get(window);
  return allowed || filter?.admission !== admission || !filterCurrent(window, filter);
}

/** Walk only selected text, including partial nodes and element-boundary endpoints. */
export function* readerRangeTextNodes(range: Range, document: Document): IterableIterator<Text> {
  const root = range.commonAncestorContainer;
  if (root.nodeType === 3) {
    yield root as Text;
    return;
  }
  const walker = document.createTreeWalker(root, 4);
  walker.currentNode = range.startContainer;
  let node = range.startContainer.nodeType === 3 ? range.startContainer : walker.nextNode();
  for (; node; node = walker.nextNode()) {
    if (range.comparePoint(node, 0) > 0) return;
    if (range.intersectsNode(node)) yield node as Text;
  }
}

/** Fence derived geometry against a replacement body-selection gesture. */
export function captureReaderSelectionFilter(window: Window): () => boolean {
  const filter = selectFilters.get(window);
  return () => (filter ? filterCurrent(window, filter) : !selectFilters.has(window));
}

/** Split at excluded source text: DOM Range itself still contains user-select:none descendants in Gecko. */
export function readerSelectedTextRanges(window: Window, selection: Selection): readonly Range[] {
  const result: Range[] = [];
  const filter = selectFilters.get(window);
  const separatePages = filter && !readerReadingMode(window);
  if (filter && !filterCurrent(window, filter)) return result;
  for (let i = 0; i < selection.rangeCount; i++) {
    const selected = selection.getRangeAt(i);
    if (!filter) {
      result.push(selected);
      continue;
    }
    if (selected.commonAncestorContainer.nodeType === 3) {
      if (markReaderTextNode(window, filter.admission, selected.commonAncestorContainer as Text))
        result.push(selected);
      continue;
    }
    let run: Range | null = null;
    let page: Element | null | undefined;
    for (const node of readerRangeTextNodes(selected, window.document)) {
      const start = node === selected.startContainer ? selected.startOffset : 0;
      const end = node === selected.endContainer ? selected.endOffset : node.length;
      if (admissions.get(window) !== filter.admission) return [];
      if (separatePages) {
        const nextPage = pdfTextPage(node);
        if (nextPage !== page) run = null;
        page = nextPage;
      }
      if (!markReaderTextNode(window, filter.admission, node)) {
        run = null;
        continue;
      }
      if (end <= start) continue;
      if (!run) {
        run = window.document.createRange();
        run.setStart(node, start);
        result.push(run);
      }
      run.setEnd(node, end);
    }
  }
  return !filter || filterCurrent(window, filter) ? result : [];
}

/** Preserve text-layer line boundaries without reserializing the unfiltered Gecko Selection. */
export function readerTextRangeText(range: Range): string {
  if (range.startContainer === range.endContainer) return range.toString();
  const document = range.startContainer.ownerDocument;
  if (!document) return range.toString();
  let previousBlock: Element | null | undefined;
  const parts: string[] = [];
  for (const text of readerRangeTextNodes(range, document)) {
    const parent = text.parentElement;
    const block = parent?.closest('p,li,td,th,pre,figcaption,h1,h2,h3,h4,h5,h6,.textLayer');
    if (
      parts.length &&
      (block !== previousBlock || parent?.previousElementSibling?.localName === 'br')
    )
      parts.push('\n');
    parts.push(
      text.data.slice(
        text === range.startContainer ? range.startOffset : 0,
        text === range.endContainer ? range.endOffset : text.length,
      ),
    );
    previousBlock = block;
  }
  return parts.join('');
}

export function readerSelectionText(window: Window, selection: Selection): string {
  const filter = selectFilters.get(window);
  if (!filter) return selection.toString();
  const text = readerSelectedTextRanges(window, selection).map(readerTextRangeText).join(' ');
  return filterCurrent(window, filter) ? text : '';
}
