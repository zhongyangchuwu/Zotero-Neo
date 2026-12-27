import { afterEach, expect, it, vi } from 'vitest';
import type { PageInfo } from '../../packages/reader-ui/model';
import { VisualRenderer } from '../../src/platform/visual-renderer';

afterEach(() => vi.unstubAllGlobals());

it('resolves a closed PDF by library identity and refuses to rerender a replaced file', async () => {
  const scope = new AbortController();
  const files: Record<string, number> = { 'one.pdf': 1, 'two.pdf': 2 };
  const read = vi.fn(async (path: string) => Uint8Array.of(files[path]!));
  vi.stubGlobal('IOUtils', { stat: async () => ({ size: 1 }), read });
  const attachment = (id: number, path: string) => ({
    id,
    libraryID: 7,
    isPDFAttachment: () => true,
    getFilePathAsync: async () => path,
  });
  vi.stubGlobal('Zotero', {
    Items: {
      getAsync: async (id: number) => {
        if (id === 17) return attachment(id, 'one.pdf');
        if (id === 24) return attachment(id, 'two.pdf');
        return undefined;
      },
    },
  });
  const page: PageInfo = { pageIndex: 8, box: [0, 0, 640, 480], rotation: 90 };
  const pages = vi.fn();
  class Worker {
    onmessage?: (event: { data: { type: 'done'; value?: PageInfo | Blob } }) => void;
    #document = 0;
    postMessage(data: {
      type: 'open' | 'page' | 'render';
      bytes?: Uint8Array;
      pageIndex?: number;
    }) {
      let value: PageInfo | Blob | undefined;
      if (data.type === 'open') this.#document = data.bytes![0];
      else if (data.type === 'page') {
        pages(this.#document, data.pageIndex);
        value = { ...page, pageIndex: data.pageIndex! };
      } else value = new Blob([`PDF ${this.#document}`]);
      queueMicrotask(() => this.onmessage?.({ data: { type: 'done', value } }));
    }
    terminate() {}
  }
  const renderer = new VisualRenderer({
    crypto,
    AbortController,
    AbortSignal,
    Worker,
    setTimeout,
    clearTimeout,
  } as unknown as Window);
  try {
    await expect(renderer.locatePage(17, 9, 8, scope.signal)).rejects.toThrow(
      'no longer available',
    );
    expect(read).not.toHaveBeenCalled();

    const source = await renderer.locatePage(17, 7, 8, scope.signal);
    expect(source.page).toEqual(page);
    expect(pages.mock.calls).toEqual([[1, 8]]);
    const image = await renderer.render(17, source.hash, 8, page.box, 480, scope.signal);
    expect(await image.text()).toBe('PDF 1');

    await renderer.locatePage(24, 7, 0, scope.signal);
    files['one.pdf'] = 3;
    await expect(renderer.render(17, source.hash, 8, page.box, 480, scope.signal)).rejects.toThrow(
      'has changed',
    );
  } finally {
    renderer.destroy();
  }
});
