import { PAPER_ANALYSIS_VERSION, QUICK_ENGINE_VERSION } from '../core/paper-port';
import release from '../core/paper-engine-release.json';

export const SHA256 = /^[0-9a-f]{64}$/;

export function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

export function onlyKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  return Object.keys(value).every((key) => keys.includes(key));
}

const text = (value: unknown): value is string => typeof value === 'string';
const nonempty = (value: unknown) => text(value) && value.length > 0;
const integer = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
const kind = (value: unknown) => value === 'figure' || value === 'table' || value === 'equation';

function list(value: unknown, valid: (entry: unknown) => boolean): value is unknown[] {
  if (!Array.isArray(value)) return false;
  for (const entry of value) if (!valid(entry)) return false;
  return true;
}

function box(value: unknown): boolean {
  return (
    Array.isArray(value) &&
    value.length === 4 &&
    value.every(Number.isFinite) &&
    value[0] < value[2] &&
    value[1] < value[3]
  );
}

const nullableBox = (value: unknown) => value === null || box(value);

function subpanel(value: unknown): boolean {
  const row = record(value);
  return (
    !!row &&
    onlyKeys(row, ['label', 'box', 'caption']) &&
    text(row.label) &&
    (row.caption === undefined || text(row.caption)) &&
    box(row.box)
  );
}

function visual(value: unknown, count: number, expectedId?: string): boolean {
  const row = record(value);
  return (
    !!row &&
    onlyKeys(row, [
      'id',
      'kind',
      'label',
      'pageIndex',
      'subjectBox',
      'captionBox',
      'caption',
      'footnoteBoxes',
      'footnotes',
      'subpanels',
      'mentions',
      'flags',
    ]) &&
    nonempty(row.id) &&
    (expectedId === undefined || row.id === expectedId) &&
    kind(row.kind) &&
    nonempty(row.label) &&
    integer(row.pageIndex) &&
    row.pageIndex < count &&
    nullableBox(row.subjectBox) &&
    nullableBox(row.captionBox) &&
    text(row.caption) &&
    list(row.footnoteBoxes, box) &&
    list(row.footnotes, text) &&
    list(row.subpanels, subpanel) &&
    list(row.flags, text) &&
    (row.mentions === undefined ||
      list(row.mentions, (entry) => {
        const mention = record(entry);
        return (
          !!mention &&
          onlyKeys(mention, ['pageIndex', 'boxes', 'text', 'context', 'sentence']) &&
          integer(mention.pageIndex) &&
          mention.pageIndex < count &&
          list(mention.boxes, box) &&
          mention.boxes.length > 0 &&
          text(mention.text) &&
          text(mention.context) &&
          (mention.sentence === undefined || text(mention.sentence))
        );
      }))
  );
}

// The frozen engine stores one-based pages and unrotated, top-left CropBox points.
// Keep the raw index separate from the Reader's zero-based edit coordinates.
function validEngineIndex(
  row: Record<string, unknown>,
  hash: string,
  allowPrevious: boolean,
): boolean {
  const quick = row.mode === 'quick';
  const current = row.engineVersion === release.engineVersion;
  if (
    row.schemaVersion !== '1.0' ||
    (quick
      ? row.engineVersion !== QUICK_ENGINE_VERSION
      : (row.mode !== undefined && row.mode !== 'precise') ||
        (!current &&
          !(
            allowPrevious &&
            text(row.engineVersion) &&
            (row.engineVersion === 'v4.1' ||
              row.engineVersion === 'v4.2' ||
              /^4\.\d+\.\d+$/u.test(row.engineVersion))
          ))) ||
    row.docHash !== hash ||
    !onlyKeys(row, ['schemaVersion', 'mode', 'engineVersion', 'docHash', 'pages', 'items']) ||
    !Array.isArray(row.pages) ||
    !row.pages.length
  )
    return false;
  const positive = (n: unknown) => typeof n === 'number' && Number.isFinite(n) && n > 0;
  for (const [i, value] of row.pages.entries()) {
    const page = record(value);
    if (
      !page ||
      page.page !== i + 1 ||
      !positive(page.width) ||
      !positive(page.height) ||
      !integer(page.rotation) ||
      ![0, 90, 180, 270].includes(page.rotation) ||
      !onlyKeys(page, ['page', 'width', 'height', 'rotation'])
    )
      return false;
  }
  const count = row.pages.length;
  const pageNumber = (p: unknown) => integer(p) && p > 0 && p <= count;
  const seen = new Set<string>();
  return list(row.items, (value) => {
    const item = record(value);
    if (!item || !text(item.id) || !item.id || seen.has(item.id)) return false;
    seen.add(item.id);
    return (
      onlyKeys(item, [
        'id',
        'kind',
        'page',
        'label',
        'subjectBox',
        'captionBox',
        'captionText',
        'footnoteBoxes',
        'footnoteText',
        'subpanels',
        'mentions',
        'confidence',
        'flags',
      ]) &&
      pageNumber(item.page) &&
      kind(item.kind) &&
      (item.label === null || text(item.label)) &&
      (quick ? item.kind !== 'equation' && nullableBox(item.subjectBox) : box(item.subjectBox)) &&
      nullableBox(item.captionBox) &&
      text(item.captionText) &&
      list(item.footnoteBoxes, box) &&
      text(item.footnoteText) &&
      Number.isFinite(item.confidence) &&
      list(item.flags, text) &&
      list(item.subpanels, (value) => {
        const panel = record(value);
        return (
          !!panel &&
          onlyKeys(panel, ['label', 'box', 'captionText']) &&
          text(panel.label) &&
          box(panel.box) &&
          text(panel.captionText)
        );
      }) &&
      ((!quick && !current && item.kind === 'equation' && item.mentions === undefined) ||
        list(item.mentions, (value) => {
          const mention = record(value);
          return (
            !!mention &&
            onlyKeys(mention, ['page', 'matchText', 'matchBox', 'contextSentence']) &&
            pageNumber(mention.page) &&
            text(mention.matchText) &&
            box(mention.matchBox) &&
            text(mention.contextSentence)
          );
        }))
    );
  });
}

