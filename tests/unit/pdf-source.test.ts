import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { openPdfSource, pdfSourceFigurePages } from '../../src/toolkit/pdf-source';

afterEach(() => vi.unstubAllGlobals());
beforeEach(() => {
  vi.stubGlobal('Zotero', { getMainWindow: () => ({ Function }) });
  vi.stubGlobal('Components', {
    utils: { cloneInto: (value: unknown) => value, waiveXrays: (value: object) => value },
  });
});
describe('headless host PDF geometry', () => {
  it('reads unrotated bounds while keeping offline geometry extraction independent of Reader', async () => {
    const destroy = vi.fn(async () => {});
    const cleanup = vi.fn(() => true);
    const getPage = vi.fn(async () => ({
      view: [10, 20, 610, 820],
      getTextContent: async () => ({ items: [], styles: {} }),
      getOperatorList: async () => ({ fnArray: [], argsArray: [] }),
      cleanup,
    }));
    const module = {
      GlobalWorkerOptions: { workerSrc: '' },
      OPS: {},
      getDocument: vi.fn(() => ({ promise: Promise.resolve({ numPages: 2, getPage }), destroy })),
    };
    const load = vi.fn(() => module);
    vi.stubGlobal('ChromeUtils', { importESModule: load });
    await expect(
      pdfSourceFigurePages(async () => new Uint8Array([1]), new AbortController().signal, 200),
    ).resolves.toEqual([
      { pageIndex: 0, viewBox: [10, 20, 610, 820], text: [], graphics: [] },
      { pageIndex: 1, viewBox: [10, 20, 610, 820], text: [], graphics: [] },
    ]);
    expect(load).toHaveBeenCalledWith('resource://zotero/reader/pdf/build/pdf.mjs', {
      global: 'current',
    });
    expect(getPage.mock.calls).toHaveLength(2);
    expect(cleanup).toHaveBeenCalledTimes(2);
    expect(destroy).toHaveBeenCalledOnce();
  });
  it('destroys a loading task on cancellation without publishing late geometry', async () => {
    const pending = Promise.withResolvers<{
        numPages: number;
        getPage: ReturnType<typeof vi.fn>;
      }>(),
      destroy = vi.fn(async () => {}),
      abort = new AbortController();
    const started = Promise.withResolvers<void>();
    vi.stubGlobal('ChromeUtils', {
      importESModule: () => ({
        GlobalWorkerOptions: {},
        getDocument: () => {
          started.resolve();
          return { promise: pending.promise, destroy };
        },
      }),
    });
    const task = pdfSourceFigurePages(async () => new Uint8Array([1]), abort.signal, 200);
    const rejected = expect(task).rejects.toThrow('cancelled');
    await started.promise;
    abort.abort();
    pending.resolve({ numPages: 1, getPage: vi.fn() });
    await rejected;
    expect(destroy).toHaveBeenCalledOnce();
  });
  it('rejects oversized PDFs before enumerating pages and still releases host resources', async () => {
    const getPage = vi.fn(),
      destroy = vi.fn(async () => {});
    vi.stubGlobal('ChromeUtils', {
      importESModule: () => ({
        GlobalWorkerOptions: {},
        getDocument: () => ({ promise: Promise.resolve({ numPages: 201, getPage }), destroy }),
      }),
    });
    await expect(
      pdfSourceFigurePages(async () => new Uint8Array([1]), new AbortController().signal, 200),
    ).rejects.toThrow('200');
    expect(getPage).not.toHaveBeenCalled();
    expect(destroy).toHaveBeenCalledOnce();
  });
  it('does not open a PDF after its source is retired during the byte read', async () => {
    const bytes = Promise.withResolvers<Uint8Array>();
    const started = Promise.withResolvers<void>();
    const getDocument = vi.fn();
    vi.stubGlobal('ChromeUtils', {
      importESModule: () => ({ GlobalWorkerOptions: {}, getDocument }),
    });
    let current = true;
    const extraction = pdfSourceFigurePages(
      () => {
        started.resolve();
        return bytes.promise;
      },
      new AbortController().signal,
      10,
      () => current,
    );
    const rejected = expect(extraction).rejects.toThrow('cancelled');
    await started.promise;
    current = false;
    bytes.resolve(new Uint8Array([1]));
    await rejected;
    expect(getDocument).not.toHaveBeenCalled();
  });

  it('retires waiting and future reads when the extraction owner destroys the source', async () => {
    const page = Promise.withResolvers<{ getTextContent(): Promise<unknown> }>();
    const destroy = vi.fn(async () => {});
    const getPage = vi.fn(() => page.promise);
    const getTextContent = vi.fn();
    vi.stubGlobal('ChromeUtils', {
      importESModule: () => ({
        GlobalWorkerOptions: {},
        getDocument: () => ({ promise: Promise.resolve({ numPages: 1, getPage }), destroy }),
      }),
    });
    const pdf = await openPdfSource(async () => new Uint8Array([1]), new AbortController().signal);
    const reading = pdf.readPage(0, () => true);
    const rejected = expect(reading).rejects.toThrow('retired');
    await pdf.destroy();
    page.resolve({ getTextContent });
    await rejected;
    await expect(pdf.readPage(0, () => true)).rejects.toThrow('retired');
    expect(getTextContent).not.toHaveBeenCalled();
    expect(getPage).toHaveBeenCalledOnce();
    expect(destroy).toHaveBeenCalledOnce();
  });
});
