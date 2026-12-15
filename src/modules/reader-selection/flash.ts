import { CleanupFailure } from '../../core/cleanup';
import {
  appendOverlayNode,
  mountOverlayRoot,
  overlayViewport,
  removeOverlayNode,
  removeOverlayRoot,
  type OverlayRoot,
  type OverlayViewport,
} from '../../ui/reader-overlay';
import { clipHintRect, hintLeader, layoutLinkHints } from '../../ui/reader-hint-layout';
import {
  PDF_ANCHOR_KEY_STYLE,
  PDF_ANCHOR_LINE_STYLE,
  PDF_ANCHOR_MARK_STYLE,
  PDF_FLASH_DOCK_WIDTH,
  PDF_FLASH_INPUT_STYLE,
  PDF_FLASH_PROMPT_STYLE,
  PDF_FLASH_ROOT_STYLE,
} from '../../ui/react/shells/reader';
import { t, type AppLanguage, type TranslationKey } from '../../i18n';
import { readerTextSpans, visiblePdfInk, type ReaderTextSpan } from '../../toolkit/reader';
import { compositionOwnsKey, isCommittedInput } from '../../input/composition';
import {
  acceptsDocumentKey,
  isDeadObject,
  nativeObjectIdentity,
} from '../../platform/cross-compartment';
import { HINT_ALPHABET } from '../../reader/hint-labels';
import type { PdfWindow } from '../../reader/types';
import type { Pointer } from '../../toolkit/reader';
import {
  buildTokenTextIndex,
  indexedTokenBoundaries,
  tokenRangeCovering,
  type SourceTextRange,
  type TokenBoundary,
  type TokenTextIndex,
} from './token-boundaries';
import {
  liveTextPointer,
  setTextSelection,
  textPointer,
  type DirectedTokenSelection,
} from './token-motion';

export type FlashIntent = 'visual-start' | 'visual-end';

export interface FlashTextSegment {
  readonly textNode: Text;
  readonly text: string;
  readonly rect?: FlashRect;
}

interface FoldedText {
  readonly text: string;
  readonly sourceOffsets?: readonly number[];
}

interface FlashTextIndex extends TokenTextIndex {
  readonly folded: FoldedText;
  readonly tokens: readonly TokenBoundary[];
}

interface FlashMatch {
  readonly index: number;
  readonly pointer: Pointer;
  readonly end: Pointer;
}

export type FlashSelectionTarget = SourceTextRange;
type FlashRect = ReaderTextSpan['rect'];

interface FlashCandidate {
  readonly match: FlashMatch;
  readonly fragments: readonly (readonly number[])[];
  readonly distance: number;
  label: string;
}

interface FlashTarget extends FlashSelectionTarget {
  readonly label: string;
  readonly element: HTMLElement;
}

interface ReaderFlashHost {
  readonly isCurrent: (pdfWindow: PdfWindow) => boolean;
  readonly captureView: (pdfWindow: PdfWindow) => () => boolean;
  readonly themeRoot: (root: HTMLElement) => () => void;
  readonly language: () => AppLanguage;
  readonly activate: (
    intent: FlashIntent,
    pdfWindow: PdfWindow,
    target: FlashSelectionTarget,
  ) => void;
  readonly showStatus: (message: string, duration?: number) => void;
  readonly debug: (message: string) => void;
}

interface FlashInvocation extends OverlayRoot {
  readonly window: PdfWindow;
  readonly document: Document;
  readonly current: () => boolean;
  readonly generation: number;
  readonly intent: FlashIntent;
  readonly index: FlashTextIndex;
  readonly selection: DirectedTokenSelection | null;
  readonly input: HTMLInputElement;
  readonly prompt: HTMLElement;
  readonly listen: EventListener;
  readonly labels: Map<Pointer, string>;
  composing: boolean;
  labelBuffer: string;
  targets: FlashTarget[];
}

const INPUT_EVENTS = ['compositionstart', 'compositionend', 'input'] as const;

/** Keep geometry + DOM work comfortably below one 60 Hz frame on ordinary visible PDF text. */
export const FLASH_TARGET_LIMIT = 48;

