import { CleanupFailure } from '../../core/cleanup';
import {
  PDF_FLASH_HINT_STYLE,
  PDF_FLASH_INPUT_STYLE,
  PDF_FLASH_PROMPT_STYLE,
  PDF_FLASH_ROOT_STYLE,
} from '../../ui/react/shells/reader';
import { t, type AppLanguage, type TranslationKey } from '../../i18n';
import { readerTextSpans } from '../../toolkit/reader';
import {
  compositionOwnsKey,
  isCommittedInput,
  type CompositionState,
} from '../../input/composition';
import { isDeadObject, nativeObjectIdentity } from '../../platform/cross-compartment';
import { HINT_ALPHABET } from '../../reader/hint-labels';
import type { PdfWindow } from '../../reader/types';
import type { Pointer } from '../../toolkit/reader';
import {
  buildTokenTextIndex,
  indexedTokenBoundaries,
  tokenRangeCovering,
  type TokenBoundary,
  type TokenTextIndex,
} from './token-boundaries';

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

export interface FlashSelectionTarget {
  readonly start: Pointer;
  readonly end: Pointer;
}

interface FlashSelectionSnapshot {
  readonly anchor: Pointer;
  readonly focus: Pointer;
}

interface FlashRect {
  readonly left: number;
  readonly right: number;
  readonly top: number;
  readonly bottom: number;
  readonly width: number;
  readonly height: number;
}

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

/** Keep geometry + DOM work comfortably below one 60 Hz frame on ordinary visible PDF text. */
export const FLASH_TARGET_LIMIT = 48;

function isTextNode(node: Node | null): node is Text {
  return node?.nodeType === 3;
}

