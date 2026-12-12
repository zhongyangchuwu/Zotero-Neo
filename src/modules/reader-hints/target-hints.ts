import { CleanupFailure } from '../../core/cleanup';
import { reportDiagnosticError, type Logger } from '../../core/logging';
import { compositionOwnsKey } from '../../input/composition';
import { isDeadObject } from '../../platform/cross-compartment';
import { asElement, isEditableElement } from '../../platform/dom';
import { hintLabels } from '../../reader/hint-labels';
import type { PdfWindow, ReaderViewRuntime } from '../../reader/types';
import {
  readerPositionClientRect,
  type ReaderLinkPosition,
  type ReaderTimer,
} from '../../toolkit/reader';
import {
  PDF_HINT_BADGE_STYLE,
  PDF_HINT_PROMPT_STYLE,
  PDF_LINK_CUE_STYLE,
} from '../../ui/react/shells/reader';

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
type HintKind = 'copy' | 'follow';
type Layer = HintKind | 'cue';
type HintRect = readonly number[];

export interface HintSource {
  readonly window: PdfWindow;
  readonly document: Document;
  readonly view: ReaderViewRuntime;
}

interface HintEntry<Value> {
  readonly window: PdfWindow;
  source?: HintSource;
  overlay?: {
    readonly root: HTMLElement;
    readonly refresh: () => void;
    untheme?: () => void;
    frame?: { id?: number };
    timer?: ReaderTimer;
  };
  labels?: {
    readonly badges: HintBadge<Value>[];
    readonly prompt: HTMLElement | undefined;
    buffer: string;
  };
}
interface HintBox {
  readonly left: number;
  readonly top: number;
  readonly width: number;
  readonly height: number;
}
interface TargetHintsHost<Value> extends Logger {
  readonly isCurrent: () => boolean;
  readonly viewForWindow: (window: PdfWindow) => ReaderViewRuntime | null;
  readonly themeRoot: (root: HTMLElement) => () => void;
  readonly text: (key: string) => string;
  readonly showStatus: (message: string, duration: number) => void;
  readonly choose: (value: Value, source: HintSource, current: () => boolean) => void;
}
const GAP = 3;

