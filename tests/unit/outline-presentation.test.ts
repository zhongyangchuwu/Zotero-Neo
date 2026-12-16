import { describe, expect, it } from 'vitest';

import { outlineEntryKind } from '../../src/modules/reader-navigation/outline-presentation';
import { captionCatalog } from '../../src/modules/reader-navigation/navigation';
import type { ReaderCaptionTarget } from '../../src/modules/reader-navigation/caption-targets';

describe('outlineEntryKind', () => {
  it('does not mistake ordinary titles for numbered Figure or Table targets', () => {
    for (const title of [
      'Table of Contents',
      'Tables of Results',
      'Figurative Language',
      'Figure caption without a number',
      '表格说明',
      '图示说明',
    ]) {
      expect(outlineEntryKind(title, 0)).toBe('section');
    }
  });

  it('classifies explicit figure and table captions before heading or hierarchy hints', () => {
    expect(outlineEntryKind('Fig. 2.1 Results', 1)).toBe('figure');
    expect(outlineEntryKind('Figure 4: Summary', 0)).toBe('figure');
    expect(outlineEntryKind('Table 3: Measurements', 0)).toBe('table');
    expect(outlineEntryKind('图三：实验结果', 0)).toBe('figure');
    expect(outlineEntryKind('表 2-1 数据', 2)).toBe('table');
  });

  it('classifies numbered and unnumbered native headings at every depth', () => {
    expect(outlineEntryKind('1 Introduction', 0)).toBe('section');
    expect(outlineEntryKind('1.2 Methods', 0)).toBe('subsection');
    expect(outlineEntryKind('Introduction', 0)).toBe('section');
    expect(outlineEntryKind('Related Work', 0)).toBe('section');
    expect(outlineEntryKind('Background', 1)).toBe('subsection');
    expect(outlineEntryKind('Abstract', 0)).toBe('section');
  });

  it('excludes empty and invalid native titles', () => {
    expect(outlineEntryKind('', 0)).toBeNull();
    expect(outlineEntryKind('  \t ', 0)).toBeNull();
    expect(outlineEntryKind('— · §', 0)).toBeNull();
  });
});

it('lists authored-only, detected-only and overlapping captions once per figure or table per page', () => {
  const location = (pageIndex: number, top: number) => ({
    position: { pageIndex, rects: [[0, top, 10, top]] },
  });
  const authoredOnly = location(3, 40);
  const supplement = location(4, 10);
  const outline = [
    {
      title: 'List of figures',
      expanded: false,
      items: [
        { title: 'Fig. 1', location: location(1, 20) },
        { title: 'Figure 3: Bookmark only', location: authoredOnly },
        { title: 'Figure 4: Without destination' },
      ],
    },
    { title: 'Figure 1: Supplement', location: supplement },
  ];
  const detected = [
    {
      kind: 'figure',
      label: '1',
      title: 'Figure 1: Full caption',
      location: location(1, 70),
      association: 'geometry',
    },
    { kind: 'figure', label: '2', title: 'Figure 2: Detection only', location: location(2, 20) },
    { kind: 'table', label: '1', title: 'Table 1: Not a duplicate', location: location(1, 30) },
  ] satisfies ReaderCaptionTarget[];
  expect(captionCatalog(outline, detected).map(({ title, location }) => [title, location])).toEqual(
    [
      ['Figure 1: Full caption', detected[0]!.location],
      ['Table 1: Not a duplicate', detected[2]!.location],
      ['Figure 2: Detection only', detected[1]!.location],
      ['Figure 3: Bookmark only', authoredOnly],
      ['Figure 1: Supplement', supplement],
    ],
  );
  expect(captionCatalog(outline, []).map(({ title }) => title)).toEqual([
    'Fig. 1',
    'Figure 3: Bookmark only',
    'Figure 1: Supplement',
  ]);
});
