import { CleanupFailure, CleanupScope } from '../../core/cleanup';
import { cloneInto, isDeadObject } from '../../platform/cross-compartment';
import {
  eventElement,
  linkCursor,
  nearPress,
  textLinkHit,
  textLinkRanges,
  type ClientPoint,
  type TextLinkRange,
} from '../text-link-hit';
import { createCommentLinkUnderlines } from './comment-link-underlines';
import type { SafeURI } from '../uri';
import type { ReaderRuntime } from './contracts';
import { readerIsClosed, readerWindow } from './host';
import type { NativeReaderRuntime } from './private-types';

const COMMENT = ':is(#annotations .annotation, .annotation-popup) .comment';
const CONTENT = `${COMMENT} .editor.read-only .content[role="textbox"][aria-readonly="true"][contenteditable="false"]`;
const EDITABLE = 'input,textarea,[contenteditable]:not([contenteditable="false" i])';
const HIGHLIGHT = 'zotero-neo-comment-link';
const STYLE = `
  :root {
    --zv-comment-link-blue: light-dark(
      color-mix(in srgb, var(--accent-blue, #4072e5) 84%, black),
      color-mix(in srgb, var(--accent-blue, #4072e5) 64%, white)
    );
  }
  @media (forced-colors: active) {
    :root { --zv-comment-link-blue: LinkText; }
  }
  ::highlight(${HIGHLIGHT}) { color: var(--zv-comment-link-blue); }
  [data-zv-comment-link-underlines] {
    position: fixed;
    inset: 0;
    width: 100%;
    height: 100%;
    z-index: 10;
    pointer-events: none;
    color: var(--zv-comment-link-blue);
  }
`;

// The project's DOM lib does not include the iterable declarations for these WebIDL collections.
interface CommentWindow extends Window {
  readonly MutationObserver: typeof MutationObserver;
  readonly ResizeObserver?: typeof ResizeObserver;
  readonly CSS?: { readonly highlights?: Map<string, Highlight> };
  readonly Highlight?: new () => Highlight & Pick<Set<AbstractRange>, 'add' | 'clear'>;
}

function commentContent(target: Element | null): Element | null {
  if (!target?.isConnected || target.closest(EDITABLE)) return null;
  const content = target.closest<HTMLElement>(CONTENT);
  return content?.isContentEditable ? null : content;
}

function hasComment(node: Node): boolean {
  const element = eventElement(node);
  return !!(element?.closest('.comment') || element?.querySelector('.comment'));
}

function touchesComment(record: MutationRecord): boolean {
  if (eventElement(record.target)?.closest('.comment')) return true;
  if (record.type === 'attributes') {
    // Losing the comment class can make the current element ineligible.
    return (
      hasComment(record.target) ||
      (record.attributeName === 'class' && !!record.oldValue?.split(/\s+/).includes('comment'))
    );
  }
  for (const nodes of [record.addedNodes, record.removedNodes]) {
    for (let index = 0; index < nodes.length; index++) {
      if (hasComment(nodes[index]!)) return true;
    }
  }
  return false;
}

