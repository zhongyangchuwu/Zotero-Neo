import {
  documentRect,
  record,
  type DocumentRect,
} from '../../../packages/pdf-figures/src/contracts.js';
import { nativeBlocks } from '../../document-analysis/native';
import { recognizeIdentifiers } from '../../identifiers';
import { analysisPDF } from '../../platform/document-analysis';
import { isDeadObject, nativeObjectIdentity } from '../../platform/cross-compartment';
import type { PdfWindow, ReaderRuntime } from './contracts';
import { readerIsClosed } from './host';
import type { NativePdfWindow, NativeReaderRuntime } from './private-types';
import { readerPresentationView } from './presentation';
import { structuredDocumentData } from './structured-document';
import type {
  ReaderCitationOccurrence,
  ReaderReferenceSnapshot,
  ReaderReferenceEntry,
  ReaderReferenceLocation,
} from './reference-contracts';

type PageAnchor = { readonly pageIndex: number; readonly rect: DocumentRect };

function copyRects(value: unknown): DocumentRect[] | null {
  if (!Array.isArray(value)) return null;
  const rects: DocumentRect[] = [];
  for (const fragment of value) {
    const rect = documentRect(fragment);
    if (!rect) return null;
    rects.push([...rect]);
  }
  return rects;
}

function referenceLocation(value: unknown): ReaderReferenceLocation | null {
  const position = record(value);
  const pageIndex = position?.pageIndex;
  if (typeof pageIndex !== 'number' || !Number.isInteger(pageIndex) || pageIndex < 0) return null;
  const rects = copyRects(position?.rects);
  if (!rects?.length) return null;
  if (position?.nextPageRects === undefined) return { pageIndex, rects };
  const nextPageRects = copyRects(position.nextPageRects);
  return nextPageRects && { pageIndex, rects, nextPageRects };
}

function locationID({ pageIndex, rects, nextPageRects }: ReaderReferenceLocation): string {
  return JSON.stringify([pageIndex, rects, nextPageRects]);
}

function charsText(value: unknown, first = 0, end?: number): string {
  if (!Array.isArray(value)) return '';
  let text = '';
  for (let index = first; index < (end ?? value.length); index++) {
    const char = record(value[index]);
    text += typeof char?.u === 'string' ? char.u : typeof char?.c === 'string' ? char.c : '';
    if (char?.spaceAfter) text += ' ';
  }
  return text.trim();
}

function referenceText(reference: Readonly<Record<string, unknown>>): string {
  if (Array.isArray(reference.textParts)) {
    const parts = reference.textParts
      .map((part) => record(part)?.text)
      .filter((part): part is string => typeof part === 'string');
    if (parts.length) return parts.join('').trim();
  }
  return typeof reference.text === 'string' ? reference.text.trim() : charsText(reference.chars);
}

function referenceEntry(
  id: string,
  label: string,
  text: string,
  location: ReaderReferenceLocation,
): ReaderReferenceEntry {
  const identifiers = recognizeIdentifiers(text);
  return {
    id,
    label,
    text,
    location,
    doi: identifiers.find((identifier) => identifier.kind === 'doi')?.value ?? null,
    arxivID: identifiers.find((identifier) => identifier.kind === 'arxiv')?.value ?? null,
  };
}

function context(chars: unknown, word: unknown): string {
  if (!Array.isArray(chars) || !Array.isArray(word) || !word.length) return charsText(word);
  const first = record(word[0])?.offset;
  const last = record(word[word.length - 1])?.offset;
  if (
    typeof first !== 'number' ||
    typeof last !== 'number' ||
    !Number.isInteger(first) ||
    !Number.isInteger(last) ||
    first < 0 ||
    last < first ||
    last >= chars.length
  )
    return charsText(word);
  return charsText(chars, Math.max(0, first - 100), Math.min(chars.length, last + 101));
}
function blockText(value: unknown): string {
  const node = record(value);
  if (typeof node?.text === 'string') return node.text;
  return Array.isArray(node?.content) ? node.content.map(blockText).join('') : '';
}

