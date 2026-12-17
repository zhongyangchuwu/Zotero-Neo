import { documentRect, type DocumentRect } from '../../../packages/pdf-figures/src/contracts.js';
import { cloneInto } from '../../platform/cross-compartment';
import { readerWindow } from './host';
import { visibleElement, visibleWindow } from './visibility';
import { readerPresentationView, readerReadingMode } from './presentation';
import type { ReaderRuntime, ReaderViewRuntime } from './contracts';
import type {
  NativeReaderAnnotationRuntime,
  NativeReaderRuntime,
  NativeReaderViewRuntime,
  NativePdfWindow,
} from './private-types';

interface ReaderVisibleAnnotation {
  readonly key: string;
  readonly text: string;
  readonly comment: string;
  /** First visible anchor fragment, in this view's client coordinates. */
  readonly rect: readonly number[];
  readonly currentRect: () => readonly number[] | null;
}

type AnnotationPosition = NonNullable<NativeReaderAnnotationRuntime['position']>;
type AnchoredAnnotation = NativeReaderAnnotationRuntime & {
  readonly position: AnnotationPosition & {
    readonly pageIndex: number;
    readonly rects: readonly (readonly number[])[];
  };
};

function intersect(
  [l, t, r, b]: DocumentRect,
  [left, top, right, bottom]: DocumentRect,
): DocumentRect | null {
  const x = Math.max(l, left);
  const y = Math.max(t, top);
  const endX = Math.min(r, right);
  const endY = Math.min(b, bottom);
  return endX > x && endY > y ? [x, y, endX, endY] : null;
}

function elementRect(element: Element): DocumentRect | null {
  const { left, top, right, bottom } = element.getBoundingClientRect();
  return documentRect([left, top, right, bottom]);
}

function supportedPosition(
  annotation: NativeReaderAnnotationRuntime,
): annotation is AnchoredAnnotation {
  if (!['highlight', 'underline', 'note', 'image', 'text'].includes(annotation.type ?? ''))
    return false;
  const position = annotation.position;
  const pageIndex = position?.pageIndex;
  if (
    !position ||
    typeof pageIndex !== 'number' ||
    !Number.isInteger(pageIndex) ||
    pageIndex < 0 ||
    !Array.isArray(position.rects) ||
    !position.rects.length ||
    !position.rects.every(documentRect) ||
    (position.nextPageRects !== undefined &&
      (!Array.isArray(position.nextPageRects) ||
        !position.nextPageRects.length ||
        !position.nextPageRects.every(documentRect)))
  )
    return false;
  // Native free-text rotation requires a rotated polygon, not its unrotated rect.
  return annotation.type !== 'text' || !position.rotation;
}

/** Share only discovery's layout reads; each confirmation obtains fresh viewport and page clips. */
function annotationGeometry(view: NativeReaderViewRuntime, window: Window, owner: Window) {
  if (!visibleWindow(window)) return null;
  const viewport: DocumentRect = [0, 0, window.innerWidth, window.innerHeight];
  if (readerReadingMode(window)) {
    return ({ position, type }: AnchoredAnnotation): DocumentRect | null => {
      if (type !== 'highlight' && type !== 'underline' && type !== 'note') return null;
      const rects = view.toDisplayedRange?.(cloneInto(position, owner))?.getClientRects();
      if (!rects) return null;
      for (let index = 0; index < rects.length; index++) {
        const { left, top, right, bottom } = rects[index]!;
        const rect = documentRect([left, top, right, bottom]);
        const visible = rect && intersect(rect, viewport);
        if (visible) return visible;
      }
      return null;
    };
  }
  if (typeof view.getClientRectForPopup !== 'function') return null;
  const viewer = (window as NativePdfWindow).PDFViewerApplication?.pdfViewer;
  const container = viewer?.container;
  if (!container || !visibleElement(window, container)) return null;
  const bounds = elementRect(container);
  const visible =
    bounds &&
    intersect(bounds, [
      0,
      0,
      viewport[2] || window.document.documentElement.clientWidth,
      viewport[3] || window.document.documentElement.clientHeight,
    ]);
  if (!visible) return null;
  const clips = new Map<number, DocumentRect | null>();
  function pageClip(index: number): DocumentRect | null {
    // Zotero 10's rendered-page wrappers expose private indexes, not PDF.js identity.
    if (!view._pages?.some((rendered) => rendered._pageIndex === index)) return null;
    const div = (viewer?._pages?.[index] ?? viewer?.getPageView?.(index))?.div;
    const rect = div && visibleElement(window, div) && elementRect(div);
    return rect ? intersect(visible!, rect) : null;
  }
  return ({ position }: AnchoredAnnotation): DocumentRect | null => {
    for (let offset = 0; offset < 2; offset++) {
      const rects = offset ? position.nextPageRects : position.rects;
      if (!rects) continue;
      const pageIndex = position.pageIndex + offset;
      if (!clips.has(pageIndex)) clips.set(pageIndex, pageClip(pageIndex));
      const clip = clips.get(pageIndex);
      if (!clip) continue;
      for (const rect of rects) {
        // Only individual fragments count; a union can cross an entirely empty viewport.
        const client = documentRect(
          view.getClientRectForPopup!(cloneInto({ pageIndex, rects: [[...rect]] }, owner)),
        );
        const fragment = client && intersect(client, clip);
        if (fragment) return fragment;
      }
    }
    return null;
  };
}