export function validIndex(value: unknown, docHash: string, allowDetectorRecords = false): boolean {
  const row = record(value);
  if (row && ('schemaVersion' in row || 'engineVersion' in row))
    return validEngineIndex(row, docHash, allowDetectorRecords);
  if (row?.version !== 1) {
    // Stored detector outputs can also be opened by the workbench's version adapter.
    return (
      allowDetectorRecords &&
      (row?.docHash === undefined || row.docHash === docHash) &&
      list(Array.isArray(value) ? value : (row?.items ?? row?.figures ?? row?.records), (entry) => {
        const item = record(entry);
        return !!item && kind(item.kind) && nonempty(item.label) && integer(item.pageIndex);
      })
    );
  }
  if (
    !onlyKeys(row, ['version', 'docHash', 'pages', 'items']) ||
    row.docHash !== docHash ||
    !Array.isArray(row.pages) ||
    !row.pages.length
  ) {
    return false;
  }
  for (const [index, entry] of row.pages.entries()) {
    const page = record(entry);
    if (
      !page ||
      !onlyKeys(page, ['pageIndex', 'box', 'rotation', 'userUnit']) ||
      (page.userUnit !== undefined &&
        (typeof page.userUnit !== 'number' ||
          !Number.isFinite(page.userUnit) ||
          page.userUnit <= 0)) ||
      page.pageIndex !== index ||
      !box(page.box) ||
      typeof page.rotation !== 'number' ||
      ![0, 90, 180, 270].includes(page.rotation)
    )
      return false;
  }
  const count = row.pages.length;
  const ids = new Set<unknown>();
  return list(row.items, (entry) => {
    if (!visual(entry, count)) return false;
    const id = record(entry)!.id;
    if (ids.has(id)) return false;
    ids.add(id);
    return true;
  });
}

export function validOverrides(value: unknown, docHash: string): boolean {
  const row = record(value);
  if (
    row?.version !== 1 ||
    row.docHash !== docHash ||
    !onlyKeys(row, ['version', 'docHash', 'entries'])
  )
    return false;
  const ids = new Set<string>();
  return list(row.entries, (entry) => {
    const change = record(entry);
    if (
      !change ||
      !onlyKeys(change, ['id', 'history']) ||
      !text(change.id) ||
      !change.id ||
      ids.has(change.id)
    )
      return false;
    const { id } = change;
    ids.add(id);
    return (
      list(change.history, (item) => item === null || visual(item, Infinity, id)) &&
      change.history.length > 0
    );
  });
}

export function validAnalysis(value: unknown): value is { text: string } {
  const row = record(value);
  if (
    row?.version !== PAPER_ANALYSIS_VERSION ||
    !onlyKeys(row, ['version', 'text', 'usage']) ||
    !text(row.text) ||
    row.text.length > 250_000
  )
    return false;
  if (row.usage === null) return true;
  const usage = record(row.usage);
  return (
    !!usage && onlyKeys(usage, ['input', 'output']) && integer(usage.input) && integer(usage.output)
  );
}

export function validFixture(value: unknown, docHash: string, page: number): boolean {
  const row = record(value);
  if (
    !row ||
    !onlyKeys(row, [
      'id',
      'sha256',
      'language',
      'completePages',
      'tags',
      'page_count',
      'checks',
      'unpaired',
    ]) ||
    row.sha256 !== docHash ||
    !nonempty(row.id) ||
    !nonempty(row.language) ||
    !integer(row.page_count) ||
    page >= row.page_count ||
    !list(row.tags, text) ||
    !Array.isArray(row.completePages) ||
    row.completePages.length !== 1 ||
    row.completePages[0] !== page
  ) {
    return false;
  }
  const commonKeys = [
    'id',
    'kind',
    'pageIndex',
    'rect',
    'captionRect',
    'text',
    'footnoteBoxes',
    'subpanels',
  ];
  const checkKeys = [...commonKeys, 'key', 'contentRect', 'complex', 'sideways', 'bilingual'];
  function item(value: unknown, paired: boolean): boolean {
    const entry = record(value);
    if (
      !entry ||
      !onlyKeys(entry, paired ? checkKeys : commonKeys) ||
      !nonempty(entry.id) ||
      !kind(entry.kind) ||
      entry.pageIndex !== page ||
      !(entry.text === null || text(entry.text)) ||
      !list(entry.footnoteBoxes, box) ||
      !list(entry.subpanels, subpanel)
    )
      return false;
    return paired
      ? box(entry.rect) &&
          box(entry.captionRect) &&
          entry.key === JSON.stringify([docHash, page, entry.id]) &&
          nullableBox(entry.contentRect) &&
          typeof entry.complex === 'boolean' &&
          typeof entry.sideways === 'boolean' &&
          typeof entry.bilingual === 'boolean'
      : nullableBox(entry.rect) &&
          nullableBox(entry.captionRect) &&
          (entry.rect === null || entry.captionRect === null);
  }
  return (
    list(row.checks, (entry) => item(entry, true)) &&
    list(row.unpaired, (entry) => item(entry, false))
  );
}
