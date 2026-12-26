import { describe, expect, it } from 'vitest';
import { layoutLibrary, visibleLibraryTiles } from '../../packages/reader-ui/library-layout';
import {
  filterLibrary,
  libraryExcerpts,
  libraryFacets,
  libraryQuery,
  paperDetails,
  paperTitle,
  type LibraryFilters,
} from '../../packages/reader-ui/library-search';
import type { VisualItem } from '../../packages/reader-ui/model';
import type { LibraryPaper } from '../../src/core/visual-library';

const filters: LibraryFilters = { collection: '', tag: '', from: null, to: null, kind: '' };

function item(id: string, fields: Partial<VisualItem> = {}): VisualItem {
  return {
    id,
    kind: 'figure',
    label: 'Figure 1',
    pageIndex: 3,
    subjectBox: [0, 0, 100, 80],
    captionBox: null,
    caption: '',
    footnoteBoxes: [],
    footnotes: [],
    mentions: [],
    subpanels: [],
    flags: [],
    ...fields,
  };
}

function paper(id: string, fields: Partial<LibraryPaper> = {}): LibraryPaper {
  return {
    id,
    hash: id,
    title: '',
    author: '',
    year: '',
    venue: '',
    collections: [],
    tags: [],
    items: [item(`${id}:first`)],
    ...fields,
  };
}

const indexed = [
  paper('first', {
    collections: [{ id: 'A', name: 'Reading' }],
    tags: ['methods', 'verbatim'],
    year: '2019',
    items: [item('fig'), item('tab', { kind: 'table' }), item('eq', { kind: 'equation' })],
  }),
  paper('second', { collections: [{ id: 'A', name: 'Reading' }], tags: ['methods'], year: '2022' }),
  paper('different-collection', {
    collections: [{ id: 'B', name: 'Reading' }],
    tags: ['methods', 'verbatim'],
    year: '2019',
    items: [item('other-eq', { kind: 'equation' })],
  }),
  paper('undated', { year: 'n.d.' }),
];