/**
 * Snapshots native saved/current annotation fields, never popup/editor drafts or item inventory.
 * Reading this API does not select/edit annotations, navigate, or load pages.
 * Unsupported geometry (including ink and rotated free text) is deliberately omitted.
 */
export function readerVisibleAnnotations(
  readerHandle: ReaderRuntime,
  viewHandle: ReaderViewRuntime,
  window: Window,
): readonly ReaderVisibleAnnotation[] {
  const reader = readerHandle as NativeReaderRuntime;
  const view = viewHandle as NativeReaderViewRuntime;
  try {
    const internal = reader._internalReader;
    const ownerWindow = readerWindow(readerHandle);
    if (!internal || !ownerWindow) return [];
    const primary = readerPresentationView(reader, true) === view;
    if (!primary && readerPresentationView(reader, false) !== view) return [];
    const document = window.document;
    const state = internal._state;
    const annotations = view._annotations;
    if (!Array.isArray(state?.annotations) || !Array.isArray(annotations) || !annotations.length)
      return [];
    const filter = state.filter;
    const filterSnapshot = JSON.stringify(filter);
    let retired = false;
    const ownsView = () => {
      if (retired) return false;
      const current = internal._state;
      retired = !(
        current &&
        reader._isTabClosed !== true &&
        reader._internalReader === internal &&
        readerWindow(readerHandle) === ownerWindow &&
        readerPresentationView(reader, primary) === view &&
        view._iframeWindow === window &&
        window.document === document &&
        current.showAnnotations !== false &&
        current.filter === filter &&
        JSON.stringify(current.filter) === filterSnapshot
      );
      return !retired;
    };
    if (!ownsView()) return [];
    const geometry = annotationGeometry(view, window, ownerWindow);
    if (!geometry) return [];
    // Native Reader filters the array, not its objects, before PDFView.setAnnotations.
    // Identity membership fences replacements/deletions without reading item inventory.
    const targets: ReaderVisibleAnnotation[] = [];
    const members = new Set(state.annotations);
    for (const annotation of annotations) {
      try {
        if (
          typeof annotation.id !== 'string' ||
          !annotation.id ||
          annotation._hidden ||
          !members.has(annotation) ||
          (annotation.text !== undefined && typeof annotation.text !== 'string') ||
          (annotation.comment !== undefined && typeof annotation.comment !== 'string')
        )
          continue;
        if (!supportedPosition(annotation)) continue;
        const rect = geometry(annotation);
        if (!rect) continue;
        const key = annotation.id;
        const text = annotation.text;
        const comment = annotation.comment;
        const type = annotation.type;
        const position = JSON.stringify(annotation.position);
        const currentRect = (): readonly number[] | null => {
          try {
            if (
              !ownsView() ||
              annotation._hidden ||
              !view._annotations?.includes(annotation) ||
              !internal._state?.annotations?.includes(annotation) ||
              annotation.id !== key ||
              annotation.type !== type ||
              annotation.text !== text ||
              annotation.comment !== comment ||
              JSON.stringify(annotation.position) !== position
            )
              return null;
            if (!supportedPosition(annotation)) return null;
            const rect = annotationGeometry(view, window, ownerWindow)?.(annotation);
            return rect && ownsView() ? rect : null;
          } catch {
            // A detached/dead host wrapper or unsupported native geometry is not a target.
            return null;
          }
        };
        targets.push({ key, text: text ?? '', comment: comment ?? '', rect, currentRect });
      } catch {
        // One malformed annotation must not hide other native visible anchors.
      }
    }
    return ownsView() ? targets : [];
  } catch {
    return [];
  }
}