/** NFKC + collapsed whitespace normalization used by Flash query matching. */
export function normalizeFlashText(value: string): string {
  return value.normalize('NFKC').replace(/\s+/gu, ' ').trim();
}

function foldText(source: string): FoldedText {
  // Default Unicode lowercasing retains the whole-string context (e.g. final Greek sigma).
  const text = source.toLowerCase();
  // Default lowercasing can expand a code point but never contracts its UTF-16 width.
  if (text.length === source.length) return { text };

  const sourceOffsets: number[] = [];
  let offset = 0;
  for (const character of source) {
    const width = character.toLowerCase().length;
    for (let unit = 0; unit < width; unit += 1) sourceOffsets.push(offset);
    offset += character.length;
  }
  return { text, sourceOffsets };
}

/** Builds a source snapshot; query-independent analyses are lazy and never outlive this index. */
export function buildFlashTextIndex(segments: readonly FlashTextSegment[]): FlashTextIndex {
  const index = buildTokenTextIndex(segments);
  let folded: FoldedText | undefined;
  let tokens: readonly TokenBoundary[] | undefined;
  return {
    ...index,
    get folded() {
      return (folded ??= foldText(index.text));
    },
    get tokens() {
      return (tokens ??= indexedTokenBoundaries(index));
    },
  };
}

function codePointStart(text: string, offset: number): number {
  return (text.codePointAt(offset - 1) ?? 0) > 0xffff ? offset - 1 : offset;
}

/** Overlapping literal hits in normalized source order, unique by DOM start position. */
function* flashLiteralRanges(index: FlashTextIndex, query: string) {
  const folded = /[A-Z]/.test(query) ? undefined : index.folded;
  const haystack = folded?.text ?? index.text;
  const needle = folded ? query.toLowerCase() : query;
  const seen = new Map<Text, Set<number>>();
  for (let from = 0; from <= haystack.length - needle.length; ) {
    const found = haystack.indexOf(needle, from);
    if (found < 0) break;
    from = found + 1;
    let start = found;
    let end = found + needle.length;
    if (folded) {
      const offsets = folded.sourceOffsets;
      start = offsets?.[start] ?? codePointStart(index.text, start);
      const last = offsets?.[end - 1] ?? codePointStart(index.text, end - 1);
      end = last + (index.text.codePointAt(last)! > 0xffff ? 2 : 1);
    }
    const pointer = index.pointers[start]!;
    let offsets = seen.get(pointer.textNode);
    if (!offsets) {
      offsets = new Set<number>();
      seen.set(pointer.textNode, offsets);
    }
    if (offsets.has(pointer.offset)) continue;
    offsets.add(pointer.offset);
    yield { start, end };
  }
}

function sourceMatch(index: FlashTextIndex, start: number, end: number): FlashMatch {
  return { index: start, pointer: index.pointers[start]!, end: index.ends[end - 1]! };
}

/** Literal substring matches before expansion to full tokens. */
export function flashMatches(index: FlashTextIndex, rawQuery: string): FlashMatch[] {
  const query = normalizeFlashText(rawQuery);
  if (!query) return [];
  return Array.from(flashLiteralRanges(index, query), ({ start, end }) =>
    sourceMatch(index, start, end),
  );
}

/** Collects continuation letters from all literal hits unless the target limit is exceeded. */
export function analyzeFlashQuery(
  index: FlashTextIndex,
  rawQuery: string,
  limit = Infinity,
): { readonly matches: FlashMatch[]; readonly excluded: ReadonlySet<string> } | null {
  const query = normalizeFlashText(rawQuery);
  if (!query) return null;
  const matches: FlashMatch[] = [];
  const excluded = new Set<string>();
  let previous: { readonly start: number; readonly end: number } | undefined;
  for (const { start, end } of flashLiteralRanges(index, query)) {
    const next = index.text[end];
    if (next && /^[a-z]$/i.test(next)) excluded.add(next.toUpperCase());

    const covered = tokenRangeCovering(index.tokens, start, end);
    if (!covered || (covered.start === previous?.start && covered.end === previous.end)) continue;
    previous = covered;
    matches.push(sourceMatch(index, covered.start, covered.end));
    if (matches.length > limit) break;
  }
  return { matches, excluded };
}

