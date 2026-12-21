import {
  documentRect,
  record,
  documentRegionFlow,
  type DocumentRect,
  type DocumentRegion,
  type DocumentRegionKind,
} from '@zotero-neo/pdf-figures/source/contracts.js';

const NATIVE_KINDS: Readonly<Record<string, DocumentRegionKind>> = {
  paragraph: 'text',
  heading: 'heading',
  caption: 'caption',
  image: 'image',
  table: 'table',
  math: 'formula',
  list: 'list',
  preformatted: 'code',
  note: 'footnote',
  blockquote: 'text',
};

function blockText(value: unknown): string {
  const node = record(value);
  if (typeof node?.text === 'string') return node.text;
  if (!Array.isArray(node?.content)) return '';
  return node.content
    .map(blockText)
    .join(node.content.every((part) => typeof record(part)?.text === 'string') ? '' : '\n');
}

/** Reject the entire block if any part is malformed, even one on a later page. */
export function* nativeBlocks(blocks: readonly unknown[], only?: DocumentRegionKind) {
  blockLoop: for (const [order, value] of blocks.entries()) {
    const block = record(value);
    if (!block) continue;
    const kind =
      block.reference === true ? 'references' : (NATIVE_KINDS[String(block.type)] ?? 'other');
    if (only && kind !== only) continue;
    const anchors = record(block.anchor)?.pageRects;
    if (!Array.isArray(anchors) || !anchors.length) continue;
    const parts: { pageIndex: number; rect: DocumentRect }[] = [];
    for (const anchor of anchors) {
      if (!Array.isArray(anchor) || anchor.length !== 5) continue blockLoop;
      const pageIndex: unknown = anchor[0];
      const rect = documentRect(anchor.slice(1));
      if (typeof pageIndex !== 'number' || !Number.isInteger(pageIndex) || pageIndex < 0 || !rect)
        continue blockLoop;
      parts.push({ pageIndex, rect });
    }
    const flow: DocumentRegion['flow'] =
      block.flowClass === 'excluded' || block.flowClass === 'auxiliary'
        ? block.flowClass
        : documentRegionFlow(kind);
    yield { order, parts, kind, text: blockText(block), flow };
  }
}

/** Project native blocks without exposing their content-realm identities or inventing anchors. */
export function nativeDocumentRegions(blocks: readonly unknown[]): readonly DocumentRegion[] {
  const regions: DocumentRegion[] = [];
  for (const { order, parts, kind, text, flow } of nativeBlocks(blocks)) {
    const sourceBlock = { id: `native:${order}`, order };
    for (const [part, { pageIndex, rect }] of parts.entries()) {
      regions.push({
        id: `${sourceBlock.id}:${part}`,
        sourceBlock,
        kind,
        pageIndex,
        rect,
        text,
        format: 'text',
        flow,
        anchorPrecision: 'region',
      });
    }
  }
  return regions;
}