describe('cross-paper visual library', () => {
  it('intersects exact Zotero facets, inclusive years and visual kind without losing undated papers when unfiltered', () => {
    const results = filterLibrary(
      indexed,
      { ...filters, collection: 'A', tag: 'verbatim', from: 2019, to: 2019, kind: 'equation' },
      null,
    );
    expect(results.map(({ paper, hits }) => [paper.id, hits.map(({ item }) => item.id)])).toEqual([
      ['first', ['eq']],
    ]);
    expect(
      filterLibrary(indexed, { ...filters, from: 2022 }, null).map(({ paper }) => paper.id),
    ).toEqual(['second']);
    expect(
      filterLibrary(indexed, { ...filters, to: 2019 }, null).map(({ paper }) => paper.id),
    ).toEqual(['first', 'different-collection']);
    expect(filterLibrary(indexed, { ...filters, from: 2022, to: 2019 }, null)).toEqual([]);
    expect(filterLibrary(indexed, filters, null).map(({ paper }) => paper.id)).toContain('undated');
    expect(libraryFacets(indexed)).toEqual({
      collections: [
        ['A', 'Reading'],
        ['B', 'Reading'],
      ],
      tags: ['methods', 'verbatim'],
      years: [2019, 2022],
    });
  });

  it('matches terms across the title, caption, footnote and a discussion sentence of the same visual', () => {
    const note = 'Values are normalized before comparison.';
    const caption = `${'Background information. '.repeat(16)}Approximation from the control group.`;
    const sentence = 'The result was inconclusive when the sample was small.';
    const correct = item('match', {
      caption,
      footnotes: [note],
      mentions: [
        { pageIndex: 6, boxes: [], text: 'Fig. 1', context: 'Not the matching prose.', sentence },
      ],
    });
    const paperA = paper('a', {
      title: 'Velocity in a thin film',
      items: [correct, item('wrong', { caption })],
    });
    const paperB = paper('b', {
      title: 'Velocity in a thick film',
      items: [item('no-note', { caption, mentions: correct.mentions })],
    });
    const query = libraryQuery('VELOCITY approximation NORMALIZED inconclusive')!;
    const results = filterLibrary([paperA, paperB], filters, query);
    expect(results.map(({ paper, hits }) => [paper.id, hits.map(({ item }) => item.id)])).toEqual([
      ['a', ['match']],
    ]);
    const excerpts = libraryExcerpts(paperA, results[0].hits[0], query);
    expect(
      excerpts.map(({ field, parts }) => [
        field,
        parts.filter(({ marked }) => marked).map(({ text }) => text),
      ]),
    ).toEqual([
      ['title', ['Velocity']],
      ['caption', ['Approximation']],
      ['footnote', ['normalized']],
      ['discussion', ['inconclusive']],
    ]);
    expect(excerpts[1].parts.map(({ text }) => text).join('')).toMatch(
      /^….*Approximation from the control group\.$/u,
    );
    expect(excerpts[3].parts.map(({ text }) => text).join('')).toBe(sentence);
  });

  it('searches panel captions and legacy prose, treating punctuation literally', () => {
    const source = paper('a', {
      items: [
        item('panel', {
          subpanels: [{ label: '(b)', box: [0, 0, 20, 30], caption: 'A [C++] fragment' }],
          mentions: [
            { pageIndex: 0, boxes: [], text: '1b', context: 'A widespread legacy observation' },
          ],
        }),
      ],
    });
    const query = libraryQuery('[c++] widespread')!;
    const [result] = filterLibrary([source], filters, query);
    const excerpts = libraryExcerpts(result.paper, result.hits[0], query);
    expect(
      excerpts.map(({ field, parts }) => [field, parts.find(({ marked }) => marked)?.text]),
    ).toEqual([
      ['caption', '[C++]'],
      ['discussion', 'widespread'],
    ]);
    expect(filterLibrary([source], filters, libraryQuery('.*'))).toEqual([]);
  });

  it('keeps the entire matching term when the highlighted excerpt needs to extend', () => {
    const token = 'İ'.repeat(132);
    const source = paper('a', {
      items: [item('long', { caption: `Short context: ${token} more text.` })],
    });
    const query = libraryQuery(token)!;
    const [result] = filterLibrary([source], filters, query);
    const [excerpt] = libraryExcerpts(source, result.hits[0], query);
    expect(excerpt.parts).toContainEqual({ text: token, marked: true });
  });

  it('uses live paper metadata and omits separators for absent display fields', () => {
    const metadata = paper('a', {
      title: '  ',
      author: '  S. Chen ',
      venue: ' Journal of Examples ',
    });
    expect(paperTitle(metadata, 'Untitled paper')).toBe('Untitled paper');
    expect(paperDetails(metadata)).toBe('S. Chen · Journal of Examples');
    expect(paperDetails(paper('empty'))).toBe('');
    const updated = { ...metadata, title: 'New paper title', author: 'L. Liu', year: '2020' };
    expect(paperDetails(updated)).toBe('L. Liu · 2020 · Journal of Examples');
    expect(filterLibrary([metadata], filters, libraryQuery('new'))).toEqual([]);
    expect(filterLibrary([updated], filters, libraryQuery('new'))[0].paper.title).toBe(
      'New paper title',
    );
  });

  it('keeps equation cards compact without overlapping neighboring cards in either layout', () => {
    const source = paper('mixed', {
      items: [item('equation', { kind: 'equation' }), item('figure')],
    });
    const matches = filterLibrary([source], filters, null);
    for (const mode of ['waterfall', 'papers'] as const) {
      const layout = layoutLibrary(matches, mode, 400);
      const [equation, figure] = layout.lanes[0].tiles;
      expect(equation.previewHeight).toBe(figure.previewHeight);
      expect(figure.height - equation.height).toBe(34);
      expect(equation.top + equation.height).toBeLessThanOrEqual(figure.top);
    }
  });

  it('returns only near-screen waterfall tiles even for a deep library', () => {
    const papers = Array.from({ length: 160 }, (_, index) => paper(`paper-${index}`));
    const layout = layoutLibrary(filterLibrary(papers, filters, null), 'waterfall', 1280);
    const first = visibleLibraryTiles(
      layout,
      { left: 0, top: 0, width: 1280, height: 600 },
      0,
    ).tiles;
    const last = visibleLibraryTiles(
      layout,
      { left: 0, top: layout.height - 600, width: 1280, height: 600 },
      0,
    ).tiles;
    expect(first.map(({ paper }) => paper.id)).toContain('paper-0');
    expect(first.map(({ paper }) => paper.id)).not.toContain('paper-159');
    expect(last.map(({ paper }) => paper.id)).toContain('paper-159');
    expect(last.map(({ paper }) => paper.id)).not.toContain('paper-0');
  });

  it('virtualizes paper columns horizontally, without merging PDF copies by title', () => {
    const copies = Array.from({ length: 12 }, (_, index) =>
      paper(`copy-${index}`, { title: 'Same paper title' }),
    );
    const layout = layoutLibrary(filterLibrary(copies, filters, null), 'papers', 1280);
    const initial = visibleLibraryTiles(
      layout,
      { left: 0, top: 0, width: 1280, height: 600 },
      0,
    ).tiles;
    const scrolled = visibleLibraryTiles(
      layout,
      { left: layout.width - 1280, top: 0, width: 1280, height: 600 },
      0,
    ).tiles;
    expect(initial.map(({ paper }) => paper.id)).toEqual(['copy-0', 'copy-1', 'copy-2', 'copy-3']);
    expect(scrolled.map(({ paper }) => paper.id)).toEqual([
      'copy-8',
      'copy-9',
      'copy-10',
      'copy-11',
    ]);
  });
});
