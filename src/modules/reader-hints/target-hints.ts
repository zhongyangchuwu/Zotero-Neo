import { CleanupFailure } from '../../core/cleanup';
import { reportDiagnosticError, type Logger } from '../../core/logging';
import { compositionOwnsKey } from '../../input/composition';
import { acceptsDocumentKey, isDeadObject } from '../../platform/cross-compartment';
import { asElement, isEditableElement } from '../../platform/dom';
import { HINT_ALPHABET, hintLabels } from '../../reader/hint-labels';
import type { PdfWindow, ReaderViewRuntime } from '../../reader/types';
import {
  readerPositionClientRect,
  type ReaderLinkPosition,
  type ReaderTimer,
} from '../../toolkit/reader';
import {
  mountOverlayRoot,
  overlayViewport,
  removeOverlayRoot,
  type OverlayRoot,
  type OverlayViewport,
} from '../../ui/reader-overlay';
import {
  PDF_HINT_BADGE_STYLE,
  PDF_HINT_PROMPT_STYLE,
  PDF_LINK_CUE_STYLE,
} from '../../ui/react/shells/reader';
import {
  createFollowRegion,
  repaintFollowLabels,
  setupFollowBadge,
  updateHintFragments,
  type FollowBadge,
} from './follow-labels';
import { clusterLinkHints, hintBounds } from '../../ui/reader-hint-layout';

export interface ReaderHintTarget<Value> {
  readonly value: Value;
  readonly rect: readonly number[];
  readonly caption?: string;
  /** Entries with the same group remain adjacent, but keep separate confirmation labels. */
  readonly group?: string;
  readonly currentRect: () => readonly number[] | null;
  readonly geometry?: {
    readonly fragments: readonly HintRect[];
    readonly current: () => readonly HintRect[];
  };
}

interface HintBadge<Value> {
  readonly element: HTMLElement;
  readonly label: string;
  readonly target: ReaderHintTarget<Value>;
  readonly follow?: FollowBadge;
  available: boolean;
}
type HintKind = 'copy' | 'follow';
type Layer = HintKind | 'cue';
type HintRect = readonly number[];

export interface HintSource {
  readonly window: PdfWindow;
  readonly document: Document;
  readonly view: ReaderViewRuntime;
}

interface HintLabels<Value> {
  readonly root: HTMLElement;
  readonly badges: HintBadge<Value>[];
  readonly prompt: HTMLElement | undefined;
  readonly anchored: boolean;
  readonly regions?: Map<string, FollowBadge>;
  renderedPrefix?: string;
  buffer: string;
  viewport?: OverlayViewport;
}

interface HintOverlay<Value> extends OverlayRoot {
  readonly refresh: () => void;
  labels?: HintLabels<Value>;
  frame?: { id?: number };
  timer?: ReaderTimer;
}

interface HintEntry<Value> {
  source: Pick<HintSource, 'window'> & Partial<HintSource>;
  overlay?: HintOverlay<Value>;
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
  readonly #entries: Partial<Record<Layer, HintEntry<Value>>> = {};

  constructor(host: TargetHintsHost<Value>) {
    this.#host = host;
  }

  hasHints(kind: HintKind): boolean {
    return this.#host.isCurrent() && !!this.#entries[kind]?.overlay?.labels;
  }

  ownsView(window: PdfWindow): boolean {
    const { copy, follow } = this.#entries;
    return (
      this.#host.isCurrent() &&
      ((copy?.source.window === window && !!copy.overlay?.labels) ||
        (follow?.source.window === window && !!follow.overlay?.labels))
    );
  }

