import { CleanupFailure } from '../../core/cleanup';
import {
  PDF_FLASH_HINT_STYLE,
  PDF_FLASH_INPUT_STYLE,
  PDF_FLASH_PROMPT_STYLE,
  PDF_FLASH_ROOT_STYLE,
} from '../../ui/react/shells/reader';
import { t, type AppLanguage, type TranslationKey } from '../../i18n';
import { readerTextSpans, type ReaderTextSpan } from '../../toolkit/reader';
import { compositionOwnsKey, isCommittedInput } from '../../input/composition';
import { isDeadObject, nativeObjectIdentity } from '../../platform/cross-compartment';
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
import { textGeometry } from './text-motion';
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

interface FlashCandidate extends FlashMatch {
  readonly rect: FlashRect;
  readonly distance: number;
}

interface FlashTarget extends FlashSelectionTarget {
  readonly label: string;
  readonly element: HTMLElement;
}

interface FlashViewport {
  readonly width: number;
  readonly height: number;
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

interface FlashInvocation {
  readonly window: PdfWindow;
  readonly document: Document;
  readonly current: () => boolean;
  readonly generation: number;
  readonly intent: FlashIntent;
  readonly index: FlashTextIndex;
  readonly selection: DirectedTokenSelection | null;
  readonly root: HTMLElement;
  readonly input: HTMLInputElement;
  readonly prompt: HTMLElement;
  readonly listen: EventListener;
  readonly labels: Map<Pointer, string>;
  untheme?: () => void;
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
    const opening = (): boolean =>
      this.#generation === generation && current() && this.#generation === generation;
    try {
      if (!opening()) return;
      const index = buildFlashTextIndex(this.#visibleSegments(pdfWindow));
      if (!opening()) return;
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
      const prompt = document.createElement('div');
      prompt.dataset.zoteroNeoFlashPrompt = '1';
      prompt.style.cssText = PDF_FLASH_PROMPT_STYLE;
      const input = document.createElement('input');
      input.dataset.zoteroNeoFlashInput = '1';
      input.type = 'text';
      input.autocomplete = 'off';
      input.spellcheck = false;
      input.placeholder = t('reader.flash.placeholder', this.#host.language());
      input.ariaLabel = input.placeholder;
      input.style.cssText = PDF_FLASH_INPUT_STYLE;
      root.appendChild(input);
      root.appendChild(prompt);
      if (!opening()) return;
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
    if (compositionOwnsKey(event, flash.composing)) {
      event.stopPropagation();
      return true;
    }

    const consume = (): void => {
      event.preventDefault();
      event.stopImmediatePropagation();
    };
    const key = event.key;
    if (key === 'Escape') {
      consume();
      this.cancel();
      if (this.#after(flash)) {
        pdfWindow.focus();
        if (this.#after(flash)) this.#restoreSelection(flash);
      }
      return true;
    }
    if (flash.labelBuffer) {
      consume();
      if (key === 'Backspace') this.#updateLabel(flash, flash.labelBuffer.slice(0, -1));
      else if (/^[a-z]$/i.test(key))
        this.#updateLabel(flash, flash.labelBuffer + key.toUpperCase());
      return true;
    }
    if (key === 'Enter' || key === 'Return') {
      consume();
      if (flash.targets[0]) this.#activate(flash, flash.targets[0]);
      return true;
    }
    if (!event.ctrlKey && !event.metaKey && !event.altKey && key.length === 1) {
      const prefix = key.toUpperCase();
      if (
        /^[A-Z]$/.test(prefix) &&
        flash.targets.some((target) => target.label.startsWith(prefix))
      ) {
        consume();
        this.#updateLabel(flash, prefix);
        return true;
      }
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
    const { input, root, listen, targets, untheme } = flash;
    const failure = new CleanupFailure();
    failure.run(() => this.#clearTargets(targets));
    for (const type of INPUT_EVENTS)
      failure.run(() => {
        if (!isDeadObject(input)) input.removeEventListener(type, listen);
      });
    failure.run(() => this.#remove(input));
    failure.run(() => untheme?.());
    failure.run(() => this.#remove(root));
    failure.rethrow();
  }

  #liveWindow(window: PdfWindow): boolean {
    return !this.#disposed && !isDeadObject(window) && this.#host.isCurrent(window);
  }

  #isCurrent(flash: FlashInvocation): boolean {
    return this.#active === flash && flash.current() && this.#active === flash;
  }

  #after({ generation, current }: FlashInvocation): boolean {
    return this.#generation === generation + 1 && current() && this.#generation === generation + 1;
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
    const after = (): boolean =>
      this.#generation === generation + 1 && current() && this.#generation === generation + 1;
    if (wasCurrent && after()) {
      this.#host.debug(`reader Flash ${stage} failed: ${String(error)}`);
      if (after())
        this.#host.showStatus(t('reader.flash.unavailable', this.#host.language()), 1500);
    }
    failure.rethrow();
  }

  #remove(element: HTMLElement): void {
    if (!isDeadObject(element)) element.remove();
  }

  /** A reentrant release can run before an attachment returns; undo that late attachment too. */
  #append(parent: HTMLElement, element: HTMLElement, current: () => boolean): boolean {
    if (!current()) return false;
    let mounted: boolean;
    try {
      parent.appendChild(element);
    } finally {
      mounted = current();
      if (!mounted) this.#remove(element);
    }
    return mounted;
  }

  #mount(flash: FlashInvocation, body: HTMLElement): void {
    const { input, root, listen } = flash;
    const current = (): boolean => this.#isCurrent(flash);
    if (!this.#append(body, root, current)) return;
    const untheme = this.#host.themeRoot(root);
    if (!current()) {
      untheme();
      return;
    }
    flash.untheme = untheme;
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

  #updateLabel(flash: FlashInvocation, prefix: string): void {
    const exact = flash.targets.find((target) => target.label === prefix);
    flash.labelBuffer =
      exact || flash.targets.some((target) => target.label.startsWith(prefix)) ? prefix : '';
    for (const target of flash.targets)
      target.element.hidden = !target.label.startsWith(flash.labelBuffer);
    this.#refreshPrompt(flash);
    if (exact) this.#activate(flash, exact);
  }

  #refreshTargets(flash: FlashInvocation): void {
    const previous = flash.targets;
    const targets: FlashTarget[] = [];
    flash.targets = targets;
    flash.labelBuffer = '';
    const current = (): boolean => this.#isCurrent(flash) && flash.targets === targets;
    try {
      this.#clearTargets(previous);
    } catch (error) {
      const failure = new CleanupFailure();
      failure.record(error);
      if (this.#active === flash && flash.targets === targets) failure.run(() => this.cancel());
      failure.rethrow();
    }
    try {
      if (current()) {
        const hint = this.#renderTargets(flash, targets, current);
        if (current()) this.#refreshPrompt(flash, hint);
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
    const firstAlphabet = [...HINT_ALPHABET].filter((letter) => !excluded.has(letter)).join('');
    if (!firstAlphabet) return 'reader.flash.narrow';
    const candidates = this.#visibleCandidates(flash.window, matches);
    if (!candidates.length) return 'reader.flash.noVisibleMatch';
    if (!current()) return;
    const labels = this.#assignLabels(flash.labels, candidates, firstAlphabet);
    for (const [index, candidate] of candidates.entries()) {
      if (!current()) break;
      const label = labels[index]!;
      const element = flash.document.createElement('span');
      element.dataset.zoteroNeoFlashHint = '1';
      element.textContent = label;
      element.style.cssText = PDF_FLASH_HINT_STYLE;
      element.style.left = `${candidate.rect.left}px`;
      element.style.top = `${candidate.rect.top}px`;
      targets.push({ start: candidate.pointer, end: candidate.end, label, element });
      if (!this.#append(flash.root, element, current)) break;
    }
  }

  #assignLabels(
    cache: Map<Pointer, string>,
    candidates: readonly FlashCandidate[],
    firstAlphabet: string,
  ): string[] {
    let width = 1;
    let capacity = 1;
    while (firstAlphabet.length * capacity < candidates.length) {
      width++;
      capacity *= HINT_ALPHABET.length;
    }
    const used = new Set<string>();
    const assigned = candidates.map(({ pointer }) => {
      const label = cache.get(pointer);
      if (!label || label.length !== width || !firstAlphabet.includes(label[0]!) || used.has(label))
        return undefined;
      used.add(label);
      return label;
    });
    let next = 0;
    return assigned.map((cached, index) => {
      if (cached) return cached;
      let label: string;
      do {
        label = flashLabelAt(next++, firstAlphabet, capacity);
      } while (used.has(label));
      cache.set(candidates[index]!.pointer, label);
      return label;
    });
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

  #refreshPrompt(flash: FlashInvocation, hint?: TranslationKey): void {
    const targets = flash.targets;
    const language = this.#host.language();
    if (!this.#isCurrent(flash) || flash.targets !== targets) return;
    const title = t(
      flash.intent === 'visual-end' ? 'reader.flash.end' : 'reader.flash.start',
      language,
    );
    const count = targets.length;
    const instructions = flash.labelBuffer
      ? t('reader.flash.label', language).replace('{label}', flash.labelBuffer)
      : count > 1
        ? t('reader.flash.multiple', language).replace('{count}', String(count))
        : t(hint ?? (count === 1 ? 'reader.flash.single' : 'reader.flash.type'), language);
    flash.prompt.textContent = `${title} · ${instructions} · ${t('reader.flash.cancel', language)}`;
  }

  #clearTargets(targets: readonly FlashTarget[]): void {
    const failure = new CleanupFailure();
    for (const { element } of targets) failure.run(() => this.#remove(element));
    failure.rethrow();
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

  #visibleSegments(pdfWindow: PdfWindow): FlashTextSegment[] {
    const viewport = this.#viewport(pdfWindow);
    const segments: FlashTextSegment[] = [];
    for (const span of readerTextSpans(pdfWindow)) {
      if (this.#rectVisible(viewport, span.rect)) segments.push(span);
    }
    return segments;
  }

  #visibleCandidates(pdfWindow: PdfWindow, matches: readonly FlashMatch[]): FlashCandidate[] {
    const measure = textGeometry(pdfWindow.document, 'glyph');

    const viewport = this.#viewport(pdfWindow);
    const selection = pdfWindow.getSelection();
    const focus = selection && textPointer(selection.focusNode, selection.focusOffset);
    const origin = focus && measure(focus.textNode, focus.offset);
    const x = origin?.left ?? viewport.width / 2;
    const y = origin ? (origin.top + origin.bottom) / 2 : viewport.height / 2;
    const candidates: FlashCandidate[] = [];
    for (const match of matches) {
      const rect = measure(match.pointer.textNode, match.pointer.offset);
      if (rect && this.#rectVisible(viewport, rect))
        candidates.push({ ...match, rect, distance: this.#distanceSquared(rect, x, y) });
    }
    return candidates.sort(
      (left, right) => left.distance - right.distance || left.index - right.index,
    );
  }

  #distanceSquared(rect: FlashRect, x: number, y: number): number {
    const centerX = (rect.left + rect.right) / 2;
    const centerY = (rect.top + rect.bottom) / 2;
    return (centerX - x) ** 2 + (centerY - y) ** 2;
  }

  #viewport(pdfWindow: PdfWindow): FlashViewport {
    return {
      width: pdfWindow.innerWidth || pdfWindow.document.documentElement.clientWidth,
      height: pdfWindow.innerHeight || pdfWindow.document.documentElement.clientHeight,
    };
  }

  #rectVisible({ width, height }: FlashViewport, rect: FlashRect): boolean {
    return rect.right >= 0 && rect.bottom >= 0 && rect.left <= width && rect.top <= height;
  }
}
