import { describe, expect, it } from 'vitest';
import { DetectionPreview } from '../../packages/reader-ui/detection-preview';
import { adaptDetection, Overrides, type PageInfo } from '../../packages/reader-ui/model';
import { documentPort } from '../../packages/reader-ui/native-port';
import type { PdfTextRun } from '../../packages/reader-ui/pdf-source';
import type { PaperDispatch, PaperProgress } from '../../src/core/paper-port';

const hash = 'a'.repeat(64);
const pages: PageInfo[] = [
  { pageIndex: 0, box: [-10, 20, 90, 220], rotation: 90, userUnit: 2 },
  { pageIndex: 1, box: [20, -30, 140, 170], rotation: 270, userUnit: 1.25 },
];
const figure = {
  id: 'fig-2',
  kind: 'figure',
  label: 'Figure 2',
  page: 1,
  subjectBox: [20, 60, 120, 180],
  captionBox: [20, 182, 120, 200],
  captionText: 'Figure 2. Main result.',
  footnoteBoxes: [[24, 220, 100, 246]],
  footnoteText: 'Wrapped first line.\nContinuation.',
  subpanels: [{ label: '(a)', box: [30, 80, 60, 100], captionText: 'Control' }],
  mentions: [
    {
      page: 2,
      matchBox: [5, 10, 25, 35],
      matchText: 'Fig. 2a',
      contextSentence: 'The control agrees with Fig. 2a.',
    },
  ],
  confidence: 0.94,
  flags: [],
};
const engineIndex = {
  schemaVersion: '1.0',
  engineVersion: 'v4.1',
  docHash: hash,
  pages: [
    { page: 1, width: 200, height: 400, rotation: 90 },
    { page: 2, width: 150, height: 250, rotation: 270 },
  ],
  items: [figure],
};

function textRun(text: string): PdfTextRun {
  return {
    text,
    box: [20, 185, 20 + text.length * 4, 195],
    baseline: [20, 20, 20 + text.length * 4, 20],
    height: 10,
    hasEOL: true,
    range: (start, end) => [20 + start * 4, 185, 20 + end * 4, 195],
  };
}

