// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { visualLabel } from '../../src/core/visual-label';
import type { NotePlan, NoteVisual } from '../../src/core/visual-library';
import { visualNoteMarkup, type EmbeddedVisual } from '../../src/core/visual-note-markup';
import { createVisualNote } from '../../src/platform/visual-notes';

afterEach(() => vi.unstubAllGlobals());

const panel: NoteVisual = {
  attachmentID: 1,
  paper: {
    id: 'paper-a',
    hash: 'a',
    title: 'Image reconstruction',
    author: 'Lin',
    year: '2024',
    venue: '',
    collections: [],
    tags: [],
    items: [],
  },
  item: {
    id: 'figure-2',
    kind: 'figure',
    label: '图 2',
    pageIndex: 7,
    subjectBox: [13, 42, 510, 721],
    captionBox: null,
    caption: '图 2：第一行\nFig. 2: Condition A < B & C.',
    subpanels: [{ label: '（c）', box: [243, 410, 510, 565] }],
    footnoteBoxes: [],
    footnotes: [],
    mentions: [],
    flags: [],
  },
  panel: '（c）',
  box: [243, 410, 510, 565],
};

const table: NoteVisual = {
  ...panel,
  attachmentID: 2,
  paper: {
    ...panel.paper,
    id: 'paper-b',
    hash: 'b',
    title: 'Baseline comparison',
    author: 'Ito',
    year: '2018',
  },
  item: {
    ...panel.item,
    id: 'table-7',
    kind: 'table',
    label: 'Table 7',
    pageIndex: 2,
    caption: 'Table VII. Measured precision\nComplete second line.',
    subpanels: [],
    footnotes: ['a. Measured with <noise>\nb. Mean ± standard deviation.', ''],
    mentions: [
      {
        pageIndex: 3,
        boxes: [],
        text: 'Table VII',
        context: 'Surrounding prose',
        sentence: 'As shown in Table VII, rate < 1.',
      },
      { pageIndex: 3, boxes: [], text: 'Table VII', context: 'As shown in Table VII,\nrate < 1.' },
      { pageIndex: 6, boxes: [], text: 'Table VII', context: 'As shown in Table VII, rate < 1.' },
      {
        pageIndex: 7,
        boxes: [],
        text: 'Table VII',
        context: 'The second run in Table VII was stable.',
      },
      { pageIndex: 8, boxes: [], text: 'Table VII', context: 'Table VII' },
    ],
  },
  panel: undefined,
  box: [30, 223, 424, 620],
};

const lin: EmbeddedVisual = {
  key: 'PNG"<one>',
  attachmentURI: 'http://zotero.org/users/local/abc/items/PDF1',
  citation: {
    uris: ['http://zotero.org/users/local/abc/items/LIN'],
    title: `Lin's <Reconstruction> & "Results"`,
    itemData: { id: 'lin', type: 'article-journal', title: `Lin's <Reconstruction> & "Results"` },
  },
};

const ito: EmbeddedVisual = {
  key: 'PNG2',
  attachmentURI: 'http://zotero.org/groups/999/items/PDF2',
  citation: {
    uris: ['http://zotero.org/groups/999/items/ITO'],
    title: 'Baseline comparison',
    itemData: { id: 'ito', type: 'article-journal', title: 'Baseline comparison' },
  },
};

function noteDocument(plan: NotePlan, images: ReadonlyMap<NoteVisual, EmbeddedVisual>): Document {
  return new DOMParser().parseFromString(visualNoteMarkup(plan, images), 'text/html');
}

function elements(doc: Document, selector: string) {
  return [...doc.querySelectorAll(selector)] as Element[];
}

function attributeJSON(node: Element | null, name: string): unknown {
  return JSON.parse(decodeURIComponent(node!.getAttribute(name)!));
}

const summary = (visual: NoteVisual): NotePlan => ({
  rows: [{ name: '', entries: [visual] }],
  discussion: true,
  footnotes: true,
});

