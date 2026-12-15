import { visiblePdfInk } from '../../toolkit/reader';
import type { OverlayViewport } from '../../ui/reader-overlay';
import { clipHintRect, hintLeader, layoutLinkHints } from './link-hint-layout';

type Rect = readonly number[];

export interface FollowBadge {
  readonly element: HTMLElement;
  readonly leader: HTMLElement;
  fragments: Rect[];
  marks: HTMLElement[];
}

const BADGE =
  'z-index:99999;box-sizing:border-box;white-space:nowrap;pointer-events:none;user-select:none;background:var(--neo-accent,Highlight);color:var(--neo-on-accent,HighlightText);border-radius:var(--neo-radius-small,3px);padding:1px 3px;font:700 11px/13px var(--neo-font-mono,monospace);';
const LEADER =
  'position:absolute;height:1px;background:var(--neo-accent);transform-origin:0 50%;pointer-events:none;';
const MARK =
  'position:fixed;border-radius:2px;background:color-mix(in srgb,var(--neo-accent,Highlight) 20%,transparent);pointer-events:none;';
const REGION =
  'position:fixed;box-sizing:border-box;border:1px solid color-mix(in srgb,var(--neo-accent,Highlight) 65%,transparent);border-radius:3px;pointer-events:none;';

export function createFollowRegion(root: HTMLElement, key: string): FollowBadge {
  const element = root.ownerDocument.createElement('span');
  element.dataset.neoHintRegion = key;
  element.textContent = key;
  root.appendChild(element);
  return setupFollowBadge(root.ownerDocument, element);
}

export function setupFollowBadge(document: Document, badge: HTMLElement): FollowBadge {
  const leader = document.createElement('span');
  leader.dataset.neoLeader = '1';
  leader.style.cssText = LEADER;
  badge.style.cssText = `position:fixed;${BADGE}`;
  badge.appendChild(leader);
  return { element: badge, leader, fragments: [], marks: [] };
}

function paintFragments(document: Document, badge: FollowBadge): void {
  const { element, fragments, marks } = badge;
  for (let index = 0; index < fragments.length; index++) {
    const [left, top, right, bottom] = fragments[index]!;
    const region = !!element.dataset.neoHintRegion;
    let mark = marks[index];
    if (!mark) {
      mark = document.createElement('span');
      mark.dataset.neoLinkFragment = '1';
      mark.style.cssText = region ? REGION : MARK;
      element.appendChild(mark);
      marks.push(mark);
    }
    mark.style.left = `${left}px`;
    mark.style.top = `${top}px`;
    mark.style.height = `${bottom! - top!}px`;
    mark.style.width = `${right! - left!}px`;
    mark.hidden = false;
  }
  for (let index = fragments.length; index < marks.length; index++) marks[index]!.hidden = true;
}
export function repaintFollowLabels(
  root: HTMLElement,
  prompt: HTMLElement | undefined,
  window: Window,
  size: OverlayViewport,
  badges: readonly FollowBadge[],
  current: () => boolean,
): void {
  for (const { element } of badges) {
    element.hidden = false;
    element.style.position = 'fixed';
  }
  const { width, height } = size;
  const { width: w, height: h } = badges[0]!.element.getBoundingClientRect();
  const obstacle = prompt?.getBoundingClientRect();
  const targets = badges.map(({ fragments }) => fragments[0]!);
  let extraFragments: Rect[] | undefined;
  for (const { fragments } of badges) {
    for (let i = 1; i < fragments.length; i++) (extraFragments ??= []).push(fragments[i]!);
  }
  const slots = layoutLinkHints(
    targets,
    visiblePdfInk(window),
    width,
    height,
    Math.ceil(w),
    Math.ceil(h),
    obstacle && [obstacle.left, obstacle.top, obstacle.right, obstacle.bottom],
    extraFragments,
  );
  if (!current()) return;
  // The theme manager attaches its palette to root.style. Never replace cssText here.
  root.style.display = slots ? 'contents' : 'grid';
  root.style.position = slots ? '' : 'fixed';
  root.style.inset = slots ? '' : '0';
  root.style.zIndex = slots ? '' : '99999';
  root.style.overflow = slots ? '' : 'auto';
  root.style.gap = slots ? '' : '2px';
  root.style.alignContent = slots ? '' : 'start';
  root.style.gridTemplateColumns = slots
    ? ''
    : `repeat(auto-fill,minmax(min(${Math.ceil(w)}px,100%),1fr))`;
  root.style.background = slots ? '' : 'var(--neo-surface,Canvas)';
  if (prompt) {
    prompt.style.position = slots ? 'fixed' : 'sticky';
    prompt.style.gridColumn = slots ? '' : '1/-1';
    prompt.style.order = slots ? '' : '-1';
  }
  for (const [index, badge] of badges.entries()) {
    const { element, leader, marks } = badge;
    const slot = slots?.[index];
    element.style.position = slot ? 'fixed' : 'relative';
    element.style.display = slot ? '' : 'block';
    element.dataset.neoTarget = JSON.stringify(badge.fragments[0]);
    if (!slot) {
      element.style.left = '';
      element.style.top = '';
      leader.hidden = true;
      for (const mark of marks) mark.hidden = true;
      continue;
    }
    const [left, top] = slot;
    element.style.left = `${left}px`;
    element.style.top = `${top}px`;
    paintFragments(window.document, badge);
    const [x1, y1, x2, y2] = hintLeader(slot, badge.fragments[0]!);
    const distance = Math.hypot(x2 - x1, y2 - y1);
    leader.hidden = distance < 1;
    leader.style.left = `${x1 - left!}px`;
    leader.style.top = `${y1 - top! - 0.5}px`;
    leader.style.width = `${distance}px`;
    leader.style.transform = `rotate(${Math.atan2(y2 - y1, x2 - x1)}rad)`;
  }
}

export function updateHintFragments(
  badge: FollowBadge,
  raw: readonly Rect[],
  { width, height }: OverlayViewport,
): boolean {
  const fragments: Rect[] = [];
  for (const rect of raw) {
    const visible = clipHintRect(rect, width, height);
    if (visible) fragments.push(visible);
  }
  if (
    fragments.length === badge.fragments.length &&
    fragments.every((r, index) => r.every((coord, edge) => coord === badge.fragments[index]![edge]))
  )
    return false;
  badge.fragments = fragments;
  return true;
}
