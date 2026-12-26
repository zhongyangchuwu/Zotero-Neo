import { captionsFromLines } from '@zotero-neo/pdf-figures/source/local-rules/captions.js';
import {
  lineLeading,
  textLines,
  textScale,
} from '@zotero-neo/pdf-figures/source/local-rules/text.js';
import type { DocumentRect } from '@zotero-neo/pdf-figures/source/contracts.js';
import type { Caption } from '@zotero-neo/pdf-figures/source/local-rules/types.js';
import { QUICK_ENGINE_VERSION, type PaperProgress } from '../core/paper-port';
import { paperCaptionKey } from '../core/paper-caption-key';
import type { QuickPageInfo, QuickPdfSource } from '../toolkit/pdf-source';

type Box = [number, number, number, number];

interface QuickItem {
  id: string;
  kind: 'figure' | 'table';
  page: number;
  label: string;
  subjectBox: Box | null;
  captionBox: Box;
  captionText: string;
  footnoteBoxes: [];
  footnoteText: '';
  subpanels: [];
  mentions: [];
  confidence: number;
  flags: string[];
}

function cropBox(rect: DocumentRect, { box, userUnit }: QuickPageInfo): Box | null {
  const [left, bottom, right, top] = box;
  const x1 = Math.max(left, rect[0]);
  const y1 = Math.max(bottom, rect[1]);
  const x2 = Math.min(right, rect[2]);
  const y2 = Math.min(top, rect[3]);
  return x1 < x2 && y1 < y2
    ? [(x1 - left) * userUnit, (top - y2) * userUnit, (x2 - left) * userUnit, (top - y1) * userUnit]
    : null;
}

/** A nearby painted extent is evidence; text, whitespace and whole-page backdrops are not. */
function subjectFor(
  cap: Box,
  kind: QuickItem['kind'],
  graphics: readonly Box[],
  width: number,
  height: number,
): Box | null {
  let best: Box | null = null;
  let bestScore = -Infinity;
  const line = cap[3] - cap[1];
  for (const box of graphics) {
    const w = box[2] - box[0];
    const h = box[3] - box[1];
    if (w < line * 2 || h < line || (w > width * 0.9 && h > height * 0.8)) continue;
    const overlap = Math.min(cap[2], box[2]) - Math.max(cap[0], box[0]);
    if (overlap < Math.min(cap[2] - cap[0], w) * 0.5) continue;
    const above = cap[1] - box[3];
    const below = box[1] - cap[3];
    const gap = Math.max(above, below);
    if (gap < -line * 0.25 || gap > line * 4) continue;
    const preferred = kind === 'figure' ? above >= below : below >= above;
    const score = Math.log(w * h) - Math.max(0, gap) / line + Number(preferred);
    if (score > bestScore) {
      best = box;
      bestScore = score;
    }
  }
  return best;
}

/** Index only PDF text captions and nearby paint extents, without a model or rendering a page. */
export async function quickPaper({
  hash,
  source,
  signal,
  current,
  progress,
  onPage,
}: {
  hash: string;
  source: QuickPdfSource;
  signal: AbortSignal;
  current?: () => boolean;
  progress?: (update: PaperProgress) => void;
  onPage?: (info: QuickPageInfo & { pageIndex: number }) => void;
}) {
  const check = () => {
    signal.throwIfAborted();
    if (current && !current()) throw new Error('Document analysis cancelled');
  };
  const totalPages = source.pageCount;
  const pages: { page: number; width: number; height: number; rotation: number }[] = [];
  const items: QuickItem[] = [];
  const occurrences = new Map<string, number>();
  const used = new Set<string>();
  for (let i = 0; i < totalPages; i++) {
    check();
    let captions: Caption[] = [];
    const page = i + 1;
    const { info, graphics } = await source.readQuickPage(i, check, (text, { box }) => {
      const unit = textScale(text, Math.min(box[2] - box[0], box[3] - box[1]) / 60);
      const lines = textLines(text, unit);
      ({ captions } = captionsFromLines(lines, unit, lineLeading(lines, unit), []));
      return captions.length > 0;
    });
    check();
    const { box, userUnit, rotation } = info;
    const width = (box[2] - box[0]) * userUnit;
    const height = (box[3] - box[1]) * userUnit;
    pages.push({ page, width, height, rotation });
    onPage?.({ ...info, pageIndex: i });
    const painted: Box[] = [];
    for (const rect of graphics) {
      const cropped = cropBox(rect, info);
      if (cropped) painted.push(cropped);
    }
    const first = items.length;
    for (const { identity, text, rect } of captions) {
      const { kind, label } = identity;
      const key = paperCaptionKey(label);
      const captionBox = cropBox(rect, info);
      if (!captionBox) continue;
      const base = `${kind === 'figure' ? 'fig' : 'tab'}-${key}`;
      const prior = occurrences.get(base) ?? 0;
      const candidate = prior ? `${base}-p${page}` : base;
      const id = used.has(candidate) ? `${candidate}-${prior + 1}` : candidate;
      occurrences.set(base, prior + 1);
      used.add(id);
      const subjectBox = subjectFor(captionBox, kind, painted, width, height);
      const noun = /^\s*[图表]/u.test(text)
        ? kind === 'figure'
          ? '图'
          : '表'
        : kind === 'figure'
          ? 'Figure'
          : 'Table';
      items.push({
        id,
        kind,
        page,
        label: `${noun} ${key}`,
        subjectBox,
        captionBox,
        captionText: text,
        footnoteBoxes: [],
        footnoteText: '',
        subpanels: [],
        mentions: [],
        confidence: subjectBox ? 0.5 : 0.25,
        flags: subjectBox ? [] : ['missing-subject', 'needs-review'],
      });
    }
    progress?.({ phase: 'indexing', page, totalPages, partialItems: items.slice(first) });
  }
  check();
  return {
    schemaVersion: '1.0',
    mode: 'quick',
    engineVersion: QUICK_ENGINE_VERSION,
    docHash: hash,
    pages,
    items,
  } as const;
}