/** Recover observed numbered entries; a contiguous list cannot prove that no entries were omitted. */
function supplementBibliography(
  blocks: readonly unknown[],
  anchorsByBlock: ReadonlyMap<number, readonly PageAnchor[]>,
  entries: Map<string, ReaderReferenceEntry>,
): boolean {
  let heading = -1;
  for (const [index, value] of blocks.entries()) {
    const block = record(value);
    if (
      block?.type !== 'heading' ||
      !/^(references|bibliography|参考文献)\s*:?$/i.test(blockText(block).trim())
    )
      continue;
    if (heading !== -1) return false;
    heading = index;
  }
  if (heading === -1) return false;
  const unmatched = new Set(entries.keys());
  let group: { label: string; text: string; anchors: PageAnchor[] } | undefined;
  let count = 0;
  let valid = true;
  const finish = (): void => {
    const first = group?.anchors[0];
    if (!group || !first) return;
    const { pageIndex, rect: anchor } = first;
    let match: ReaderReferenceEntry | undefined;
    for (const entry of entries.values()) {
      if (
        entry.label !== group.label ||
        entry.location.pageIndex !== pageIndex ||
        !entry.location.rects.some(
          (rect) =>
            rect[0] < anchor[2] &&
            anchor[0] < rect[2] &&
            rect[1] < anchor[3] &&
            anchor[1] < rect[3],
        )
      )
        continue;
      if (match) {
        valid = false;
        return;
      }
      match = entry;
    }
    if (match) {
      unmatched.delete(match.id);
      return;
    }
    const rects: DocumentRect[] = [];
    const nextPageRects: DocumentRect[] = [];
    for (const fragment of group.anchors) {
      if (fragment.pageIndex === pageIndex) rects.push(fragment.rect);
      else if (fragment.pageIndex === pageIndex + 1) nextPageRects.push(fragment.rect);
      else valid = false;
    }
    const location = nextPageRects.length
      ? { pageIndex, rects, nextPageRects }
      : { pageIndex, rects };
    const id = locationID(location);
    // Conflicting native evidence remains authoritative, even when both claims share an anchor.
    if (entries.has(id)) valid = false;
    else entries.set(id, referenceEntry(id, group.label, group.text, location));
  };
  for (let index = heading + 1; index < blocks.length; index++) {
    const block = record(blocks[index]);
    if (block?.type === 'heading') break;
    if (block?.flowClass === 'excluded') continue;
    if (block?.type !== 'paragraph') {
      valid = false;
      break;
    }
    const text = blockText(block).trim();
    if (!text) continue;
    const label = /^(?:\[(\d+)\]|(\d+)\.)\s*/.exec(text);
    if (label) {
      finish();
      const number = label[1] ?? label[2];
      if (Number(number) !== ++count) valid = false;
      group = { label: number, text: '', anchors: [] };
    }
    if (!group) {
      valid = false;
      break;
    }
    group.text = group.text ? `${group.text} ${text}` : text;
    const anchors = anchorsByBlock.get(index);
    if (!anchors) {
      valid = false;
      break;
    }
    for (const anchor of anchors) group.anchors.push(anchor);
  }
  finish();
  return count > 0 && valid && unmatched.size === 0;
}

function loadedPdfFingerprint(bytes: Uint8Array): string {
  const classes = Components.classes as unknown as Record<
    string,
    {
      createInstance(iid: unknown): {
        init(algorithm: number): void;
        update(bytes: Uint8Array, length: number): void;
        finish(base64: boolean): string;
        readonly MD5: number;
      };
    }
  >;
  const interfaces = Components.interfaces as unknown as { nsICryptoHash: unknown };
  const hash = classes['@mozilla.org/security/hash;1'].createInstance(interfaces.nsICryptoHash);
  hash.init(hash.MD5);
  const nativeBytes = nativeObjectIdentity(bytes);
  hash.update(nativeBytes, nativeBytes.length);
  let hex = '';
  for (const char of hash.finish(false)) hex += char.charCodeAt(0).toString(16).padStart(2, '0');
  return hex;
}

