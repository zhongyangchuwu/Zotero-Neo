import { describe, expect, it } from 'vitest';
import { adaptDetection, Overrides } from '../../packages/reader-ui/model';
import { readOutput, resolveVisual, ThumbnailCache } from '../../src/core/visual-target';
import { validIndex } from '../../src/platform/paper-storage-shapes';

const hash = 'f'.repeat(64);
const source = {
  version: 1,
  docHash: hash,
  pages: [{ pageIndex: 0, rotation: 0, box: [0, 0, 300, 550] }],
  items: [
    {
      id: 'eq1',
      label: 'Equation (1)',
      kind: 'equation',
      pageIndex: 0,
      subjectBox: [0, 0, 200, 50],
      captionBox: [0, 60, 200, 80],
      caption: 'x = 2',
      footnoteBoxes: [],
      footnotes: [],
      mentions: [],
      flags: [],
      subpanels: [{ label: '(c)', box: [105, 0, 200, 50] }],
    },
  ],
};

describe('native export selection', () => {
  it('uses current crop geometry from the cache and never falls back to the whole item for a stale panel', async () => {
    expect(validIndex(source, hash)).toBe(true);
    const { index } = adaptDetection(source, hash, [
      { pageIndex: 0, rotation: 0, box: [0, 0, 300, 550] },
    ]);
    const edit = { ...source.items[0], subpanels: [{ label: '(c)', box: [125, 5, 190, 45] }] };
    const overrides = new Overrides(index, {
      async read() {
        return { version: 1, docHash: hash, entries: [{ id: 'eq1', history: [edit] }] };
      },
      async write() {
        throw new Error('Resolving a selection should not mutate the index.');
      },
    });
    await overrides.load();
    const paper = {
      id: 'p',
      hash,
      title: 'Example',
      venue: '',
      author: '',
      year: '',
      collections: [],
      tags: [],
      items: overrides.items,
    };
    const attachment = { paper, attachmentID: 17 };
    const target = resolveVisual(attachment, { item: 'eq1', panel: '(c)' });
    expect(target.item.kind).toBe('equation');
    expect(target.box).toEqual([125, 5, 190, 45]);
    expect(() => resolveVisual(attachment, { item: 'eq1', panel: '(a)' })).toThrow(/crop/);
    paper.items[0].subjectBox = null;
    expect(resolveVisual(attachment, { item: 'eq1' }).box).toEqual([0, 60, 200, 80]);
    expect(() => resolveVisual(attachment, { item: 'eq1' }, true)).toThrow(/crop/);
    expect(() => resolveVisual(attachment, { item: 'deleted' })).toThrow(/no longer available/);
  });

  it('rejects accidental duplicate note entries and bulk annotation requests', () => {
    const request = {
      mode: 'note',
      discussion: true,
      footnotes: false,
      entries: [{ item: 'eq1' }, { item: 'eq1' }],
    };
    expect(() => readOutput(JSON.stringify(request))).toThrow(/Duplicate/);
    request.mode = 'annotation';
    request.entries[1].item = 'different';
    expect(() => readOutput(JSON.stringify(request))).toThrow(/Invalid/);
  });
});

it('evicts the least recently viewed PNG by count and bytes without caching oversized pixels', () => {
  const cache = new ThumbnailCache(8, 2);
  const one = new Blob(['1']);
  const four = new Blob(['1234']);
  cache.put('a', one);
  cache.put('b', one);
  expect(cache.get('a')).toBe(one);
  cache.put('c', four);
  expect(cache.get('b')).toBeUndefined();
  cache.put('a', four);
  cache.put('d', one);
  expect(cache.get('c')).toBeUndefined();
  cache.put('large', new Blob(['123456789']));
  expect(cache.get('large')).toBeUndefined();
  expect(cache.get('a')).toBe(four);
  cache.clear();
  expect(cache.get('d')).toBeUndefined();
});