function validRect(rect: FlashRect): boolean {
  return (
    rect.height > 0 &&
    Number.isFinite(rect.left) &&
    Number.isFinite(rect.right) &&
    Number.isFinite(rect.top) &&
    Number.isFinite(rect.bottom) &&
    Number.isFinite(rect.width) &&
    Number.isFinite(rect.height)
  );
}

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
  #window: PdfWindow | null = null;
  #viewCurrent: (() => boolean) | null = null;
  #intent: FlashIntent | null = null;
  #index: FlashTextIndex | null = null;
  #labelBuffer = '';
  #targets: FlashTarget[] = [];
  #root: HTMLElement | null = null;
  #untheme: (() => void) | null = null;
  #prompt: HTMLElement | null = null;
  #input: HTMLInputElement | null = null;
  #inputCleanup: (() => void) | null = null;
  #composition: CompositionState = { active: false };
  #selectionBeforeInput: FlashSelectionSnapshot | null = null;
  #labelCache = new Map<Text, Map<number, string>>();

  constructor(host: ReaderFlashHost) {
    this.#host = host;
  }

  get isOpen(): boolean {
    return this.#window !== null;
  }

  ownsView(pdfWindow: PdfWindow): boolean {
    return this.#window === pdfWindow;
  }

  /** Internal focus into the query is not a view exit; other blur still cancels Flash. */
  onBlur(pdfWindow: PdfWindow, event: FocusEvent): void {
    if (!this.ownsView(pdfWindow)) return;
    const input = this.#input;
    if (
      input &&
      !isDeadObject(input) &&
      event.relatedTarget &&
      nativeObjectIdentity(event.relatedTarget) === nativeObjectIdentity(input)
    )
      return;
    this.cancel();
  }

  open(pdfWindow: PdfWindow, intent: FlashIntent): void {
    const previousGeneration = this.#generation;
    this.cancel();
    if (
      this.#generation !== previousGeneration + 1 ||
      this.#disposed ||
      isDeadObject(pdfWindow) ||
      !this.#host.isCurrent(pdfWindow)
    )
      return;
    const generation = this.#generation;
    const current = this.#host.captureView(pdfWindow);
    try {
      const index = buildFlashTextIndex(this.#visibleSegments(pdfWindow));
      if (generation !== this.#generation || !this.#host.isCurrent(pdfWindow) || !current()) return;
      if (!index.text) {
        this.#host.showStatus(t('reader.flash.noText', this.#host.language()), 1200);
        return;
      }
      this.#window = pdfWindow;
      this.#viewCurrent = current;
      this.#intent = intent;
      this.#index = index;
      this.#selectionBeforeInput = this.#captureSelection(pdfWindow);
      const root = this.#mountHintRoot(pdfWindow, generation);
      if (!root) return;
      this.#createInput(pdfWindow, generation, root);
      if (!this.#current(pdfWindow, generation)) {
        if (generation === this.#generation) this.cancel();
        return;
      }
      this.#createPrompt(pdfWindow, generation, root);
      if (!this.#current(pdfWindow, generation)) {
        if (generation === this.#generation) this.cancel();
        return;
      }
      this.#input?.focus();
      if (this.#current(pdfWindow, generation)) this.#refreshPrompt();
      else if (generation === this.#generation) this.cancel();
    } catch (error) {
      const active =
        generation === this.#generation &&
        !this.#disposed &&
        !isDeadObject(pdfWindow) &&
        this.#host.isCurrent(pdfWindow) &&
        current();
      const failure = new CleanupFailure();
      if (generation === this.#generation) failure.run(() => this.cancel());
      if (
        active &&
        this.#generation === generation + 1 &&
        current() &&
        this.#host.isCurrent(pdfWindow)
      ) {
        this.#host.debug(`reader Flash open failed: ${String(error)}`);
        if (this.#generation === generation + 1 && current() && this.#host.isCurrent(pdfWindow))
          this.#host.showStatus(t('reader.flash.unavailable', this.#host.language()), 1500);
      }
      failure.rethrow();
    }
  }

  /** Returns false when an event belongs to another split view after cancelling this invocation. */
  handleKey(event: KeyboardEvent, pdfWindow: PdfWindow): boolean {
    if (!this.#window) return false;
    if (pdfWindow !== this.#window) {
      this.cancel();
      return false;
    }
    if (!this.#current(pdfWindow, this.#generation)) {
      this.cancel();
      return false;
    }

    if (compositionOwnsKey(event, this.#composition.active)) {
      event.stopPropagation();
      return true;
    }

    const consumeCommand = (): void => {
      event.preventDefault();
      event.stopImmediatePropagation();
    };
    if (event.key === 'Escape') {
      consumeCommand();
      const generation = this.#generation;
      const current = this.#viewCurrent;
      const document = pdfWindow.document;
      const snapshot = this.#selectionBeforeInput;
      this.cancel();
      const canRestore = (): boolean =>
        this.#generation === generation + 1 &&
        !this.#disposed &&
        !isDeadObject(pdfWindow) &&
        current?.() === true &&
        this.#host.isCurrent(pdfWindow) &&
        pdfWindow.document === document;
      if (canRestore()) {
        pdfWindow.focus();
        if (canRestore() && snapshot) this.#restoreSelection(pdfWindow, snapshot);
      }
      return true;
    }

    if (this.#labelBuffer) {
      consumeCommand();
      this.#handleLabelKey(event);
      return true;
    }

    if (event.key === 'Enter' || event.key === 'Return') {
      consumeCommand();
      const first = this.#targets[0];
      if (first) this.#activate(first);
      return true;
    }

    if (!event.ctrlKey && !event.metaKey && !event.altKey && event.key.length === 1) {
      const labelKey = event.key.toUpperCase();
      if (
        /^[A-Z]$/.test(labelKey) &&
        this.#targets.some((target) => target.label.startsWith(labelKey))
      ) {
        consumeCommand();
        this.#labelBuffer = labelKey;
        this.#refreshLabels();
        const exact = this.#targets.find((target) => target.label === labelKey);
        if (exact) this.#activate(exact);
        return true;
      }
    }

    // Keep Reader/Zotero shortcuts from seeing query-editing keys, but preserve the input's default edit.
    event.stopPropagation();
    return true;
  }

  onViewportChange(pdfWindow: PdfWindow): void {
    if (this.#window === pdfWindow) this.cancel();
  }

  releaseView(pdfWindow: PdfWindow): void {
    if (this.#window === pdfWindow) this.cancel();
  }

  dispose(): void {
    this.#disposed = true;
    this.cancel();
  }

  /** Retires input ownership before DOM cleanup; dead nodes are skipped and live failures propagate. */
  cancel(): void {
    this.#generation += 1;
    const input = this.#input;
    const root = this.#root;
    const untheme = this.#untheme;
    const inputCleanup = this.#inputCleanup;
    this.#inputCleanup = null;
    this.#input = null;
    this.#composition.active = false;
    this.#root = null;
    this.#untheme = null;
    this.#prompt = null;
    this.#window = null;
    this.#viewCurrent = null;
    this.#intent = null;
    this.#index = null;
    this.#selectionBeforeInput = null;
    this.#labelBuffer = '';
    this.#labelCache.clear();
    const failure = new CleanupFailure();
    failure.run(() => this.#clearTargets());
    if (input && !isDeadObject(input)) {
      failure.run(() => inputCleanup?.());
      failure.run(() => input.remove());
    }
    failure.run(() => untheme?.());
    if (root && !isDeadObject(root)) failure.run(() => root.remove());
    failure.rethrow();
  }

  #handleLabelKey(event: KeyboardEvent): void {
    if (event.key === 'Backspace') {
      this.#labelBuffer = this.#labelBuffer.slice(0, -1);
      this.#refreshLabels();
      return;
    }
    if (!/^[a-z]$/i.test(event.key)) return;
    const next = `${this.#labelBuffer}${event.key.toUpperCase()}`;
    const matches = this.#targets.filter((target) => target.label.startsWith(next));
    if (!matches.length) {
      this.#labelBuffer = '';
      this.#refreshLabels();
      return;
    }
    this.#labelBuffer = next;
    this.#refreshLabels();
    const exact = matches.find((target) => target.label === next);
    if (exact) this.#activate(exact);
  }

  #refreshTargets(rawQuery: string): void {
    const pdfWindow = this.#window;
    const index = this.#index;
    const root = this.#root;
    const generation = this.#generation;
    this.#labelBuffer = '';
    try {
      this.#clearTargets();
    } catch (error) {
      const failure = new CleanupFailure();
      failure.run(() => {
        throw error;
      });
      if (generation === this.#generation) failure.run(() => this.cancel());
      failure.rethrow();
      return;
    }
    if (!pdfWindow || !index || !root || !this.#current(pdfWindow, generation)) return;

    try {
      const analysis = analyzeFlashQuery(index, rawQuery, FLASH_TARGET_LIMIT);
      if (!analysis) {
        this.#refreshPrompt();
        return;
      }
      const { matches, excluded } = analysis;
      if (!matches.length) {
        this.#refreshPrompt('reader.flash.noMatch');
        return;
      }
      if (matches.length > FLASH_TARGET_LIMIT) {
        this.#refreshPrompt('reader.flash.narrow');
        return;
      }

      const firstAlphabet = Array.from(HINT_ALPHABET)
        .filter((letter) => !excluded.has(letter))
        .join('');
      if (!firstAlphabet) {
        this.#refreshPrompt('reader.flash.narrow');
        return;
      }

      const candidates = this.#visibleCandidates(pdfWindow, matches);

      if (!candidates.length) {
        this.#refreshPrompt('reader.flash.noVisibleMatch');
        return;
      }

      const labels = this.#assignLabels(candidates, firstAlphabet);
      for (const [indexValue, candidate] of candidates.entries()) {
        if (!this.#current(pdfWindow, generation)) break;
        const label = labels[indexValue];
        if (!label) continue;
        const element = pdfWindow.document.createElement('span');
        element.dataset.zoteroNeoFlashHint = '1';
        element.textContent = label;
        element.style.cssText = PDF_FLASH_HINT_STYLE;
        element.style.left = `${candidate.rect.left}px`;
        element.style.top = `${candidate.rect.top}px`;
        const target = {
          start: candidate.pointer,
          end: candidate.end,
          label,
          element,
        };
        this.#targets.push(target);
        try {
          root.appendChild(element);
        } finally {
          if (!this.#current(pdfWindow, generation) && !isDeadObject(element)) element.remove();
        }
      }
      if (!this.#current(pdfWindow, generation)) {
        if (generation === this.#generation) this.cancel();
        return;
      }
      this.#refreshPrompt();
    } catch (error) {
      const active = this.#current(pdfWindow, generation);
      const current = this.#viewCurrent;
      const failure = new CleanupFailure();
      if (generation === this.#generation) failure.run(() => this.cancel());
      if (
        active &&
        this.#generation === generation + 1 &&
        current?.() &&
        this.#host.isCurrent(pdfWindow)
      ) {
        this.#host.debug(`reader Flash refresh failed: ${String(error)}`);
        if (this.#generation === generation + 1 && current() && this.#host.isCurrent(pdfWindow))
          this.#host.showStatus(t('reader.flash.unavailable', this.#host.language()), 1500);
      }
      failure.rethrow();
    }
  }

  #assignLabels(candidates: readonly FlashCandidate[], firstAlphabet: string): string[] {
    let width = 1;
    let suffixCapacity = 1;
    while (firstAlphabet.length * suffixCapacity < candidates.length) {
      width += 1;
      suffixCapacity *= HINT_ALPHABET.length;
    }
    const used = new Set<string>();
    const assigned: (string | undefined)[] = Array.from({ length: candidates.length });

    candidates.forEach((candidate, index) => {
      const cached = this.#cachedLabel(candidate.pointer);
      if (
        !cached ||
        cached.length !== width ||
        !firstAlphabet.includes(cached[0]!) ||
        used.has(cached)
      )
        return;
      assigned[index] = cached;
      used.add(cached);
    });

    let poolIndex = 0;
    return assigned.map((cached, index) => {
      if (cached) return cached;
      let label: string;
      do {
        label = flashLabelAt(poolIndex++, firstAlphabet, suffixCapacity);
      } while (used.has(label));
      this.#cacheLabel(candidates[index]!.pointer, label);
      return label;
    });
  }

  #cachedLabel(pointer: Pointer): string | null {
    return this.#labelCache.get(pointer.textNode)?.get(pointer.offset) ?? null;
  }

  #cacheLabel(pointer: Pointer, label: string): void {
    let offsets = this.#labelCache.get(pointer.textNode);
    if (!offsets) {
      offsets = new Map<number, string>();
      this.#labelCache.set(pointer.textNode, offsets);
    }
    offsets.set(pointer.offset, label);
  }

  #activate(target: FlashTarget): void {
    const pdfWindow = this.#window;
    const intent = this.#intent;
    const current = this.#viewCurrent;
    const snapshot = this.#selectionBeforeInput;
    if (!pdfWindow || !this.#current(pdfWindow, this.#generation)) {
      this.cancel();
      return;
    }
    if (
      !intent ||
      isDeadObject(target.start.textNode) ||
      isDeadObject(target.end.textNode) ||
      !target.start.textNode.isConnected ||
      !target.end.textNode.isConnected
    ) {
      const generation = this.#generation;
      this.cancel();
      if (
        this.#generation === generation + 1 &&
        !this.#disposed &&
        current?.() &&
        this.#host.isCurrent(pdfWindow)
      )
        this.#host.showStatus(t('reader.flash.targetUnavailable', this.#host.language()), 1200);
      return;
    }
    const selectionTarget = { start: target.start, end: target.end };
    const generation = this.#generation;
    this.cancel();
    if (
      this.#generation === generation + 1 &&
      !this.#disposed &&
      current?.() &&
      this.#host.isCurrent(pdfWindow)
    ) {
      if (snapshot) this.#restoreSelection(pdfWindow, snapshot);
      if (
        this.#generation === generation + 1 &&
        !this.#disposed &&
        current?.() &&
        this.#host.isCurrent(pdfWindow)
      )
        this.#host.activate(intent, pdfWindow, selectionTarget);
    }
  }

  #refreshPrompt(hint?: TranslationKey): void {
    const prompt = this.#prompt;
    if (!prompt) return;
    const language = this.#host.language();
    const title = t(
      this.#intent === 'visual-end' ? 'reader.flash.end' : 'reader.flash.start',
      language,
    );
    let instructions: string;
    if (this.#labelBuffer) {
      instructions = t('reader.flash.label', language).replace('{label}', this.#labelBuffer);
    } else if (this.#targets.length > 1) {
      instructions = t('reader.flash.multiple', language).replace(
        '{count}',
        String(this.#targets.length),
      );
    } else {
      instructions = t(
        hint ?? (this.#targets.length === 1 ? 'reader.flash.single' : 'reader.flash.type'),
        language,
      );
    }
    prompt.textContent = `${title} · ${instructions} · ${t('reader.flash.cancel', language)}`;
  }

  #refreshLabels(): void {
    for (const target of this.#targets)
      target.element.hidden = !target.label.startsWith(this.#labelBuffer);
    this.#refreshPrompt();
  }

  #clearTargets(): void {
    const targets = this.#targets;
    this.#targets = [];
    const failure = new CleanupFailure();
    for (const target of targets) {
      if (!isDeadObject(target.element)) failure.run(() => target.element.remove());
    }
    failure.rethrow();
  }

  #mountHintRoot(pdfWindow: PdfWindow, generation: number): HTMLElement | null {
    const document = pdfWindow.document;
    const body = document.body;
    if (!body) throw new Error('PDF Flash root unavailable');
    const root = document.createElement('div');
    root.className = 'neo-appearance neo-hints';
    root.style.cssText = PDF_FLASH_ROOT_STYLE;
    this.#root = root;
    try {
      body.appendChild(root);
    } finally {
      if (!this.#current(pdfWindow, generation)) {
        const failure = new CleanupFailure();
        if (generation === this.#generation) failure.run(() => this.cancel());
        if (!isDeadObject(root)) failure.run(() => root.remove());
        failure.rethrow();
      }
    }
    if (this.#root !== root) return null;
    const untheme = this.#host.themeRoot(root);
    if (this.#root !== root) {
      untheme();
      return null;
    }
    this.#untheme = untheme;
    if (this.#current(pdfWindow, generation)) return root;
    if (generation === this.#generation) this.cancel();
    return null;
  }

  #createInput(pdfWindow: PdfWindow, generation: number, root: HTMLElement): void {
    const input = pdfWindow.document.createElement('input') as HTMLInputElement;
    input.dataset.zoteroNeoFlashInput = '1';
    input.type = 'text';
    input.autocomplete = 'off';
    input.spellcheck = false;
    input.placeholder = t('reader.flash.placeholder', this.#host.language());
    input.ariaLabel = input.placeholder;
    input.style.cssText = PDF_FLASH_INPUT_STYLE;
    const composition: CompositionState = { active: false };
    this.#composition = composition;
    this.#input = input;
    const current = (): boolean => {
      if (this.#input !== input || this.#generation !== generation) return false;
      if (!isDeadObject(input) && this.#current(pdfWindow, generation)) return true;
      this.cancel();
      return false;
    };
    const start = (): void => {
      if (current()) composition.active = true;
    };
    const end = (): void => {
      if (current()) composition.active = false;
    };
    const inputHandler = (event: Event): void => {
      if (!current() || !isCommittedInput(event, composition.active)) return;
      this.#refreshTargets(input.value);
    };
    const cleanup = (): void => {
      composition.active = false;
      const failure = new CleanupFailure();
      failure.run(() => input.removeEventListener('compositionstart', start));
      failure.run(() => input.removeEventListener('compositionend', end));
      failure.run(() => input.removeEventListener('input', inputHandler));
      failure.rethrow();
    };
    this.#inputCleanup = cleanup;
    try {
      input.addEventListener('compositionstart', start);
      if (!current()) return;
      input.addEventListener('compositionend', end);
      if (!current()) return;
      input.addEventListener('input', inputHandler);
      if (!current()) return;
      root.appendChild(input);
    } finally {
      if (!current()) {
        const failure = new CleanupFailure();
        if (generation === this.#generation) failure.run(() => this.cancel());
        if (!isDeadObject(input)) {
          failure.run(cleanup);
          failure.run(() => input.remove());
        }
        failure.rethrow();
      }
    }
  }

  #createPrompt(pdfWindow: PdfWindow, generation: number, root: HTMLElement): void {
    const prompt = pdfWindow.document.createElement('div');
    prompt.dataset.zoteroNeoFlashPrompt = '1';
    prompt.style.cssText = PDF_FLASH_PROMPT_STYLE;
    this.#prompt = prompt;
    try {
      root.appendChild(prompt);
    } finally {
      if (!this.#current(pdfWindow, generation)) {
        const failure = new CleanupFailure();
        if (generation === this.#generation) failure.run(() => this.cancel());
        if (!isDeadObject(prompt)) failure.run(() => prompt.remove());
        failure.rethrow();
      }
    }
  }

  #current(pdfWindow: PdfWindow, generation: number): boolean {
    return (
      !this.#disposed &&
      this.#generation === generation &&
      this.#window === pdfWindow &&
      !isDeadObject(pdfWindow) &&
      this.#host.isCurrent(pdfWindow) &&
      this.#viewCurrent?.() === true
    );
  }

  /** Gecko may clear the PDF's DOM selection when the Flash input receives focus. */
  #captureSelection(pdfWindow: PdfWindow): FlashSelectionSnapshot | null {
    const selection = pdfWindow.getSelection();
    if (!selection || selection.isCollapsed) return null;
    const { anchorNode, anchorOffset, focusNode, focusOffset } = selection;
    if (
      !isTextNode(anchorNode) ||
      !isTextNode(focusNode) ||
      isDeadObject(anchorNode) ||
      isDeadObject(focusNode) ||
      !anchorNode.isConnected ||
      !focusNode.isConnected ||
      anchorNode.ownerDocument !== pdfWindow.document ||
      focusNode.ownerDocument !== pdfWindow.document
    )
      return null;
    return {
      anchor: { textNode: anchorNode, offset: anchorOffset },
      focus: { textNode: focusNode, offset: focusOffset },
    };
  }

  /** Restore input-displaced selection before returning control, without replacing a newer range. */
  #restoreSelection(pdfWindow: PdfWindow, snapshot: FlashSelectionSnapshot): void {
    const selection = pdfWindow.getSelection();
    if (!selection?.isCollapsed) return;
    const { anchor, focus } = snapshot;
    for (const pointer of [anchor, focus]) {
      if (
        isDeadObject(pointer.textNode) ||
        !pointer.textNode.isConnected ||
        pointer.textNode.ownerDocument !== pdfWindow.document ||
        pointer.offset > pointer.textNode.length
      )
        return;
    }
    selection.setBaseAndExtent(anchor.textNode, anchor.offset, focus.textNode, focus.offset);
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
    const document = pdfWindow.document;
    let range: Range | undefined;
    const pointerRect = ({ textNode, offset }: Pointer): FlashRect | null => {
      try {
        range ??= document.createRange();
        const length = textNode.length;
        const start = Math.min(offset, length);
        range.setStart(textNode, start);
        range.setEnd(textNode, Math.min(length, start + 1));
        const rect = range.getBoundingClientRect();
        if (validRect(rect)) return rect;
        const parentRect = textNode.parentElement?.getBoundingClientRect();
        return parentRect && validRect(parentRect) ? parentRect : null;
      } catch {
        return null;
      }
    };

    const viewport = this.#viewport(pdfWindow);
    const selection = pdfWindow.getSelection();
    const origin =
      selection && isTextNode(selection.focusNode)
        ? pointerRect({ textNode: selection.focusNode, offset: selection.focusOffset })
        : null;
    const x = origin?.left ?? viewport.width / 2;
    const y = origin ? (origin.top + origin.bottom) / 2 : viewport.height / 2;
    const candidates: FlashCandidate[] = [];
    for (const match of matches) {
      const rect = pointerRect(match.pointer);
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