/** Sidebar previews and both split popups live in the outer Reader UI document. */
export function installReaderCommentLinks(
  reader: ReaderRuntime,
  open: (uri: SafeURI) => boolean,
): () => void {
  if (isDeadObject(reader) || readerIsClosed(reader)) return () => {};
  const candidate = readerWindow(reader) as CommentWindow | undefined;
  if (!candidate || isDeadObject(candidate)) return () => {};
  const window = candidate;
  const { document } = window;
  const root = document.documentElement;
  const registry = window.CSS?.highlights;
  if (!document.head || !document.body || !root || !registry || !window.Highlight) return () => {};

  const scope = new CleanupScope();
  const highlight = new window.Highlight();
  const previous = registry.get(HIGHLIGHT);
  const underlines = createCommentLinkUnderlines(document);
  const internal = (reader as NativeReaderRuntime)._internalReader;
  const itemID = reader.itemID;
  const style = document.createElement('style');
  style.textContent = STYLE;
  const cursor = linkCursor(document, `${CONTENT}:hover, ${CONTENT} :hover`);
  scope.add(cursor.dispose);
  const ranges = new Map<Element, readonly TextLinkRange[]>();
  let press: { point: ClientPoint; content: Element; href: string } | null = null;
  let retired = false;
  let frame: number | null = null;
  let resize: ResizeObserver | undefined;
  let observer: MutationObserver | undefined;

  function ownsReader(): boolean {
    return (
      !isDeadObject(reader) &&
      !isDeadObject(window) &&
      !window.closed &&
      reader.itemID === itemID &&
      !readerIsClosed(reader) &&
      readerWindow(reader) === window &&
      (reader as NativeReaderRuntime)._internalReader === internal &&
      window.document === document
    );
  }

  const current = (): boolean => {
    if (retired || scope.disposed) return false;
    retired = !ownsReader() || registry.get(HIGHLIGHT) !== highlight;
    return !retired;
  };

  function schedulePaint(): void {
    if (frame !== null || !current()) return;
    frame = window.requestAnimationFrame(() => {
      frame = null;
      if (current()) underlines.paint(window, ranges);
    });
  }

  function rebuild(): void {
    reset();
    ranges.clear();
    highlight.clear();
    resize?.disconnect();
    const contents = document.querySelectorAll(CONTENT);
    for (let index = 0; index < contents.length; index++) {
      const content = contents[index]!;
      if (!commentContent(content)) continue;
      const links = textLinkRanges(content, 'comment');
      if (!links.length) continue;
      ranges.set(content, links);
      resize?.observe(content);
      for (const { range } of links) highlight.add(range);
    }
  }

  function update(records: readonly MutationRecord[]): void {
    if (records.some(touchesComment) && current()) {
      rebuild();
      schedulePaint();
    }
  }

  function hit(event: MouseEvent) {
    const content = commentContent(eventElement(event.target));
    const links = content && ranges.get(content);
    const uri = content && links && textLinkHit(content, event, links);
    return content && uri ? { content, uri } : null;
  }
  function primary(event: MouseEvent): boolean {
    return (
      event.isTrusted &&
      !event.defaultPrevented &&
      event.button === 0 &&
      !event.ctrlKey &&
      !event.metaKey &&
      !event.altKey &&
      !event.shiftKey
    );
  }

  function down(event: PointerEvent): void {
    press = null;
    if (
      !current() ||
      !event.isPrimary ||
      !primary(event) ||
      document.getSelection()?.isCollapsed === false
    )
      return;
    const link = hit(event);
    if (link) press = { point: event, content: link.content, href: link.uri.href };
  }

  function move(event: PointerEvent): void {
    if (!current() || !event.isPrimary) return;
    if (press && !nearPress(press.point, event)) press = null;
    cursor.show(event.buttons === 0 && !!hit(event));
  }

  function click(event: MouseEvent): void {
    if (!current()) return;
    // Flush native edits that happened after the press but before observer delivery.
    update(observer?.takeRecords() ?? []);
    const start = press;
    press = null;
    if (
      !start ||
      !primary(event) ||
      !event.cancelable ||
      event.detail !== 1 ||
      !nearPress(start.point, event) ||
      document.getSelection()?.isCollapsed === false
    )
      return;
    const link = hit(event);
    if (
      link?.content !== start.content ||
      link.uri.href !== start.href ||
      !current() ||
      !open(link.uri)
    )
      return;
    event.preventDefault();
    event.stopImmediatePropagation();
  }

  function reset(): void {
    press = null;
    cursor.show(false);
  }

  function layoutChanged(): void {
    reset();
    schedulePaint();
  }

  function dispose(failure = new CleanupFailure()): void {
    press = null;
    ranges.clear();
    scope.dispose(isDeadObject(window) ? undefined : failure);
    failure.rethrow();
  }

  try {
    scope.add(() => style.remove());
    document.head.append(style);
    scope.add(() => underlines.overlay.remove());
    document.body.append(underlines.overlay);
    if (window.ResizeObserver) {
      const observer = new window.ResizeObserver(schedulePaint);
      resize = observer;
      scope.add(() => observer.disconnect());
    }
    const mutations = new window.MutationObserver(update);
    observer = mutations;
    scope.add(() => mutations.disconnect());
    mutations.observe(
      root,
      cloneInto(
        {
          subtree: true,
          childList: true,
          characterData: true,
          attributes: true,
          attributeOldValue: true,
          attributeFilter: ['aria-readonly', 'class', 'contenteditable', 'id', 'role'],
        },
        window,
      ),
    );
    scope.add(() => {
      if (frame !== null && !isDeadObject(window)) window.cancelAnimationFrame(frame);
    });
    scope.add(() => {
      if (!isDeadObject(window) && registry.get(HIGHLIGHT) === highlight)
        registry.delete(HIGHLIGHT);
    });
    scope.addEventListener(window, 'pointerdown', down as EventListener, true);
    scope.addEventListener(window, 'pointermove', move as EventListener, true);
    scope.addEventListener(window, 'click', click as EventListener, true);
    scope.addEventListener(window, 'pointercancel', reset, true);
    scope.addEventListener(window, 'dragstart', reset, true);
    scope.addEventListener(window, 'scroll', layoutChanged, true);
    scope.addEventListener(window, 'resize', layoutChanged);
    scope.addEventListener(document, 'visibilitychange', schedulePaint);
    scope.addEventListener(window, 'blur', reset);
    scope.addEventListener(root, 'pointerleave', reset);
    rebuild();
    if (!ownsReader()) {
      dispose();
      return dispose;
    }
    if (registry.get(HIGHLIGHT) !== previous) throw new Error('Reader comment link owner changed');
    registry.set(HIGHLIGHT, highlight);
    schedulePaint();
  } catch (error) {
    const failure = new CleanupFailure();
    failure.record(error);
    failure.run(() => {
      if (!isDeadObject(window) && previous && registry.get(HIGHLIGHT) === highlight)
        registry.set(HIGHLIGHT, previous);
    });
    dispose(failure);
  }
  return dispose;
}
