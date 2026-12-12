import { CleanupFailure } from '../../core/cleanup';
import { compositionOwnsKey } from '../../input/composition';
import { isDeadObject } from '../../platform/cross-compartment';
import { asElement, isEditableElement } from '../../platform/dom';
import { hintLabels } from '../../reader/hint-labels';
import type { PdfWindow } from '../../reader/types';
import { PDF_HINT_BADGE_STYLE, PDF_HINT_PROMPT_STYLE } from '../../ui/react/shells/reader';

export interface ReaderHintTarget<Value> {
  readonly value: Value;
  readonly rect: readonly number[];
  readonly caption?: string;
  /** Entries with the same group remain adjacent, but keep separate confirmation labels. */
  readonly group?: string;
  readonly currentRect: () => readonly number[] | null;
}

interface HintBadge<Value> {
  readonly element: HTMLElement;
  readonly label: string;
  readonly target: ReaderHintTarget<Value>;
}
interface HintGroup<Value> {
  readonly window: PdfWindow;
  readonly root: HTMLElement;
  readonly badges: HintBadge<Value>[];
  prompt?: HTMLElement;
  untheme?: () => void;
  frame?: number;
  buffer: string;
}
interface HintBox {
  readonly left: number;
  readonly top: number;
  readonly width: number;
  readonly height: number;
}
interface TargetHintsHost<Value> {
  readonly attribute: 'zoteroNeoLinkHint' | 'zoteroNeoCopyHint';
  readonly isCurrent: (window: PdfWindow) => boolean;
  readonly themeRoot: (root: HTMLElement) => () => void;
  readonly choose: (window: PdfWindow, value: Value) => void;
  readonly failed?: (error: unknown) => void;
  readonly closed?: (reason: 'cancelled' | 'confirmed') => void;
}
const GAP = 3;

/** Owns transient labels and input, not candidate discovery or copy/follow policy. */
export class ReaderTargetHints<Value> {
  readonly #host: TargetHintsHost<Value>;
  #group?: HintGroup<Value>;

  constructor(host: TargetHintsHost<Value>) {
    this.#host = host;
  }
  get isOpen(): boolean {
    return !!this.#group?.badges.length;
  }
  ownsView(window: PdfWindow): boolean {
    return this.#group?.window === window;
  }