function flashLabelAt(index: number, firstAlphabet: string, suffixCapacity: number): string {
  let label = firstAlphabet[Math.floor(index / suffixCapacity)]!;
  let remainder = index % suffixCapacity;
  while (suffixCapacity > 1) {
    suffixCapacity /= HINT_ALPHABET.length;
    label += HINT_ALPHABET[Math.floor(remainder / suffixCapacity)]!;
    remainder %= suffixCapacity;
  }
  return label;
}

/**
 * Keyboard-first visible-text targeter. Labels update incrementally with the literal query. Their
 * first letters are excluded from every valid one-character query continuation, so pressing a
 * visible label can jump immediately without a separate confirmation stage.
 */
export class ReaderFlash {
  readonly #host: ReaderFlashHost;
  #generation = 0;
  #disposed = false;
  #active: FlashInvocation | null = null;

  constructor(host: ReaderFlashHost) {
    this.#host = host;
  }

  get isOpen(): boolean {
    return this.#active !== null;
  }

  ownsView(pdfWindow: PdfWindow): boolean {
    return this.#active?.window === pdfWindow;
  }

  /** Internal focus into the query is not a view exit; other blur still cancels Flash. */
  onBlur(pdfWindow: PdfWindow, event: FocusEvent): void {
    const flash = this.#active;
    if (flash?.window !== pdfWindow) return;
    if (
      !isDeadObject(flash.input) &&
      event.relatedTarget &&
      nativeObjectIdentity(event.relatedTarget) === nativeObjectIdentity(flash.input)
    )
      return;
    this.cancel();
  }