/** One owner for label interactions and destination cues, each leased to an exact PDF document. */
export class ReaderTargetHints<Value> {
  readonly #host: TargetHintsHost<Value>;
  readonly #entries: Record<Layer, HintEntry<Value> | undefined> = {
    copy: undefined,
    follow: undefined,
    cue: undefined,
  };

  constructor(host: TargetHintsHost<Value>) {
    this.#host = host;
  }

  hasHints(kind: HintKind): boolean {
    return this.#host.isCurrent() && !!this.#entries[kind]?.labels;
  }

  ownsView(window: PdfWindow): boolean {
    const { copy, follow } = this.#entries;
    return (
      this.#host.isCurrent() &&
      ((copy?.window === window && !!copy.labels) || (follow?.window === window && !!follow.labels))
    );
  }

  open(
    kind: HintKind,
    window: PdfWindow,
    discover: (view: ReaderViewRuntime) => readonly ReaderHintTarget<Value>[],
  ): void {
    if (!this.#host.isCurrent()) return;
    const previous = this.#entries[kind];
    const entry: HintEntry<Value> = { window };
    this.#entries[kind] = entry;
    try {
      if (previous) this.#detach(previous);
    } catch (error) {
      this.#retire(kind, entry);
      throw error;
    }
    if (this.#entries[kind] !== entry || !this.#host.isCurrent()) {
      this.#retire(kind, entry);
      return;
    }
    try {
      if (isDeadObject(window) || window.closed) {
        this.#retire(kind, entry);
        return;
      }
      const document = window.document;
      const view = this.#host.viewForWindow(window);
      if (!view) throw new Error('active PDF view not found');
      entry.source = { window, document, view };
      if (!this.#current(kind, entry)) return;
      const targets = discover(view);
      if (!this.#current(kind, entry)) return;
      if (!targets.length) {
        this.#retire(kind, entry);
        this.#status(kind, 'Empty');
        return;
      }
      const root = document.createElement('div');
      // Keep fixed-position badges in the PDF viewport's containing block.
      root.style.display = 'contents';
      const labels = hintLabels(targets.length);
      const badges = targets.map((target, index) => {
        const element = document.createElement('span');
        element.dataset[kind === 'copy' ? 'zoteroNeoCopyHint' : 'zoteroNeoLinkHint'] = '1';
        if (target.group) element.dataset.zoteroNeoHintGroup = target.group;
        const label = labels[index]!;
        element.textContent = target.caption ? `${label} ${target.caption}` : label;
        element.style.cssText = PDF_HINT_BADGE_STYLE;
        root.appendChild(element);
        return { element, label, target };
      });
      const promptText = this.#host.text(`reader.hints.${kind}Prompt`);
      const prompt = promptText ? document.createElement('span') : undefined;
      if (prompt) {
        prompt.dataset.zoteroNeoHintPrompt = '1';
        prompt.textContent = promptText;
        prompt.style.cssText = PDF_HINT_PROMPT_STYLE;
        root.appendChild(prompt);
      }
      const group = { badges, prompt, buffer: '' };
      const refresh = () => this.#layout(kind, entry, group);
      if (!this.#mount(kind, entry, root, refresh)) return;
      this.#layout(kind, entry, group, true);
      if (this.#current(kind, entry)) entry.labels = group;
    } catch (error) {
      this.#recover(kind, entry, error, 'discovery');
    }
  }

  handleKey(event: KeyboardEvent, window: PdfWindow): boolean {
    const kind = this.#entries.follow?.labels ? 'follow' : 'copy';
    const entry = this.#entries[kind];
    const labels = entry?.labels;
    if (!entry || !labels) return false;
    if (entry.window !== window || !this.#current(kind, entry)) {
      this.#retire(kind, entry);
      return false;
    }
    const target = event.target as Node | null;
    if (target && isDeadObject(target)) return false;
    const from = target?.nodeType === 9 ? target : target?.ownerDocument;
    // Do not let an event queued on the previous document cancel or select the new labels.
    if (from && from !== entry.source?.document) return false;
    if (isEditableElement(asElement(event.target))) {
      this.#retire(kind, entry);
      return false;
    }
    if (compositionOwnsKey(event, false)) return true;
    event.preventDefault();
    event.stopImmediatePropagation();
    if (!this.#current(kind, entry)) return true;
    if (event.key === 'Escape') {
      try {
        this.#detach(entry);
        if (this.#current(kind, entry)) window.focus();
      } finally {
        this.#retire(kind, entry);
      }
      return true;
    }
    if (event.key === 'Backspace') {
      labels.buffer = labels.buffer.slice(0, -1);
      this.#refresh(kind, entry);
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
    this.#refresh(kind, entry);
    if (this.#entries[kind] !== entry) return true;
    const next = labels.buffer + event.key.toUpperCase();
    let match: HintBadge<Value> | undefined;
    for (const badge of labels.badges) {
      if (badge.element.hidden || !badge.label.startsWith(next)) continue;
      if (match) {
        labels.buffer = next;
        this.#refresh(kind, entry);
        return true;
      }
      match = badge;
    }
    if (match) {
      let dispatched = false;
      try {
        this.#detach(entry);
        if (this.#current(kind, entry)) {
          this.#host.choose(match.target.value, entry.source!, () => this.#live(kind, entry));
          dispatched = true;
        }
      } finally {
        if (kind === 'copy' || !dispatched) this.#retire(kind, entry);
      }
    } else if (labels.buffer) {
      labels.buffer = '';
      this.#refresh(kind, entry);
    }
    return true;
  }

  onViewportChange(window: PdfWindow): void {
    this.#schedule('follow', window);
    this.#schedule('cue', window);
    this.#schedule('copy', window);
  }

  /** Blur retires labels, a new pointer action also invalidates navigation, and teardown removes the cue. */
  close(window?: PdfWindow, scope?: HintKind | 'labels' | 'interaction'): void {
    // Host teardown can open new labels. Never release an entry installed during cleanup.
    const { copy, follow, cue } = this.#entries;
    if (!copy && !follow && !cue) return;
    const failure = new CleanupFailure();
    const retire = (layer: Layer, entry?: HintEntry<Value>) => {
      if (entry && (!window || window === entry.window))
        failure.run(() => this.#retire(layer, entry));
    };
    if (scope !== 'follow') retire('copy', copy);
    if (scope !== 'copy' && (scope !== 'labels' || follow?.overlay)) retire('follow', follow);
    if (!scope || scope === 'follow') retire('cue', cue);
    failure.rethrow();
  }

  clearCue(): void {
    this.#retire('cue', this.#entries.cue);
  }

  showCue(source: HintSource, position: ReaderLinkPosition, admitted: () => boolean): void {
    if (!admitted()) return;
    const { document, window, view } = source;
    const entry: HintEntry<Value> = { window, source };
    this.#entries.cue = entry;
    try {
      const cue = document.createElement('div');
      cue.dataset.zoteroNeoDestinationCue = '1';
      cue.style.cssText = PDF_LINK_CUE_STYLE;
      cue.hidden = true;
      const refresh = () => {
        const rect = readerPositionClientRect(view, position);
        if (!this.#current('cue', entry)) return;
        if (!rect) throw new Error('invalid destination rectangle');
        const size = viewport(source);
        if (this.#current('cue', entry)) positionCue(cue, rect, size);
      };
      if (!this.#mount('cue', entry, cue, refresh, admitted)) return;
      const overlay = entry.overlay!;
      const timer = setTimeout(() => this.#retire('cue', entry), 2000);
      if (entry.overlay !== overlay) {
        clearTimeout(timer);
        return;
      }
      overlay.timer = timer;
      this.#schedule('cue', window);
    } catch (error) {
      this.#recover('cue', entry, error, 'refresh');
    }
  }

  #mount(
    layer: Layer,
    entry: HintEntry<Value>,
    root: HTMLElement,
    refresh: () => void,
    admitted?: () => boolean,
  ): boolean {
    const current = () => {
      if (admitted && !admitted()) this.#retire(layer, entry);
      return this.#current(layer, entry);
    };
    if (!current()) return false;
    const body = entry.source!.document.body;
    if (!body) throw new Error('PDF hint root unavailable');
    root.className = 'neo-appearance neo-hints';
    if (!current()) return false;
    const overlay: NonNullable<HintEntry<Value>['overlay']> = { root, refresh };
    entry.overlay = overlay;
    try {
      body.appendChild(root);
    } finally {
      // The native append may complete only after synchronous retirement has already removed it.
      if (entry.overlay !== overlay && !isDeadObject(root)) root.remove();
    }
    if (!current()) return false;
    const untheme = this.#host.themeRoot(root);
    if (entry.overlay === overlay) overlay.untheme = untheme;
    else untheme();
    return current();
  }

  #live(layer: Layer, entry: HintEntry<Value>): boolean {
    const source = entry.source;
    if (this.#entries[layer] !== entry || !source || !this.#host.isCurrent()) return false;
    const { window, document, view } = source;
    return (
      !isDeadObject(window) &&
      !window.closed &&
      !isDeadObject(view) &&
      window.document === document &&
      this.#host.viewForWindow(window) === view &&
      this.#host.isCurrent() &&
      this.#entries[layer] === entry &&
      !isDeadObject(window) &&
      window.document === document
    );
  }

  #current(layer: Layer, entry: HintEntry<Value>): boolean {
    if (this.#live(layer, entry)) return true;
    this.#retire(layer, entry);
    return false;
  }

  #retire(layer: Layer, entry: HintEntry<Value> | undefined): void {
    if (!entry || this.#entries[layer] !== entry) return;
    this.#entries[layer] = undefined;
    this.#detach(entry);
  }

  #detach(entry: HintEntry<Value>): void {
    const { overlay, window } = entry;
    delete entry.labels;
    delete entry.overlay;
    if (!overlay) return;
    const { root, timer, frame, untheme } = overlay;
    const frameID = frame?.id;
    const failure = new CleanupFailure();
    if (timer !== undefined) failure.run(() => clearTimeout(timer));
    if (frameID !== undefined && !isDeadObject(window))
      failure.run(() => window.cancelAnimationFrame(frameID));
    if (untheme) failure.run(untheme);
    if (!isDeadObject(root)) failure.run(() => root.remove());
    failure.rethrow();
  }

  #schedule(layer: Layer, window: PdfWindow): void {
    const entry = this.#entries[layer];
    const overlay = entry?.overlay;
    if (
      !entry ||
      !overlay ||
      entry.window !== window ||
      !this.#current(layer, entry) ||
      overlay.frame
    )
      return;
    const frame: { id?: number } = {};
    overlay.frame = frame;
    try {
      frame.id = window.requestAnimationFrame(() => {
        if (entry.overlay !== overlay || overlay.frame !== frame) return;
        delete overlay.frame;
        this.#refresh(layer, entry);
      });
    } catch (error) {
      if (overlay.frame === frame) delete overlay.frame;
      throw error;
    }
    if (entry.overlay !== overlay && !isDeadObject(window)) window.cancelAnimationFrame(frame.id);
    else this.#current(layer, entry);
  }

  #refresh(layer: Layer, entry: HintEntry<Value>): void {
    try {
      const overlay = entry.overlay;
      if (!overlay) return;
      if (isDeadObject(overlay.root)) this.#retire(layer, entry);
      else if (this.#current(layer, entry)) overlay.refresh();
    } catch (error) {
      this.#recover(layer, entry, error, 'refresh');
    }
  }

  #recover(
    layer: Layer,
    entry: HintEntry<Value>,
    error: unknown,
    phase: 'discovery' | 'refresh',
  ): void {
    const failure = new CleanupFailure();
    const active = this.#host.isCurrent() && this.#entries[layer] === entry;
    failure.run(() => this.#retire(layer, entry));
    if (active) {
      reportDiagnosticError(this.#host, `reader ${layer} hint ${phase} failed`, error);
      if (layer !== 'cue' && (phase === 'discovery' || layer === 'copy'))
        failure.run(() => this.#status(layer, phase === 'discovery' ? 'Unavailable' : 'Failed'));
    } else {
      failure.record(error);
    }
    try {
      failure.rethrow();
    } catch (cleanupError) {
      if (active)
        reportDiagnosticError(this.#host, `reader ${layer} hint cleanup failed`, cleanupError);
      throw cleanupError;
    }
  }

  #status(kind: HintKind, suffix: 'Empty' | 'Failed' | 'Unavailable'): void {
    const message = this.#host.text(`reader.hints.${kind}${suffix}`);
    if (this.#host.isCurrent() && !this.#entries[kind]) this.#host.showStatus(message, 1500);
  }

  /** Resolve each source at most once, then measure only badges currently visible. */
  #layout(
    kind: HintKind,
    entry: HintEntry<Value>,
    { badges, prompt, buffer }: NonNullable<HintEntry<Value>['labels']>,
    initial = false,
  ): void {
    const [width, height] = viewport(entry.source!);
    if (!this.#current(kind, entry)) return;
    const groups = new Map<
      string | HintBadge<Value>,
      { rect: HintRect; badges: HintBadge<Value>[] }
    >();
    const resolved = initial
      ? undefined
      : new Map<ReaderHintTarget<Value>['currentRect'], HintRect | null>();
    for (const badge of badges) {
      const { currentRect, group } = badge.target;
      if (resolved && !resolved.has(currentRect)) {
        const rect = currentRect();
        if (!this.#current(kind, entry)) return;
        resolved.set(currentRect, rect);
      }
      const rect = resolved ? resolved.get(currentRect) : badge.target.rect;
      const visible =
        !!rect && rect[2]! > 0 && rect[3]! > 0 && rect[0]! < width && rect[1]! < height;
      badge.element.hidden = !visible || !badge.label.startsWith(buffer);
      if (!rect || badge.element.hidden) continue;
      const key = group ?? badge;
      const row = groups.get(key);
      if (row) row.badges.push(badge);
      else groups.set(key, { rect, badges: [badge] });
    }
    const placed: HintBox[] = prompt ? [prompt.getBoundingClientRect()] : [];
    for (const { rect, badges } of groups.values()) {
      const sizes = badges.map(({ element }) => element.getBoundingClientRect());
      let rowWidth = GAP * (sizes.length - 1);
      let rowHeight = 0;
      for (const size of sizes) {
        rowWidth += size.width;
        rowHeight = Math.max(rowHeight, size.height);
      }
      if (!this.#current(kind, entry)) return;
      const box = placeHintGroup(
        rect[0]!,
        rect[1]! - rowHeight - 2,
        rowWidth,
        rowHeight,
        width,
        height,
        placed,
      );
      if (!box) throw new Error('Hint labels do not fit in this view');
      let x = box.left;
      for (const [index, { element }] of badges.entries()) {
        element.style.left = `${x}px`;
        element.style.top = `${box.top}px`;
        x += sizes[index]!.width + GAP;
      }
      placed.push(box);
    }
  }
}

function viewport({ window, document }: HintSource): readonly [number, number] {
  return [
    window.innerWidth || document.documentElement.clientWidth,
    window.innerHeight || document.documentElement.clientHeight,
  ];
}

function positionCue(
  cue: HTMLElement,
  rect: HintRect,
  [width, height]: readonly [number, number],
): void {
  const left = rect[0]!;
  const top = rect[1]!;
  const right = rect[2]!;
  const bottom = rect[3]!;
  const rectWidth = right - left;
  const rectHeight = bottom - top;
  const point = rectWidth < 5 || rectHeight < 5;
  const radius = 7;
  const anchor = (start: number, end: number, extent: number) =>
    Math.min(Math.max((start + end) / 2, radius), Math.max(radius, extent - radius)) - radius;
  cue.hidden = right < 0 || bottom < 0 || left > width || top > height;
  cue.style.left = `${point ? anchor(left, right, width) : left}px`;
  cue.style.top = `${point ? anchor(top, bottom, height) : top}px`;
  cue.style.width = `${point ? 2 * radius : rectWidth}px`;
  cue.style.height = `${point ? 2 * radius : rectHeight}px`;
  cue.style.borderRadius = point ? '50%' : '0';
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
