import type { LibraryPaper, NoteVisual, VisualOutput, VisualSelection } from './visual-library';

export interface IndexedPaper {
  attachmentID: number;
  paper: LibraryPaper;
}

/** A Reader may choose items, but never supplies a file path, note HTML, or PDF coordinates. */
export function readOutput(data: string): VisualOutput {
  const request: VisualOutput = JSON.parse(data);
  if (
    !request ||
    (request.mode !== 'note' && request.mode !== 'annotation') ||
    typeof request.discussion !== 'boolean' ||
    typeof request.footnotes !== 'boolean' ||
    !Array.isArray(request.entries) ||
    !request.entries.length ||
    (request.mode === 'annotation' && request.entries.length !== 1)
  )
    throw new Error('Invalid visual output request.');
  const seen = new Set<string>();
  for (const entry of request.entries) {
    if (
      !entry ||
      typeof entry.item !== 'string' ||
      !entry.item ||
      (entry.panel !== undefined && (typeof entry.panel !== 'string' || !entry.panel))
    )
      throw new Error('Invalid visual selection.');
    const key = JSON.stringify([entry.item, entry.panel]);
    if (seen.has(key)) throw new Error('Duplicate visual selection.');
    seen.add(key);
  }
  return request;
}

export function resolveVisual(
  source: IndexedPaper | undefined,
  ref: VisualSelection,
  annotation = false,
): NoteVisual {
  const item = source?.paper.items.find((entry) => entry.id === ref.item);
  if (!source || !item) throw new Error('This visual is no longer available.');
  const panel = ref.panel;
  const box =
    panel === undefined
      ? (item.subjectBox ?? (annotation ? null : item.captionBox))
      : item.subpanels.find((part) => part.label === panel)?.box;
  if (!box) throw new Error('This visual has no matching crop.');
  return { ...source, item, panel, box };
}

/** Encoded, small previews only. A decoded canvas, URL or PDF document must never enter this cache. */
export class ThumbnailCache {
  readonly #entries = new Map<string, Blob>();
  #bytes = 0;
  constructor(
    readonly maxBytes = 16 * 1024 * 1024,
    readonly maxCount = 80,
  ) {}

  get(key: string) {
    const hit = this.#entries.get(key);
    if (hit) {
      this.#entries.delete(key);
      this.#entries.set(key, hit);
    }
    return hit;
  }

  put(key: string, image: Blob) {
    const old = this.#entries.get(key);
    if (old) {
      this.#bytes -= old.size;
      this.#entries.delete(key);
    }
    if (image.size > this.maxBytes || !this.maxCount) return;
    while (this.#bytes + image.size > this.maxBytes || this.#entries.size >= this.maxCount) {
      const oldest = this.#entries.keys().next().value!;
      this.#bytes -= this.#entries.get(oldest)!.size;
      this.#entries.delete(oldest);
    }
    this.#entries.set(key, image);
    this.#bytes += image.size;
  }

  clear() {
    this.#entries.clear();
    this.#bytes = 0;
  }
}
