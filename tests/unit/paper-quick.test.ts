import { afterEach, describe, expect, it, vi } from 'vitest';
import { adaptDetection, Overrides } from '../../packages/reader-ui/model';
import { quickPaper } from '../../src/platform/paper-quick';
import { validIndex } from '../../src/platform/paper-storage-shapes';
import { openPdfSource, readQuickGeometry } from '../../src/toolkit/pdf-source';

const hash = 'a'.repeat(64);
const ops = { save: 1, transform: 2, paintImageXObject: 3, restore: 4 };
const spans = (...items: { str: string; transform: number[]; width: number }[]) => ({ items });
const line = (str: string, x: number, y: number, width: number) => ({
  str,
  transform: [10, 0, 0, 10, x, y],
  width,
});
const paint = {
  fnArray: [ops.save, ops.transform, ops.paintImageXObject, ops.restore],
  argsArray: [[], [250, 0, 0, 90, 108, 220], ['image', 40, 80], []],
};

afterEach(() => vi.unstubAllGlobals());

describe('native quick index', () => {
  it('does not ask for paint on a citation-only page and keeps caption-only results without inventing a box', async () => {
    const page = {
      view: [10, 20, 610, 820],
      rotate: 90,
      userUnit: 2,
      cleanup() {
        return true;
      },
    };
    const citationPaint = vi.fn(async () => paint);
    const imagePaint = vi.fn(async () => paint);
    const nativePages = [
      {
        ...page,
        getTextContent: async () => spans(line('We discuss Figure 2 in section 3.', 100, 200, 172)),
        getOperatorList: citationPaint,
      },
      {
        ...page,
        getTextContent: async () =>
          spans(
            line('Fig.', 100, 205, 17),
            line('2. Measurements.', 120, 205, 110),
            line('Table IV: Observations.', 100, 600, 142),
          ),
        getOperatorList: imagePaint,
      },
    ];
    vi.stubGlobal('Components', {
      utils: { cloneInto: (value: unknown) => value, waiveXrays: (value: object) => value },
    });
    const getDocument = vi.fn(() => ({
      destroy: async () => {},
      promise: Promise.resolve({
        numPages: 2,
        getPage: async (page: number) => nativePages[page - 1],
      }),
    }));
    vi.stubGlobal('ChromeUtils', {
      importESModule: () => ({ OPS: ops, GlobalWorkerOptions: {}, getDocument }),
    });
    const signal = new AbortController().signal;
    const source = await openPdfSource(
      async () => new Uint8Array([1]),
      signal,
      { Function } as unknown as Window,
      { useWasm: false },
    );
    try {
      const pageGeometry: unknown[] = [];
      const quick = await quickPaper({
        hash,
        source,
        signal,
        onPage: (info) => pageGeometry.push(info),
      });
      expect(pageGeometry).toEqual(
        [0, 1].map((pageIndex) => ({
          pageIndex,
          box: page.view,
          rotation: 90,
          userUnit: 2,
        })),
      );
      expect(getDocument).toHaveBeenCalledWith(expect.objectContaining({ useWasm: false }));
      expect(citationPaint).not.toHaveBeenCalled();
      expect(imagePaint).toHaveBeenCalledOnce();
      expect(quick).toMatchObject({
        schemaVersion: '1.0',
        mode: 'quick',
        engineVersion: 'quick-1',
      });
      expect(validIndex(quick, hash)).toBe(true);
      expect(validIndex({ ...quick, mode: 'precise' }, hash)).toBe(false);
      expect(validIndex({ ...quick, mode: 'precise', engineVersion: '4.3.0' }, hash)).toBe(false);
      expect(quick.pages[1]).toEqual({ page: 2, width: 1200, height: 1600, rotation: 90 });
      expect(quick.items.map((item) => item.id).sort()).toEqual(['fig-2', 'tab-4']);
      const actual = adaptDetection(
        quick,
        hash,
        nativePages.map(({ view, rotate, userUnit }, pageIndex) => ({
          pageIndex,
          box: view as [number, number, number, number],
          rotation: rotate,
          userUnit,
        })),
      );
      const figure = actual.index.items.find(({ kind }) => kind === 'figure')!;
      expect(figure.caption).toBe('Fig. 2. Measurements.');
      expect(figure.subjectBox?.[0]).toBeCloseTo(108, 0);
      expect(figure.subjectBox?.[3]).toBeCloseTo(310, 0);
      expect(actual.index.items.find(({ kind }) => kind === 'table')).toMatchObject({
        subjectBox: null,
        flags: ['missing-subject', 'needs-review'],
      });
    } finally {
      await source.destroy();
    }
  });

  it('checks cancellation after native text and never starts paint on a retired Reader', async () => {
    const text = Promise.withResolvers<unknown>();
    const getOperatorList = vi.fn(async () => paint);
    let current = true;
    const result = quickPaper({
      hash,
      signal: new AbortController().signal,
      current: () => current,
      source: {
        pageCount: 1,
        readQuickPage: (_page, check, needPainting) =>
          readQuickGeometry(
            {
              view: [0, 0, 612, 792],
              getTextContent: () => text.promise,
              getOperatorList,
            },
            ops,
            check,
            needPainting,
          ),
      },
    });
    current = false;
    text.resolve(spans(line('Figure 2. Measurements.', 100, 205, 130)));
    await expect(result).rejects.toThrow('cancelled');
    expect(getOperatorList).not.toHaveBeenCalled();
  });

  it('keeps a quick edit effective after an upgrade and leaves the persisted override bytes alone', async () => {
    const page = {
      pageIndex: 0,
      box: [0, 0, 612, 792] as [number, number, number, number],
      rotation: 0,
    };
    vi.stubGlobal('Components', { utils: { waiveXrays: (value: object) => value } });
    const raw = await quickPaper({
      hash,
      signal: new AbortController().signal,
      source: {
        pageCount: 1,
        readQuickPage: (_page, check, needPainting) =>
          readQuickGeometry(
            {
              view: page.box,
              getTextContent: async () => spans(line('Figure 2. Measurements.', 100, 205, 130)),
              getOperatorList: async () => paint,
            },
            ops,
            check,
            needPainting,
          ),
      },
    });
    const { index } = adaptDetection(raw, hash, [page]);
    const edited = {
      ...index.items[0],
      subjectBox: [100, 210, 360, 330] as [number, number, number, number],
    };
    let stored = '';
    const json = {
      read: async () => (stored ? JSON.parse(stored) : null),
      write: async (_key: string, data: unknown) => {
        stored = JSON.stringify(data);
      },
    };
    await new Overrides(index, json).apply([{ id: edited.id, item: edited }]);
    const beforeUpgrade = stored;
    const precise = adaptDetection(
      {
        ...raw,
        mode: 'precise',
        engineVersion: '4.3.0',
        items: [{ ...raw.items[0], id: 'fig-2', subjectBox: [99, 400, 400, 555] }],
      },
      hash,
      [page],
    );
    const effective = new Overrides(precise.index, json);
    await effective.load();
    expect(effective.items.map(({ id, subjectBox }) => ({ id, subjectBox }))).toEqual([
      { id: 'fig-2', subjectBox: [100, 210, 360, 330] },
    ]);
    expect(stored).toBe(beforeUpgrade);
    await effective.undo(['fig-2']);
    expect(effective.items[0].subjectBox).toEqual([99, 237, 400, 392]);
  });
});