describe('reader UI detector geometry', () => {
  it('keeps empty v4.3 reference lists and preserves exact Chinese matches with their geometry', () => {
    const equation = {
      ...figure,
      id: 'eq-2',
      kind: 'equation',
      label: '式 (2)',
      captionBox: null,
      captionText: '',
      flags: ['missing-caption'],
      subpanels: [],
      mentions: [],
    };
    const cited = {
      ...equation,
      id: 'eq-4',
      label: '式 (4)',
      mentions: [{ ...figure.mentions[0], matchText: '公式 (4)', contextSentence: '见公式 (4)。' }],
    };
    const data = { ...engineIndex, engineVersion: '4.3.0', items: [equation, cited] };
    const { index, missingMentions } = adaptDetection(data, hash, pages);
    expect([...missingMentions]).toEqual([]);
    expect(index.items[0]).toMatchObject({
      kind: 'equation',
      subjectBox: [0, 130, 50, 190],
      flags: [],
      mentions: [],
    });
    expect(index.items[1].mentions).toEqual([
      {
        pageIndex: 1,
        boxes: [[24, 142, 40, 162]],
        text: '公式 (4)',
        context: '见公式 (4)。',
        sentence: '见公式 (4)。',
      },
    ]);
  });

  it('translates a legacy native edit by caption identity when the raw index has a new ID', async () => {
    const { index, mode } = adaptDetection({ ...engineIndex, engineVersion: '4.3.0' }, hash, pages);
    expect(mode).toBe('precise');
    const legacy = 'figure:0:2:0';
    const subjectBox = [3, 131, 53, 191];
    const overrideFile = {
      version: 1,
      docHash: hash,
      entries: [{ id: legacy, history: [{ ...index.items[0], id: legacy, subjectBox }] }],
    };
    const json = {
      read: async () => overrideFile,
      write: async () => {
        throw new Error('An upgrade must not write override history');
      },
    };
    const overrides = new Overrides(index, json);
    await overrides.load();
    expect(overrides.items.map(({ id, subjectBox }) => ({ id, subjectBox }))).toEqual([
      { id: 'fig-2', subjectBox },
    ]);
  });

  it('recovers references only when a legacy visual omitted the mention list', () => {
    const { mentions: _mentions, ...raw } = figure;
    const data = {
      ...engineIndex,
      items: [
        { ...raw, id: 'eq-2', label: '(2)', kind: 'equation' },
        { ...figure, mentions: [] },
      ],
    };
    const { missingMentions } = adaptDetection(data, hash, pages);
    expect([...missingMentions]).toEqual(['eq-2']);
  });

  it('converts rotated CropBox-relative v4.1 geometry and references into unrotated PDF coordinates', () => {
    const { index } = adaptDetection(engineIndex, hash, pages);
    expect(index.items[0]).toMatchObject({
      id: 'fig-2',
      pageIndex: 0,
      subjectBox: [0, 130, 50, 190],
      captionBox: [0, 120, 50, 129],
      caption: 'Figure 2. Main result.',
      footnoteBoxes: [[2, 97, 40, 110]],
      footnotes: ['Wrapped first line.\nContinuation.'],
      subpanels: [{ label: '(a)', box: [5, 170, 20, 180], caption: 'Control' }],
      mentions: [
        {
          pageIndex: 1,
          boxes: [[24, 142, 40, 162]],
          text: 'Fig. 2a',
          context: 'The control agrees with Fig. 2a.',
        },
      ],
    });
    expect(figure.subjectBox).toEqual([20, 60, 120, 180]);
    expect(() =>
      adaptDetection(
        { ...engineIndex, pages: [{ ...engineIndex.pages[0], width: 400 }, engineIndex.pages[1]] },
        hash,
        pages,
      ),
    ).toThrow('page geometry');
  });

  it('keeps absolute legacy cache coordinates, and reapplies stored edits by stable v4.1 item ID', async () => {
    const oldCache = {
      version: 1,
      docHash: hash,
      pages: pages.map(({ pageIndex, box, rotation }) => ({ pageIndex, box, rotation })),
      items: [
        {
          id: 'legacy',
          kind: 'figure',
          label: '2',
          pageIndex: 0,
          subjectBox: [0, 130, 50, 190],
          captionBox: null,
          caption: '',
          footnoteBoxes: [],
          footnotes: [],
          subpanels: [],
          mentions: [],
          flags: [],
        },
      ],
    };
    expect(adaptDetection(oldCache, hash, pages).index.items[0]).toEqual(oldCache.items[0]);

    const { index } = adaptDetection(engineIndex, hash, pages);
    const files = new Map<string, unknown>();
    const json = {
      read: async (key: string) => files.get(key),
      async write(key: string, value: unknown) {
        files.set(key, value);
      },
    };
    const overrides = new Overrides(index, json);
    await overrides.apply([{ id: 'fig-2', item: null }]);
    const fresh = adaptDetection(engineIndex, hash, pages).index;
    const reloaded = new Overrides(fresh, json);
    await reloaded.load();
    expect(reloaded.items).toEqual([]);
    await reloaded.undo(['fig-2']);
    expect(reloaded.items[0].subjectBox).toEqual([0, 130, 50, 190]);
  });
});

describe('reader UI progressive detections', () => {
  it('replaces a page delta and links the latest known figure on another visible PDF page', async () => {
    const oldText = Promise.withResolvers<readonly PdfTextRun[]>();
    const newText = Promise.withResolvers<readonly PdfTextRun[]>();
    const secondRead = Promise.withResolvers<number>();
    const references = Promise.withResolvers<void>();
    let reads = 0;
    const preview = new DetectionPreview(
      {
        async text(page) {
          if (++reads === 1) return oldText.promise;
          secondRead.resolve(page);
          return newText.promise;
        },
      },
      references.resolve,
    );
    preview.prioritize([0]);
    const later = { ...figure, id: 'fig-1', label: 'Figure 1', page: 2, mentions: [] };
    preview.append(pages[1], [later]);
    const next = { ...figure, page: 2, mentions: [] };
    preview.append(pages[1], [next]);
    const provisional = preview.items[0];
    expect(preview.items.map(({ id }) => id)).toEqual(['fig-2']);

    oldText.resolve([textRun('See Fig. 1 for details.')]);
    expect(await secondRead.promise).toBe(0);
    expect(provisional.mentions).toEqual([]);
    newText.resolve([textRun('See Fig. 2 for details.')]);
    await references.promise;
    expect(provisional.mentions).toMatchObject([
      { pageIndex: 0, boxes: [[36, 185, 60, 195]], text: 'Fig. 2' },
    ]);

    preview.close();
    const { index } = adaptDetection(engineIndex, hash, pages);
    expect(index.items[0].mentions.map(({ text }) => text)).toEqual(['Fig. 2a']);
  });

  it('discards an in-flight citation scan when the preview closes', async () => {
    const text = Promise.withResolvers<readonly PdfTextRun[]>();
    let updates = 0;
    const preview = new DetectionPreview({ text: () => text.promise }, () => updates++);
    preview.prioritize([1]);
    preview.append(pages[0], [{ ...figure, mentions: [] }]);
    const item = preview.items[0];
    preview.close();
    const nextReferences = Promise.withResolvers<void>();
    const fresh = new DetectionPreview({ text: () => text.promise }, nextReferences.resolve);
    fresh.prioritize([1]);
    fresh.append(pages[0], [{ ...figure, mentions: [] }]);
    text.resolve([textRun('A follow-up to Fig. 2.')]);
    await nextReferences.promise;
    fresh.close();
    expect(item.mentions).toEqual([]);
    expect(updates).toBe(0);
  });
});