/** Read native whole-document overlays; no content-realm objects leave this boundary. */
export async function readReaderReferenceDocument(
  reader: ReaderRuntime,
  isCurrent: () => boolean,
  window: PdfWindow,
): Promise<ReaderReferenceSnapshot> {
  const itemID = reader.itemID;
  const internal = (reader as NativeReaderRuntime)._internalReader;
  const primaryView = readerPresentationView(reader, true);
  const primary = primaryView?._iframeWindow === window;
  const presentation = primary ? primaryView : readerPresentationView(reader, false);
  const document = window.document;
  const view = primary ? internal?._primaryView : internal?._secondaryView;
  const pdfWindow = view?._iframeWindow as NativePdfWindow | undefined;
  if (!pdfWindow || isDeadObject(pdfWindow) || pdfWindow.closed)
    throw new Error('PDF reference source unavailable');
  const pdfDocument = pdfWindow.document;
  const pdf = pdfWindow.PDFViewerApplication?.pdfDocument;
  let retired = false;
  const current = (): boolean => {
    if (retired) return false;
    retired = !(
      isCurrent() &&
      !isDeadObject(reader) &&
      !readerIsClosed(reader) &&
      !isDeadObject(window) &&
      !window.closed &&
      reader.itemID === itemID &&
      (reader as NativeReaderRuntime)._internalReader === internal &&
      readerPresentationView(reader, primary) === presentation &&
      presentation?._iframeWindow === window &&
      window.document === document &&
      (primary ? internal?._primaryView : internal?._secondaryView) === view &&
      view?._iframeWindow === pdfWindow &&
      !isDeadObject(pdfWindow) &&
      !pdfWindow.closed &&
      pdfWindow.document === pdfDocument &&
      pdfWindow.PDFViewerApplication?.pdfDocument === pdf
    );
    return !retired;
  };
  if (!itemID || !pdf?.getProcessedData || !pdf.getData || !current())
    throw new Error('PDF reference source unavailable');
  const source = await analysisPDF(itemID);
  if (!current()) throw new Error('Reference analysis cancelled');
  {
    const bytes = await pdf.getData();
    if (!current()) throw new Error('Reference analysis cancelled');
    if (loadedPdfFingerprint(bytes) !== source.fingerprint)
      throw new Error('PDF reference source changed');
  }
  const data = record(await pdf.getProcessedData());
  if (!current()) throw new Error('Reference analysis cancelled');
  const pages = record(data?.pages);
  if (!pages) throw new Error('PDF reference data unavailable');
  const entries = new Map<string, ReaderReferenceEntry>();
  const occurrences = new Map<string, ReaderCitationOccurrence>();
  const referenceIDsByObject = new Map<object, string>();
  for (const page of Object.values(pages)) {
    const pageData = record(page);
    if (!Array.isArray(pageData?.overlays)) continue;
    for (const value of pageData.overlays) {
      const overlay = record(value);
      if (
        !overlay ||
        (overlay.type !== 'reference' && overlay.type !== 'citation') ||
        !Array.isArray(overlay.references)
      )
        continue;
      const referenceIDs = new Set<string>();
      for (const value of overlay.references) {
        const reference = record(value);
        if (!reference) continue;
        let id = referenceIDsByObject.get(reference);
        if (id === undefined) {
          const position = referenceLocation(reference.position);
          const text = position && referenceText(reference);
          if (!position || !text) continue;
          id = locationID(position);
          if (!entries.has(id)) {
            const label = reference.index;
            entries.set(
              id,
              referenceEntry(
                id,
                typeof label === 'number' || typeof label === 'string' ? String(label) : '',
                text,
                position,
              ),
            );
          }
          referenceIDsByObject.set(reference, id);
        }
        referenceIDs.add(id);
      }
      if (overlay.type !== 'citation' || !referenceIDs.size) continue;
      const position = referenceLocation(overlay.position);
      if (!position) continue;
      const id = locationID(position);
      const previous = occurrences.get(id);
      occurrences.set(id, {
        id,
        referenceIDs: previous
          ? [...new Set([...previous.referenceIDs, ...referenceIDs])]
          : [...referenceIDs],
        text: charsText(overlay.word),
        context: context(pageData.chars, overlay.word),
        location: position,
      });
    }
  }
  let blocks: readonly unknown[] | null = null;
  try {
    const structured = await structuredDocumentData(itemID, current);
    if (record(record(structured?.metadata)?.source)?.hash === source.fingerprint)
      blocks = structured?.blocks ?? null;
  } catch {
    // Native references remain usable when structured analysis is unavailable.
  }
  if (!current()) throw new Error('Reference analysis cancelled');
  let bibliographyCoverage: ReaderReferenceSnapshot['document']['bibliographyCoverage'] = 'partial';
  if (blocks) {
    const anchorsByBlock = new Map<number, readonly PageAnchor[]>();
    const textByPage = new Map<number, { order: number; rect: DocumentRect }[]>();
    for (const { order, kind, parts } of nativeBlocks(blocks)) {
      anchorsByBlock.set(order, parts);
      if (kind !== 'text') continue;
      for (const { pageIndex, rect } of parts) {
        const list = textByPage.get(pageIndex);
        if (list) list.push({ order, rect });
        else textByPage.set(pageIndex, [{ order, rect }]);
      }
    }
    if (supplementBibliography(blocks, anchorsByBlock, entries)) bibliographyCoverage = 'numbered';
    for (const [id, occurrence] of occurrences) {
      const rect = occurrence.location.rects[0];
      const x = (rect[0] + rect[2]) / 2;
      const y = (rect[1] + rect[3]) / 2;
      let order: number | undefined;
      for (const {
        order: candidate,
        rect: [left, bottom, right, top],
      } of textByPage.get(occurrence.location.pageIndex) ?? []) {
        if (x < left || x > right || y < bottom || y > top) continue;
        if (order !== undefined && order !== candidate) {
          order = undefined;
          break;
        }
        order = candidate;
      }
      if (order !== undefined) {
        const text = blockText(blocks[order]).trim();
        if (text) occurrences.set(id, { ...occurrence, context: text });
      }
    }
  }
  const validate = async (): Promise<boolean> => {
    if (!current()) return false;
    try {
      if (!(await source.isCurrent())) retired = true;
    } catch {
      retired = true;
    }
    return current();
  };
  if (!(await validate())) throw new Error('Reference analysis cancelled');
  return {
    document: {
      attachmentID: itemID,
      sourceID: source.fingerprint,
      bibliographyCoverage,
      entries: [...entries.values()],
      occurrences: [...occurrences.values()],
    },
    isCurrent: current,
    validate,
  };
}
