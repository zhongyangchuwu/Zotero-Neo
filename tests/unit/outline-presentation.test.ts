import { describe, expect, it } from 'vitest';

import {
  authoredCaptionKeys,
  captionOutlineKey,
  outlineEntryKind,
} from '../../src/modules/reader-navigation/outline-presentation';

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

it('matches authored caption destinations, not group headings or same-numbered objects elsewhere', () => {
  const linked = (title: string, pageIndex: number) => ({
    title,
    location: { position: { pageIndex, rects: [] } },
  });
  const keys = authoredCaptionKeys([
    {
      title: 'List of figures',
      expanded: false,
      items: [linked('Fig. 2: Results', 3), { title: 'Figure 4' }, linked('图 3', 7)],
    },
    linked('Table 2: Measurements', 6),
  ]);
  expect(keys.has(captionOutlineKey({ kind: 'figure', label: '2' }, 3))).toBe(true);
  expect(keys.has(captionOutlineKey({ kind: 'table', label: '2' }, 3))).toBe(false);
  expect(keys.has(captionOutlineKey({ kind: 'figure', label: '2' }, 6))).toBe(false);
  expect(keys.has(captionOutlineKey({ kind: 'figure', label: '3' }, 7))).toBe(true);
  expect([...keys].some((key) => key.endsWith(':4'))).toBe(false);
});