describe('visual note headings and content', () => {
  it('keeps equation code literal beside its navigable image and exports offline without a transcription', () => {
    const equation: NoteVisual = {
      ...panel,
      panel: undefined,
      box: panel.item.subjectBox!,
      item: { ...panel.item, kind: 'equation', label: 'Eq. (2)', caption: '', subpanels: [] },
    };
    const latex = 'x < y & z \\\\ \\n <img src=\"unexpected\">';
    const doc = noteDocument(summary(equation), new Map([[equation, { ...lin, latex }]]));
    expect(doc.querySelector('pre code')?.textContent).toBe(latex);
    expect(doc.querySelectorAll('img')).toHaveLength(1);
    expect(attributeJSON(doc.querySelector('img'), 'data-annotation')).toMatchObject({
      position: { pageIndex: 7, rects: [equation.box] },
    });
    const without = noteDocument(summary(equation), new Map([[equation, lin]]));
    expect(without.querySelector('pre')).toBeNull();
    expect(without.querySelector('img')?.getAttribute('data-attachment-key')).toBe(lin.key);
  });

  it('restores only the matching anchored Roman numeral and preserves independent labels', () => {
    expect(visualLabel(table.item)).toBe('Table VII');
    for (const caption of [
      'Table C. Different number.',
      'In Table VII we observed…',
      'Table IIX. Not Roman.',
    ]) {
      expect(visualLabel({ ...table.item, caption })).toBe('Table 7');
    }
    expect(visualLabel({ ...table.item, label: 'Table IV' })).toBe('Table IV');
    expect(visualLabel(panel.item, panel.panel)).toBe('图 2(c)');
    expect(visualLabel({ ...panel.item, label: '图 2(c)' }, '(c)')).toBe('图 2(c)');
    expect(visualLabel({ ...panel.item, kind: 'equation', label: '4' })).toBe('Equation 4');
  });

  it('stores the selected panel geometry and page without an annotation ID and escapes note content', () => {
    const doc = noteDocument(summary(panel), new Map([[panel, lin]]));
    const image = doc.querySelector('img');
    expect(doc.querySelector('h1')?.textContent).toBe('图 2(c)');
    expect(doc.querySelector('div')?.getAttribute('data-schema-version')).toBe('9');
    expect(image?.getAttribute('data-attachment-key')).toBe(lin.key);
    expect(image?.getAttribute('src')).toBeNull();
    expect(attributeJSON(image, 'data-annotation')).toEqual({
      attachmentURI: lin.attachmentURI,
      color: '#d2d8e2',
      pageLabel: '8',
      position: { pageIndex: 7, rects: [[243, 410, 510, 565]] },
    });
    expect(doc.querySelector('img + p')?.innerHTML).toBe(
      '图 2：第一行<br>Fig. 2: Condition A &lt; B &amp; C.',
    );
    expect(doc.querySelector('.citation')?.parentElement?.textContent).toContain(
      lin.citation.title,
    );
    expect(doc.querySelector('one, reconstruction')).toBeNull();
  });

  it('retains all caption and footnote lines and quotes distinct discussion sentences with pages', () => {
    const images = new Map([[table, ito]]);
    const plan = summary(table);
    const doc = noteDocument(plan, images);
    expect(doc.querySelector('img + p')?.innerHTML).toBe(
      'Table VII. Measured precision<br>Complete second line.',
    );
    expect(doc.querySelector('p:has(strong) + p')?.innerHTML).toBe(
      'a. Measured with &lt;noise&gt;<br>b. Mean ± standard deviation.',
    );
    expect(elements(doc, 'li').map((li) => li.textContent)).toEqual([
      '“As shown in Table VII, rate < 1.” (pp. 4, 7)',
      '“The second run in Table VII was stable.” (p. 8)',
    ]);
    const captionOnly = noteDocument({ ...plan, discussion: false, footnotes: false }, images);
    expect(captionOnly.body.textContent).toContain('Complete second line.');
    expect(captionOnly.body.textContent).not.toContain('Measured with');
    expect(captionOnly.body.textContent).not.toContain('The second run');
  });
});

it('preserves comparison dimension and source order, with one stored citation record per source', () => {
  const doc = noteDocument(
    {
      reviewTitle: 'Results <script>review</script>',
      rows: [
        { name: 'B & C', entries: [table, panel] },
        { name: 'A: panel <c>', entries: [panel] },
      ],
      discussion: false,
      footnotes: false,
    },
    new Map([
      [panel, lin],
      [table, ito],
    ]),
  );
  expect(elements(doc, 'h1,h2,h3').map((node) => [node.tagName, node.textContent])).toEqual([
    ['H1', 'Results <script>review</script>'],
    ['H2', 'B & C'],
    ['H3', 'Table VII'],
    ['H3', '图 2(c)'],
    ['H2', 'A: panel <c>'],
    ['H3', '图 2(c)'],
  ]);
  expect(doc.querySelector('script,c')).toBeNull();
  expect(attributeJSON(doc.querySelector('div'), 'data-citation-items')).toEqual([
    { uris: ito.citation.uris, itemData: ito.citation.itemData },
    { uris: lin.citation.uris, itemData: lin.citation.itemData },
  ]);
  expect(elements(doc, '.citation').map((node) => attributeJSON(node, 'data-citation'))).toEqual([
    { citationItems: [{ uris: ito.citation.uris, locator: '3' }], properties: {} },
    { citationItems: [{ uris: lin.citation.uris, locator: '8' }], properties: {} },
    { citationItems: [{ uris: lin.citation.uris, locator: '8' }], properties: {} },
  ]);
  expect(elements(doc, 'img').map((node) => node.getAttribute('data-attachment-key'))).toEqual([
    ito.key,
    lin.key,
    lin.key,
  ]);
});

it('erases the incomplete note if cancellation arrives as its first image is stored', async () => {
  const controller = new AbortController();
  const cancelled = new Error('Cancelled after import');
  const persisted = new Set<number>();
  const publish = vi.fn();
  const pdf = {
    id: panel.attachmentID,
    libraryID: 1,
    library: { editable: true, filesEditable: true },
    isPDFAttachment: () => true,
    getDisplayTitle: () => lin.citation.title,
  };
  vi.stubGlobal('Zotero', {
    Items: { getAsync: async () => pdf },
    Item: class {
      id: number | undefined;
      async saveTx() {
        this.id = 51;
        persisted.add(this.id);
      }
      async eraseTx() {
        persisted.delete(this.id!);
      }
    },
    URI: { getItemURI: () => lin.attachmentURI },
    Utilities: { Item: { itemToCSLJSON: () => lin.citation.itemData } },
    Notifier: { Queue: class {}, commit: publish },
    Attachments: {
      async importEmbeddedImage() {
        controller.abort(cancelled);
        return { key: lin.key };
      },
    },
  });
  await expect(
    createVisualNote(
      window,
      summary(panel),
      async () => new Blob(['raster'], { type: 'image/png' }),
      controller.signal,
    ),
  ).rejects.toBe(cancelled);
  expect(persisted).toEqual(new Set());
  expect(publish).not.toHaveBeenCalled();
});