  open(window: PdfWindow, targets: readonly ReaderHintTarget<Value>[], prompt?: string): void {
    this.cancel();
    if (this.#group || !this.#host.isCurrent(window)) return;
    if (!targets.length) {
      this.#host.closed?.('cancelled');
      return;
    }
    const document = window.document;
    const body = document.body;
    if (!this.#host.isCurrent(window)) return;
    if (!body) throw new Error('PDF hint root unavailable');
    const root = document.createElement('div');
    root.className = 'neo-appearance neo-hints';
    // The fixed-position badges still use the PDF viewport, not a new containing block.
    root.style.display = 'contents';
    const group: HintGroup<Value> = { window, root, badges: [], buffer: '' };
    this.#group = group;
    const labels = hintLabels(targets.length);
    const geometry = new Map<HintBadge<Value>, readonly number[]>();
    for (const [index, target] of targets.entries()) {
      const element = document.createElement('span');
      element.dataset[this.#host.attribute] = '1';
      if (target.group) element.dataset.zoteroNeoHintGroup = target.group;
      const label = labels[index]!;
      element.textContent = target.caption ? `${label} ${target.caption}` : label;
      element.style.cssText = PDF_HINT_BADGE_STYLE;
      const badge = { element, label, target };
      group.badges.push(badge);
      geometry.set(badge, target.rect);
      root.appendChild(element);
    }
    if (prompt) {
      const element = document.createElement('span');
      group.prompt = element;
      element.dataset.zoteroNeoHintPrompt = '1';
      element.textContent = prompt;
      element.style.cssText = PDF_HINT_PROMPT_STYLE;
      root.appendChild(element);
    }
    if (!this.#current(group)) return;
    try {
      body.appendChild(root);
    } finally {
      if (this.#group !== group && !isDeadObject(root)) root.remove();
    }
    if (!this.#current(group)) return;
    const untheme = this.#host.themeRoot(root);
    if (this.#group !== group) {
      untheme();
      return;
    }
    group.untheme = untheme;
    this.#layout(group, geometry);
  }

  handleKey(event: KeyboardEvent, window: PdfWindow): boolean {
    const group = this.#group;
    if (
      !group ||
      group.window !== window ||
      isDeadObject(window) ||
      !this.#host.isCurrent(window) ||
      isEditableElement(asElement(event.target))
    ) {
      this.cancel();
      return false;
    }
    if (compositionOwnsKey(event, false)) return true;
    event.preventDefault();
    event.stopImmediatePropagation();
    if (event.key === 'Escape') {
      this.cancel();
      window.focus();
      return true;
    }
    if (event.key === 'Backspace') {
      group.buffer = group.buffer.slice(0, -1);
      this.#refresh(group);
      return true;
    }
    if (
      event.repeat ||
      event.ctrlKey ||
      event.metaKey ||
      event.altKey ||
      !/^[a-z]$/i.test(event.key)
    )
      return true;
    this.#refresh(group);
    if (group !== this.#group) return true;
    const next = `${group.buffer}${event.key.toUpperCase()}`;
    // Labels have fixed width. A second visible match always means more input is needed.
    let match: HintBadge<Value> | undefined;
    for (const badge of group.badges) {
      if (badge.element.hidden || !badge.label.startsWith(next)) continue;
      if (match) {
        group.buffer = next;
        this.#refresh(group);
        return true;
      }
      match = badge;
    }
    if (match) {
      this.cancel('confirmed');
      if (!this.#group) this.#host.choose(window, match.target.value);
    } else if (group.buffer) {
      group.buffer = '';
      this.#refresh(group);
    }
    return true;
  }

  onViewportChange(window: PdfWindow): void {
    const group = this.#group;
    if (!group || group.window !== window || isDeadObject(window) || !this.#current(group)) return;
    if (group.frame !== undefined) return;
    const frame = window.requestAnimationFrame(() => {
      if (this.#group !== group || isDeadObject(window)) return;
      group.frame = undefined;
      this.#refresh(group);
    });
    if (this.#group === group) {
      group.frame = frame;
      this.#current(group);
    } else if (!isDeadObject(window)) window.cancelAnimationFrame(frame);
  }

  /** Retires all owners before attempting every live DOM/frame cleanup. */
  cancel(reason: 'cancelled' | 'confirmed' = 'cancelled'): void {
    const group = this.#group;
    if (!group) return;
    this.#group = undefined;
    const { window, frame, root, untheme } = group;
    const failure = new CleanupFailure();
    failure.run(() => this.#host.closed?.(reason));
    if (frame !== undefined && !isDeadObject(window))
      failure.run(() => window.cancelAnimationFrame(frame));
    if (untheme) failure.run(untheme);
    if (!isDeadObject(root)) failure.run(() => root.remove());
    failure.rethrow();
  }

  /** A native geometry read can synchronously open a successor on the same window. */
  #current(group: HintGroup<Value>): boolean {
    if (this.#group !== group) return false;
    if (this.#host.isCurrent(group.window)) return this.#group === group;
    if (this.#group === group) this.cancel();
    return false;
  }

  #refresh(group: HintGroup<Value>): void {
    const { window, badges } = group;
    try {
      if (!this.#current(group)) return;
      const width = window.innerWidth || window.document.documentElement.clientWidth;
      const height = window.innerHeight || window.document.documentElement.clientHeight;
      const geometry = new Map<HintBadge<Value>, readonly number[]>();
      const resolved = new Map<ReaderHintTarget<Value>['currentRect'], readonly number[] | null>();
      for (const badge of badges) {
        if (this.#group !== group) return;
        const getter = badge.target.currentRect;
        if (!resolved.has(getter)) {
          const rect = getter();
          if (!this.#current(group)) return;
          resolved.set(getter, rect);
        }
        const rect = resolved.get(getter);
        const visible =
          !!rect && rect[2]! > 0 && rect[3]! > 0 && rect[0]! < width && rect[1]! < height;
        badge.element.hidden = !visible || !badge.label.startsWith(group.buffer);
        if (visible && rect) geometry.set(badge, rect);
      }
      this.#layout(group, geometry);
    } catch (error) {
      if (this.#group !== group) throw error;
      const active = this.#host.isCurrent(window);
      const failure = new CleanupFailure();
      failure.run(() => this.cancel());
      if (active) failure.run(() => this.#host.failed?.(error));
      failure.rethrow();
    }
  }

  /** Measures rendered labels, keeps related roles together and shifts colliding groups vertically. */
  #layout(
    active: HintGroup<Value>,
    geometry: ReadonlyMap<HintBadge<Value>, readonly number[]>,
  ): void {
    if (!this.#current(active)) return;
    const { window, badges, prompt } = active;
    const groups = new Map<
      string | HintBadge<Value>,
      { rect: readonly number[]; badges: HintBadge<Value>[] }
    >();
    for (const badge of badges) {
      const rect = geometry.get(badge);
      if (!rect || badge.element.hidden) continue;
      const key = badge.target.group ?? badge;
      const group = groups.get(key);
      if (group) group.badges.push(badge);
      else groups.set(key, { rect, badges: [badge] });
    }
    const width = window.innerWidth || window.document.documentElement.clientWidth;
    const height = window.innerHeight || window.document.documentElement.clientHeight;
    const placed: HintBox[] = [];
    if (prompt) {
      const rect = prompt.getBoundingClientRect();
      placed.push({ left: rect.left, top: rect.top, width: rect.width, height: rect.height });
    }
    for (const { rect, badges: groupBadges } of groups.values()) {
      const sizes = groupBadges.map((badge) => badge.element.getBoundingClientRect());
      const groupWidth =
        sizes.reduce((sum, size) => sum + size.width, 0) + GAP * (sizes.length - 1);
      const groupHeight = Math.max(...sizes.map((size) => size.height));
      const box = placeHintGroup(
        rect[0]!,
        rect[1]! - groupHeight - 2,
        groupWidth,
        groupHeight,
        width,
        height,
        placed,
      );
      if (!box) throw new Error('Hint labels do not fit in this view');
      if (!this.#current(active)) return;
      const { left, top } = box;
      let x = left;
      groupBadges.forEach((badge, index) => {
        badge.element.style.left = `${x}px`;
        badge.element.style.top = `${top}px`;
        x += sizes[index]!.width + GAP;
      });
      placed.push(box);
    }
  }
}

/** Prefer the source's column, then nearby free columns; never clamp onto an occupied slot. */
function placeHintGroup(
  anchorLeft: number,
  anchorTop: number,
  width: number,
  height: number,
  viewportWidth: number,
  viewportHeight: number,
  placed: readonly HintBox[],
): HintBox | null {
  if (
    ![width, height, viewportWidth, viewportHeight].every(Number.isFinite) ||
    width <= 0 ||
    height <= 0 ||
    width > viewportWidth ||
    height > viewportHeight
  )
    return null;
  const preferredLeft = Math.max(0, Math.min(anchorLeft, viewportWidth - width));
  const preferredTop = Math.max(0, Math.min(anchorTop, viewportHeight - height));
  const columns = new Set([preferredLeft, 0, viewportWidth - width]);
  for (const box of placed) {
    columns.add(box.left + box.width + GAP);
    columns.add(box.left - width - GAP);
  }
  const candidates = [...columns]
    .filter((left) => left >= 0 && left + width <= viewportWidth)
    .sort((left, right) => Math.abs(left - preferredLeft) - Math.abs(right - preferredLeft));
  const ordered = [...placed].sort((left, right) => left.top - right.top);
  for (const left of candidates) {
    let start = 0;
    let bestTop: number | null = null;
    let bestDistance = Infinity;
    const consider = (end: number): void => {
      if (end - start < height) return;
      const top = Math.max(start, Math.min(preferredTop, end - height));
      const distance = Math.abs(top - preferredTop);
      if (distance < bestDistance) {
        bestTop = top;
        bestDistance = distance;
      }
    };
    for (const obstacle of ordered) {
      if (left >= obstacle.left + obstacle.width + GAP || left + width + GAP <= obstacle.left)
        continue;
      consider(Math.min(viewportHeight, obstacle.top - GAP));
      start = Math.max(start, Math.min(viewportHeight, obstacle.top + obstacle.height + GAP));
    }
    consider(viewportHeight);
    if (bestTop !== null) return { left, top: bestTop, width, height };
  }
  return null;
}