  open(
    kind: HintKind,
    window: PdfWindow,
    discover: (view: ReaderViewRuntime) => readonly ReaderHintTarget<Value>[],
  ): void {
    if (!this.#host.isCurrent()) return;
    const entry = this.#replace(kind, { window });
    if (!entry) return;
    try {
      if (isDeadObject(window) || window.closed) {
        this.#retire(kind, entry);
        return;
      }
      const document = window.document;
      const view = this.#host.viewForWindow(window);
      if (!view) throw new Error('active PDF view not found');
      const source = { window, document, view };
      entry.source = source;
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
      const caption = targets[0]!.caption;
      const sharedCaption =
        kind === 'copy' &&
        targets.length > HINT_ALPHABET.length &&
        caption &&
        targets.every((target) => target.caption === caption && !target.group)
          ? caption
          : undefined;
      const anchored = kind === 'follow' || !!sharedCaption;
      const clusters =
        kind === 'follow'
          ? clusterLinkHints(targets, HINT_ALPHABET.length ** (labels[0]!.length - 1))
          : null;
      const regions = clusters ? new Map<string, FollowBadge>() : undefined;
      const badgeFor = (target: ReaderHintTarget<Value>, label: string): HintBadge<Value> => {
        const element = document.createElement('span');
        element.dataset[kind === 'copy' ? 'zoteroNeoCopyHint' : 'zoteroNeoLinkHint'] = '1';
        element.dataset.neoLabel = label;
        if (target.group) element.dataset.zoteroNeoHintGroup = target.group;
        element.textContent =
          sharedCaption || !target.caption ? label : `${label} ${target.caption}`;
        const follow = anchored ? setupFollowBadge(document, element) : undefined;
        if (!follow) element.style.cssText = PDF_HINT_BADGE_STYLE;
        root.appendChild(element);
        return { element, label, target, follow, available: false };
      };
      const badges = clusters
        ? clusters.flatMap((cluster, index) => {
            const key = HINT_ALPHABET[index]!;
            regions!.set(key, createFollowRegion(root, key));
            return cluster.map((target, i) => badgeFor(target, key + labels[i]!.slice(1)));
          })
        : targets.map((target, index) => badgeFor(target, labels[index]!));
      const promptText = sharedCaption
        ? this.#host.text('reader.hints.copyKindPrompt').replace('{kind}', sharedCaption)
        : this.#host.text(`reader.hints.${kind}Prompt`);
      const prompt = promptText ? document.createElement('span') : undefined;
      if (prompt) {
        prompt.dataset.zoteroNeoHintPrompt = '1';
        prompt.textContent = promptText;
        prompt.style.cssText = PDF_HINT_PROMPT_STYLE;
        root.appendChild(prompt);
      }
      const group: HintLabels<Value> = { root, badges, anchored, regions, prompt, buffer: '' };
      const refresh = () => this.#layout(kind, entry, source, group);
      const overlay = this.#mount(kind, entry, root, refresh);
      if (!overlay) return;
      this.#layout(kind, entry, source, group, true);
      if (this.#current(kind, entry) && entry.overlay === overlay) overlay.labels = group;
    } catch (error) {
      this.#recover(kind, entry, error, 'discovery');
    }
  }

  handleKey(event: KeyboardEvent, window: PdfWindow): boolean {
    const kind = this.#entries.follow?.overlay?.labels ? 'follow' : 'copy';
    const entry = this.#entries[kind];
    const labels = entry?.overlay?.labels;
    if (!entry || !labels) return false;
    if (entry.source.window !== window || !this.#current(kind, entry)) {
      this.#retire(kind, entry);
      return false;
    }
    if (!acceptsDocumentKey(event, entry.source.document)) return false;
    if (isEditableElement(asElement(event.target))) {
      this.#retire(kind, entry);
      return false;
    }
    if (compositionOwnsKey(event, false)) return true;
    event.preventDefault();
    event.stopImmediatePropagation();
    if (!this.#current(kind, entry) || entry.overlay?.labels !== labels) return true;
    if (event.key === 'Escape') {
      this.#dismiss(kind, entry);
      return true;
    }
    if (event.key === 'Backspace') {
      labels.buffer = labels.buffer.slice(0, -1);
      this.#filter(kind, entry, labels);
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
    if (entry.overlay?.labels !== labels) return true;
    const next = labels.buffer + event.key.toUpperCase();
    let match: HintBadge<Value> | undefined;
    for (const badge of labels.badges) {
      if (
        (badge.follow ? !badge.follow.fragments.length : badge.element.hidden) ||
        !badge.label.startsWith(next)
      )
        continue;
      if (match) {
        labels.buffer = next;
        this.#filter(kind, entry, labels);
        return true;
      }
      match = badge;
    }
    if (match) {
      this.#dismiss(kind, entry, match);
    } else if (labels.buffer) {
      labels.buffer = '';
      this.#filter(kind, entry, labels);
    }
    return true;
  }

  #dismiss(kind: HintKind, entry: HintEntry<Value>, match?: HintBadge<Value>): void {
    let navigating = false;
    try {
      this.#detach(entry);
      if (!this.#current(kind, entry)) return;
      if (match) {
        this.#host.choose(match.target.value, entry.source, () => this.#live(kind, entry));
        navigating = kind === 'follow';
      } else entry.source.window.focus();
    } finally {
      if (!navigating) this.#retire(kind, entry);
    }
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
      if (entry && (!window || window === entry.source.window))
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
    const entry = this.#replace('cue', source, admitted);
    if (!entry) return;
    try {
      const cue = document.createElement('div');
      cue.dataset.zoteroNeoDestinationCue = '1';
      cue.style.cssText = PDF_LINK_CUE_STYLE;
      cue.hidden = true;
      const refresh = () => {
        const rect = readerPositionClientRect(view, position);
        if (!this.#current('cue', entry)) return;
        if (!rect) throw new Error('invalid destination rectangle');
        const size = overlayViewport(window, document);
        if (this.#current('cue', entry)) positionCue(cue, rect, size);
      };
      const overlay = this.#mount('cue', entry, cue, refresh, admitted);
      if (!overlay) return;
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

  /** Reserve the successor before old host cleanup can reenter the same layer. */
  #replace(
    layer: Layer,
    source: HintEntry<Value>['source'],
    admitted?: () => boolean,
  ): HintEntry<Value> | undefined {
    const previous = this.#entries[layer];
    const entry: HintEntry<Value> = { source };
    this.#entries[layer] = entry;
    try {
      if (previous) this.#detach(previous);
      if (
        this.#entries[layer] === entry &&
        (admitted ? admitted() : this.#host.isCurrent()) &&
        this.#entries[layer] === entry
      )
        return entry;
    } catch (error) {
      this.#retire(layer, entry);
      throw error;
    }
    this.#retire(layer, entry);
  }

  #mount(
    layer: Layer,
    entry: HintEntry<Value>,
    root: HTMLElement,
    refresh: () => void,
    admitted?: () => boolean,
  ): HintOverlay<Value> | undefined {
    const current = () => {
      if (admitted && !admitted()) this.#retire(layer, entry);
      return this.#current(layer, entry);
    };
    if (!current()) return;
    const body = entry.source.document?.body;
    if (!body) throw new Error('PDF hint root unavailable');
    root.className = 'neo-appearance neo-hints';
    if (!current()) return;
    const overlay: HintOverlay<Value> = { root, refresh };
    entry.overlay = overlay;
    const owns = () => entry.overlay === overlay;
    if (mountOverlayRoot(overlay, body, this.#host, owns, current)) return overlay;
  }

  #live(layer: Layer, entry: HintEntry<Value>): boolean {
    if (this.#entries[layer] !== entry || !this.#host.isCurrent()) return false;
    const { window, document, view } = entry.source;
    return (
      view !== undefined &&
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

  #current(
    layer: Layer,
    entry: HintEntry<Value>,
  ): entry is HintEntry<Value> & { source: HintSource } {
    if (this.#live(layer, entry)) return true;
    this.#retire(layer, entry);
    return false;
  }

  #retire(layer: Layer, entry: HintEntry<Value> | undefined): void {
    if (!entry || this.#entries[layer] !== entry) return;
    delete this.#entries[layer];
    this.#detach(entry);
  }

  #detach(entry: HintEntry<Value>): void {
    const { overlay, source } = entry;
    delete entry.overlay;
    if (!overlay) return;
    const { timer, frame } = overlay;
    const frameID = frame?.id;
    const failure = new CleanupFailure();
    if (timer !== undefined) failure.run(() => clearTimeout(timer));
    if (frameID !== undefined && !isDeadObject(source.window))
      failure.run(() => source.window.cancelAnimationFrame(frameID));
    removeOverlayRoot(overlay, failure);
    failure.rethrow();
  }

  #schedule(layer: Layer, window: PdfWindow): void {
    const entry = this.#entries[layer];
    const overlay = entry?.overlay;
    if (
      !entry ||
      !overlay ||
      entry.source.window !== window ||
      overlay.frame ||
      !this.#current(layer, entry) ||
      entry.overlay !== overlay ||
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
      else if (this.#current(layer, entry) && entry.overlay === overlay) overlay.refresh();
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

  #filter(kind: HintKind, entry: HintEntry<Value>, labels: HintLabels<Value>): void {
    if (!labels.anchored) {
      for (const { element, label, available } of labels.badges)
        element.hidden = !available || !label.startsWith(labels.buffer);
      return;
    }
    try {
      this.#paintAnchors(kind, entry, labels, false);
    } catch (error) {
      this.#recover(kind, entry, error, 'refresh');
    }
  }

  #paintAnchors(
    kind: HintKind,
    entry: HintEntry<Value>,
    labels: HintLabels<Value>,
    changed: boolean,
  ): void {
    const { regions, root, prompt, buffer, viewport } = labels;
    if (!viewport) return;
    const prefix = regions ? buffer.slice(0, 1) : '';
    const repaint = changed || prefix !== labels.renderedPrefix;
    const active: FollowBadge[] | undefined = repaint ? [] : undefined;
    const showRegions = !!regions && !prefix;
    for (const { element, label, follow } of labels.badges) {
      const admitted = !!follow?.fragments.length;
      const hidden = !admitted || showRegions || !label.startsWith(buffer);
      // Layout all targets sharing the first key before applying further filtering.
      if (active && admitted && !showRegions && label.startsWith(prefix)) active.push(follow!);
      element.hidden = hidden;
      // Overflow grid keeps filtered cells reserved, just like the in-page labels.
      element.style.visibility = hidden ? 'hidden' : '';
    }
    if (regions) {
      if (prompt && prefix !== labels.renderedPrefix)
        prompt.textContent = this.#host.text(
          showRegions ? 'reader.hints.followRegionPrompt' : 'reader.hints.followPrompt',
        );
      for (const [key, region] of regions) {
        if (showRegions && active) {
          const rects = labels.badges.flatMap(({ label, follow }) =>
            label.startsWith(key) ? follow!.fragments : [],
          );
          region.fragments = rects.length ? [hintBounds(rects)] : [];
          if (region.fragments.length) active.push(region);
        }
        const hidden = !showRegions || !region.fragments.length;
        region.element.hidden = hidden;
        region.element.style.visibility = hidden ? 'hidden' : '';
      }
    }
    labels.renderedPrefix = prefix;
    if (!active?.length || !this.#current(kind, entry)) return;
    repaintFollowLabels(root, prompt, entry.source.window, viewport, active, () =>
      this.#current(kind, entry),
    );
    // Measurement temporarily unhides each candidate; restore the final filter before paint.
    if (buffer.length > prefix.length) {
      for (const { element, label } of labels.badges)
        if (!label.startsWith(buffer)) element.hidden = true;
    }
  }

  #layoutAnchors(
    kind: HintKind,
    entry: HintEntry<Value>,
    source: HintSource,
    labels: HintLabels<Value>,
    size: OverlayViewport,
    initial: boolean,
  ): void {
    let changed = size.width !== labels.viewport?.width || size.height !== labels.viewport?.height;
    for (const { target, follow } of labels.badges) {
      const geometry = target.geometry;
      const raw = initial
        ? (geometry?.fragments ?? [target.rect])
        : (geometry?.current() ?? [target.currentRect()].filter((rect) => rect !== null));
      if (!this.#current(kind, entry)) return;
      if (updateHintFragments(follow!, raw, size)) changed = true;
    }
    labels.viewport = size;
    this.#paintAnchors(kind, entry, labels, changed);
  }

  /** Resolve each source at most once, then measure only badges currently visible. */
  #layout(
    kind: HintKind,
    entry: HintEntry<Value>,
    source: HintSource,
    labels: HintLabels<Value>,
    initial = false,
  ): void {
    const size = overlayViewport(source.window, source.document);
    if (!this.#current(kind, entry)) return;
    if (labels.anchored) {
      this.#layoutAnchors(kind, entry, source, labels, size, initial);
      return;
    }
    const { width, height } = size;
    const { badges, prompt } = labels;
    const groups = new Map<
      string | HintBadge<Value>,
      { rect: HintRect; badges: HintBadge<Value>[] }
    >();
    const resolved = initial
      ? undefined
      : new Map<ReaderHintTarget<Value>['currentRect'], HintRect | null>();
    for (const badge of badges) {
      const { currentRect, group } = badge.target;
      let rect = resolved ? resolved.get(currentRect) : badge.target.rect;
      if (rect === undefined) {
        rect = currentRect();
        if (!this.#current(kind, entry)) return;
        resolved?.set(currentRect, rect);
      }
      const visible =
        !!rect && rect[2]! > 0 && rect[3]! > 0 && rect[0]! < width && rect[1]! < height;
      badge.element.hidden = !visible;
      badge.available = visible;
      if (!rect || !visible) continue;
      const key = group ?? badge;
      const row = groups.get(key);
      if (row) row.badges.push(badge);
      else groups.set(key, { rect, badges: [badge] });
    }
    const placed: HintBox[] = prompt ? [prompt.getBoundingClientRect()] : [];
    for (const { rect, badges } of groups.values()) {
      const widths: number[] = [];
      let rowWidth = GAP * (badges.length - 1);
      let rowHeight = 0;
      for (const { element } of badges) {
        const size = element.getBoundingClientRect();
        widths.push(size.width);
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
        x += widths[index]! + GAP;
      }
      placed.push(box);
    }
    this.#filter('copy', entry, labels);
  }
}

function positionCue(cue: HTMLElement, rect: HintRect, { width, height }: OverlayViewport): void {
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