  open(pdfWindow: PdfWindow, intent: FlashIntent): void {
    const generation = this.#generation + 1;
    this.cancel();
    if (this.#generation !== generation || !this.#liveWindow(pdfWindow)) return;
    const document = pdfWindow.document;
    const captured = this.#host.captureView(pdfWindow);
    const current = (): boolean =>
      this.#liveWindow(pdfWindow) && captured() && pdfWindow.document === document;
    try {
      if (!this.#at(generation, current)) return;
      const segments = this.#visibleSegments(pdfWindow, document);
      const index = buildFlashTextIndex(segments);
      if (!this.#at(generation, current)) return;
      if (!index.text) {
        this.#host.showStatus(t('reader.flash.noText', this.#host.language()), 1200);
        return;
      }
      const selection = this.#captureSelection(pdfWindow, document);
      const body = document.body;
      if (!body) throw new Error('PDF Flash root unavailable');
      const root = document.createElement('div');
      root.className = 'neo-appearance neo-hints';
      root.style.cssText = PDF_FLASH_ROOT_STYLE;
      const viewport = overlayViewport(pdfWindow, document);
      const dockHeight = 56;
      const dockWidth = Math.min(PDF_FLASH_DOCK_WIDTH, viewport.width - 24);
      const coverage = (left: number, top: number) => {
        let ink = 0;
        for (const { rect } of segments) {
          if (!rect) continue;
          ink +=
            Math.max(0, Math.min(left + dockWidth, rect.right) - Math.max(left, rect.left)) *
            Math.max(0, Math.min(top + dockHeight, rect.bottom) - Math.max(top, rect.top));
        }
        return ink;
      };
      const bottom = viewport.height - 12 - dockHeight;
      const right = viewport.width - 12 - dockWidth;
      let corner = [12, bottom];
      let loss = coverage(12, bottom);
      for (const [x, y] of [
        [right, bottom],
        [12, 12],
        [right, 12],
      ]) {
        const ink = coverage(x!, y!);
        if (ink < loss) {
          corner = [x!, y!];
          loss = ink;
        }
      }
      if (corner[0] !== 12) {
        root.style.left = 'auto';
        root.style.right = '12px';
      }
      if (corner[1] === 12) {
        root.style.bottom = 'auto';
        root.style.top = '12px';
      }
      const prompt = document.createElement('div');
      prompt.dataset.zoteroNeoFlashPrompt = '1';
      prompt.role = 'status';
      prompt.style.cssText = PDF_FLASH_PROMPT_STYLE;
      const input = document.createElement('input');
      input.dataset.zoteroNeoFlashInput = '1';
      input.type = 'text';
      input.autocomplete = 'off';
      input.spellcheck = false;
      const language = this.#host.language();
      input.placeholder = t(
        intent === 'visual-end' ? 'reader.flash.endPlaceholder' : 'reader.flash.placeholder',
        language,
      );
      input.ariaLabel = input.placeholder;
      input.ariaDescription = t('reader.flash.keyboardHelp', language);
      input.style.cssText = PDF_FLASH_INPUT_STYLE;
      root.appendChild(input);
      root.appendChild(prompt);
      if (!this.#at(generation, current)) return;
      const flash: FlashInvocation = {
        window: pdfWindow,
        document,
        current,
        generation,
        intent,
        index,
        selection,
        root,
        input,
        prompt,
        listen: (event) => this.#readInput(flash, event),
        labels: new Map(),
        composing: false,
        labelBuffer: '',
        targets: [],
      };
      this.#active = flash;
      this.#mount(flash, body);
      if (!this.#isCurrent(flash) && this.#active === flash) this.cancel();
    } catch (error) {
      this.#fail(generation, current, 'open', error);
    }
  }

  /** Returns false when an event belongs to another split view after cancelling this invocation. */
  handleKey(event: KeyboardEvent, pdfWindow: PdfWindow): boolean {
    const flash = this.#active;
    if (!flash) return false;
    if (flash.window !== pdfWindow || !this.#isCurrent(flash)) {
      if (this.#active === flash) this.cancel();
      return false;
    }
    if (!acceptsDocumentKey(event, flash.document)) return false;
    if (compositionOwnsKey(event, flash.composing)) {
      event.stopPropagation();
      return true;
    }

    const { key } = event;
    const { labelBuffer, targets } = flash;
    const escape = key === 'Escape';
    const enter = key === 'Enter' || key === 'Return';
    let prefix: string | undefined;
    if (labelBuffer) {
      if (key === 'Backspace') prefix = labelBuffer.slice(0, -1);
      else if (/^[a-z]$/i.test(key)) prefix = labelBuffer + key.toUpperCase();
    } else if (key.length === 1 && !event.ctrlKey && !event.metaKey && !event.altKey) {
      const letter = key.toUpperCase();
      if (/^[A-Z]$/.test(letter)) prefix = letter;
    }
    const match = prefix ? targets.find(({ label }) => label.startsWith(prefix)) : undefined;
    if (escape || enter || labelBuffer || match) {
      event.preventDefault();
      event.stopImmediatePropagation();
      if (this.#active !== flash || flash.targets !== targets) return true;
      if (escape) {
        this.cancel();
        if (this.#after(flash)) {
          pdfWindow.focus();
          if (this.#after(flash)) this.#restoreSelection(flash);
        }
      } else if (prefix !== undefined) {
        flash.labelBuffer = match ? prefix : '';
        for (const target of targets)
          target.element.hidden = !target.label.startsWith(flash.labelBuffer);
        if (flash.targets !== targets) return true;
        this.#refreshPrompt(flash);
        if (match && match.label === prefix) this.#activate(flash, match);
      } else if (!labelBuffer && targets[0]) this.#activate(flash, targets[0]);
      return true;
    }
    // Keep Zotero shortcuts from seeing query edits while retaining the input's default action.
    event.stopPropagation();
    return true;
  }

  onViewportChange(pdfWindow: PdfWindow): void {
    this.releaseView(pdfWindow);
  }

  releaseView(pdfWindow: PdfWindow): void {
    if (this.ownsView(pdfWindow)) this.cancel();
  }

  dispose(): void {
    this.#disposed = true;
    this.cancel();
  }

  /** Retire input ownership first; attempt every cleanup and preserve its first failure. */
  cancel(): void {
    this.#generation++;
    const flash = this.#active;
    this.#active = null;
    if (!flash) return;
    const { input, listen, targets } = flash;
    const failure = new CleanupFailure();
    this.#clearTargets(targets, failure);
    for (const type of INPUT_EVENTS)
      failure.run(() => {
        if (!isDeadObject(input)) input.removeEventListener(type, listen);
      });
    failure.run(() => removeOverlayNode(input));
    removeOverlayRoot(flash, failure);
    failure.rethrow();
  }

  #liveWindow(window: PdfWindow): boolean {
    return !this.#disposed && !isDeadObject(window) && this.#host.isCurrent(window);
  }

  #isCurrent(flash: FlashInvocation): boolean {
    return this.#at(flash.generation, flash.current);
  }

  #after({ generation, current }: FlashInvocation): boolean {
    return this.#at(generation + 1, current);
  }

  #at(generation: number, current: () => boolean): boolean {
    return this.#generation === generation && current() && this.#generation === generation;
  }

  #fail(
    generation: number,
    current: () => boolean,
    stage: 'open' | 'refresh',
    error: unknown,
  ): void {
    if (generation !== this.#generation) return;
    const wasCurrent = current();
    if (generation !== this.#generation) return;
    const failure = new CleanupFailure();
    failure.run(() => this.cancel());
    if (wasCurrent && this.#at(generation + 1, current)) {
      this.#host.debug(`reader Flash ${stage} failed: ${String(error)}`);
      if (this.#at(generation + 1, current))
        this.#host.showStatus(t('reader.flash.unavailable', this.#host.language()), 1500);
    }
    failure.rethrow();
  }

  #mount(flash: FlashInvocation, body: HTMLElement): void {
    const { input, listen } = flash;
    const current = (): boolean => this.#isCurrent(flash);
    if (!mountOverlayRoot(flash, body, this.#host, () => this.#active === flash, current)) return;
    for (const type of INPUT_EVENTS) {
      if (!current()) return;
      try {
        input.addEventListener(type, listen);
      } finally {
        if (!current() && !isDeadObject(input)) input.removeEventListener(type, listen);
      }
    }
    if (!current()) return;
    input.focus();
    if (current()) this.#refreshPrompt(flash);
  }

  #readInput(flash: FlashInvocation, event: Event): void {
    if (this.#active !== flash) return;
    if (isDeadObject(flash.input) || !this.#isCurrent(flash)) {
      if (this.#active === flash) this.cancel();
      return;
    }
    if (event.type === 'compositionstart') flash.composing = true;
    else if (event.type === 'compositionend') flash.composing = false;
    else if (isCommittedInput(event, flash.composing)) this.#refreshTargets(flash);
  }

  #refreshTargets(flash: FlashInvocation): void {
    const previous = flash.targets;
    const targets: FlashTarget[] = [];
    flash.targets = targets;
    flash.labelBuffer = '';
    const current = (): boolean => this.#isCurrent(flash) && flash.targets === targets;
    const failure = new CleanupFailure();
    this.#clearTargets(previous, failure);
    try {
      failure.rethrow();
    } catch (error) {
      if (this.#active === flash && flash.targets === targets) failure.run(() => this.cancel());
      throw error;
    }
    try {
      if (current()) {
        const hint = this.#renderTargets(flash, targets, current);
        if (current() && (hint || !targets.length)) this.#refreshPrompt(flash, hint);
      }
    } catch (error) {
      if (flash.targets === targets) this.#fail(flash.generation, flash.current, 'refresh', error);
    }
    if (!current() && this.#active === flash && flash.targets === targets) this.cancel();
  }

  #renderTargets(
    flash: FlashInvocation,
    targets: FlashTarget[],
    current: () => boolean,
  ): TranslationKey | undefined {
    const analysis = analyzeFlashQuery(flash.index, flash.input.value, FLASH_TARGET_LIMIT);
    if (!analysis) return;
    const { matches, excluded } = analysis;
    if (!matches.length) return 'reader.flash.noMatch';
    if (matches.length > FLASH_TARGET_LIMIT) return 'reader.flash.narrow';
    let firstAlphabet = '';
    for (const letter of HINT_ALPHABET) if (!excluded.has(letter)) firstAlphabet += letter;
    if (!firstAlphabet) return 'reader.flash.narrow';
    const candidates = this.#visibleCandidates(flash, matches);
    if (!candidates.length) return 'reader.flash.noVisibleMatch';
    if (!current()) return;
    this.#assignLabels(flash.labels, candidates, firstAlphabet);
    this.#refreshPrompt(flash, undefined, candidates.length);
    if (!current()) return;
    const { width, height } = overlayViewport(flash.window, flash.document);
    const prompt = flash.root.getBoundingClientRect();
    const badgeWidth = candidates[0]!.label.length * 8 + 6;
    const anchorRects = candidates.map(({ fragments }) => fragments[0]!);
    const slots = layoutLinkHints(
      anchorRects,
      visiblePdfInk(flash.window),
      width,
      height,
      badgeWidth,
      15,
      [prompt.left, prompt.top, prompt.right, prompt.bottom],
      candidates.flatMap(({ fragments }) => fragments.slice(1)),
    );
    if (!slots) return 'reader.flash.narrow';
    for (const [index, { match, fragments, label }] of candidates.entries()) {
      if (!current()) break;
      const element = flash.document.createElement('span');
      element.dataset.zoteroNeoFlashHint = '1';
      element.textContent = label;
      const slot = slots[index]!;
      const [left, top] = slot;
      element.style.cssText = PDF_ANCHOR_KEY_STYLE;
      element.style.width = `${badgeWidth}px`;
      element.style.left = `${left}px`;
      element.style.top = `${top}px`;
      element.style.textAlign = 'center';
      element.dataset.neoLabel = label;
      element.dataset.neoTarget = JSON.stringify(fragments[0]);
      for (const [x, y, right, bottom] of fragments) {
        const mark = flash.document.createElement('span');
        mark.dataset.neoLinkFragment = '1';
        mark.style.cssText = `${PDF_ANCHOR_MARK_STYLE}left:${x}px;top:${y}px;width:${right! - x!}px;height:${bottom! - y!}px;`;
        element.appendChild(mark);
      }
      const [x, y, tx, ty] = hintLeader(slot, fragments[0]!);
      const distance = Math.hypot(tx - x, ty - y);
      if (distance >= 1) {
        const line = flash.document.createElement('span');
        line.dataset.neoLeader = '1';
        line.style.cssText = `${PDF_ANCHOR_LINE_STYLE}left:${x - left!}px;top:${y - top! - 0.5}px;width:${distance}px;transform:rotate(${Math.atan2(ty - y, tx - x)}rad);`;
        element.appendChild(line);
      }
      targets.push({ start: match.pointer, end: match.end, label, element });
      if (!appendOverlayNode(flash.root, element, current)) break;
    }
  }

  #assignLabels(
    cache: Map<Pointer, string>,
    candidates: readonly FlashCandidate[],
    firstAlphabet: string,
  ): void {
    let width = 1;
    let capacity = 1;
    while (firstAlphabet.length * capacity < candidates.length) {
      width++;
      capacity *= HINT_ALPHABET.length;
    }
    const used = new Set<string>();
    for (const candidate of candidates) {
      const label = cache.get(candidate.match.pointer);
      if (!label || label.length !== width || !firstAlphabet.includes(label[0]!) || used.has(label))
        continue;
      used.add(label);
      candidate.label = label;
    }
    let next = 0;
    for (const candidate of candidates) {
      if (candidate.label) continue;
      do {
        candidate.label = flashLabelAt(next++, firstAlphabet, capacity);
      } while (used.has(candidate.label));
      cache.set(candidate.match.pointer, candidate.label);
    }
  }

  #activate(flash: FlashInvocation, target: FlashTarget): void {
    if (!this.#isCurrent(flash) || !flash.targets.includes(target)) return;
    const { start, end } = target;
    const live = (): boolean =>
      liveTextPointer(start, flash.document) && liveTextPointer(end, flash.document);
    const wasLive = live();
    this.cancel();
    if (!this.#after(flash)) return;
    if (!wasLive || !live()) {
      this.#host.showStatus(t('reader.flash.targetUnavailable', this.#host.language()), 1200);
      return;
    }
    this.#restoreSelection(flash);
    if (this.#after(flash) && live())
      this.#host.activate(flash.intent, flash.window, { start, end });
  }

  #refreshPrompt(
    flash: FlashInvocation,
    hint?: TranslationKey,
    count = flash.targets.length,
  ): void {
    const targets = flash.targets;
    const language = this.#host.language();
    if (!this.#isCurrent(flash) || flash.targets !== targets) return;
    const { labelBuffer, prompt } = flash;
    prompt.hidden = !hint && !count && !labelBuffer;
    prompt.style.gridColumn = hint ? '1 / -1' : '';
    prompt.style.textAlign = hint ? 'start' : 'end';
    prompt.textContent = hint
      ? t(hint, language)
      : labelBuffer
        ? `${labelBuffer}…`
        : count
          ? String(count)
          : '';
    prompt.ariaLabel =
      !hint && !labelBuffer && count
        ? t('reader.flash.matches', language).replace('{count}', String(count))
        : null;
  }

  #clearTargets(targets: readonly FlashTarget[], failure: CleanupFailure): void {
    for (const { element } of targets) failure.run(() => removeOverlayNode(element));
  }

  /** Gecko may clear the PDF's directed selection when its query input receives focus. */
  #captureSelection(pdfWindow: PdfWindow, document: Document): DirectedTokenSelection | null {
    const selection = pdfWindow.getSelection();
    if (!selection || selection.isCollapsed) return null;
    const anchor = textPointer(selection.anchorNode, selection.anchorOffset);
    const focus = textPointer(selection.focusNode, selection.focusOffset);
    return liveTextPointer(anchor, document) && liveTextPointer(focus, document)
      ? { anchor, focus }
      : null;
  }

  #restoreSelection(flash: FlashInvocation): void {
    if (!flash.selection) return;
    const selection = flash.window.getSelection();
    const { anchor, focus } = flash.selection;
    if (
      selection?.isCollapsed &&
      liveTextPointer(anchor, flash.document) &&
      liveTextPointer(focus, flash.document) &&
      this.#after(flash)
    )
      setTextSelection(selection, anchor, focus);
  }

  #visibleSegments(pdfWindow: PdfWindow, document: Document): FlashTextSegment[] {
    const viewport = overlayViewport(pdfWindow, document);
    const segments: FlashTextSegment[] = [];
    for (const span of readerTextSpans(pdfWindow)) {
      if (this.#rectVisible(viewport, span.rect)) segments.push(span);
    }
    return segments;
  }

  #visibleCandidates(
    { window, document }: FlashInvocation,
    matches: readonly FlashMatch[],
  ): FlashCandidate[] {
    const range = document.createRange();
    const viewport = overlayViewport(window, document);
    const selection = window.getSelection();
    const focus = selection && textPointer(selection.focusNode, selection.focusOffset);
    if (focus) {
      range.setStart(focus.textNode, focus.offset);
      range.collapse(true);
    }
    const origin = focus && range.getBoundingClientRect();
    const x = origin?.left ?? viewport.width / 2;
    const y = origin ? (origin.top + origin.bottom) / 2 : viewport.height / 2;
    const candidates: FlashCandidate[] = [];
    for (const match of matches) {
      range.setStart(match.pointer.textNode, match.pointer.offset);
      range.setEnd(match.end.textNode, match.end.offset);
      const fragments = [];
      let first: FlashRect | undefined;
      const boxes = range.getClientRects();
      if (!boxes) continue;
      for (let index = 0; index < boxes.length; index++) {
        const box = boxes[index]!;
        const fragment = clipHintRect(
          [box.left, box.top, box.right, box.bottom],
          viewport.width,
          viewport.height,
        );
        if (!fragment) continue;
        first ??= box;
        fragments.push(fragment);
      }
      if (first)
        candidates.push({
          match,
          fragments,
          distance: this.#distanceSquared(first, x, y),
          label: '',
        });
    }
    return candidates.sort(
      (left, right) => left.distance - right.distance || left.match.index - right.match.index,
    );
  }

  #distanceSquared(rect: FlashRect, x: number, y: number): number {
    const centerX = (rect.left + rect.right) / 2;
    const centerY = (rect.top + rect.bottom) / 2;
    return (centerX - x) ** 2 + (centerY - y) ** 2;
  }

  #rectVisible({ width, height }: OverlayViewport, rect: FlashRect): boolean {
    return rect.right >= 0 && rect.bottom >= 0 && rect.left <= width && rect.top <= height;
  }
}