describe('reader UI native detection transport', () => {
  it('cancels the running ID, ignores late messages, and accepts a fresh run', async () => {
    const commands: Parameters<PaperDispatch>[] = [];
    const updates: PaperProgress[] = [];
    const reader = new AbortController();
    const attempt = new AbortController();
    const port = documentPort((...command) => commands.push(command), reader.signal);
    const progress = { phase: 'indexing', page: 1, totalPages: 2, partialItems: [] };
    const first = port.detect('precise', attempt.signal, (update) => updates.push(update));
    const id = commands[0][0];
    expect(commands[0]).toEqual([id, 'detect', 'precise', '']);
    port.receive(id, 'chunk', JSON.stringify(progress));
    attempt.abort();
    port.receive(id, 'chunk', JSON.stringify({ ...progress, page: 2 }));
    port.receive(id, 'ok', JSON.stringify(engineIndex));
    await expect(first).rejects.toMatchObject({ name: 'AbortError' });
    expect(updates).toEqual([progress]);
    expect(commands[1]).toEqual([id, 'cancel', '', '']);

    const fallback = port.detect('quick', reader.signal, (update) => updates.push(update));
    const fresh = commands[2][0];
    expect(fresh).not.toBe(id);
    expect(commands[2]).toEqual([fresh, 'detect', 'quick', '']);
    const quick = { ...engineIndex, mode: 'quick', engineVersion: 'quick-1', items: [] };
    port.receive(fresh, 'ok', JSON.stringify(quick));
    await expect(fallback).resolves.toEqual(quick);
  });

  it('sends cancellation for a request still running when the reader closes', async () => {
    const commands: Parameters<PaperDispatch>[] = [];
    const reader = new AbortController();
    const port = documentPort((...command) => commands.push(command), reader.signal);
    const updates: PaperProgress[] = [];
    const task = port.detect('precise', new AbortController().signal, (update) =>
      updates.push(update),
    );
    reader.abort();
    const id = commands[0][0];
    port.receive(id, 'chunk', '{"phase":"indexing","page":1,"totalPages":2,"partialItems":[]}');
    await expect(task).rejects.toMatchObject({ name: 'AbortError' });
    expect(commands[1]).toEqual([id, 'cancel', '', '']);
    expect(updates).toEqual([]);
  });

  it('requests fresh model status and exposes a typed invalid-asset error for the download choice', async () => {
    let installed = false;
    let openedSettings = false;
    const port = documentPort((id, operation) => {
      switch (operation) {
        case 'model-status':
          port.receive(id, 'ok', String(installed));
          break;
        case 'model-preferences':
          openedSettings = true;
          port.receive(id, 'ok', 'null');
          break;
        case 'detect':
          port.receive(id, 'error', 'invalid');
          break;
      }
    }, new AbortController().signal);
    await expect(port.modelInstalled()).resolves.toBe(false);
    await port.openModelPreferences();
    expect(openedSettings).toBe(true);
    installed = true;
    await expect(port.modelInstalled()).resolves.toBe(true);
    await expect(
      port.detect('precise', new AbortController().signal, () => {}),
    ).rejects.toMatchObject({
      code: 'invalid',
    });
  });
});
