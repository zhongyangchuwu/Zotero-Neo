import { strict as assert } from 'node:assert';
import { createRequire } from 'node:module';
import { ReaderFlash } from '../../src/modules/reader-selection/flash';
import { ReaderLocalLayout } from '../../src/reader/local-layout';
import type { PdfWindow, ReaderRuntime } from '../../src/reader/types';
import { ReaderViewLifecycle } from '../../src/toolkit/reader/view-lifecycle';
import type { Measure } from './measure';

// JSDOM supplies the DOM, not Gecko layout or PDF.js. Geometry and the PDF.js
// extraction boundary below are deterministic host inputs, not replacements for Neo's engines.
const loadModule = createRequire(`${process.cwd()}/package.json`);
const { JSDOM } = loadModule('jsdom') as {
  JSDOM: new (html: string) => { window: Window & typeof globalThis };
};

function makeTextWindow(): Window & typeof globalThis {
  const dom = new JSDOM('<!doctype html><div id="viewerContainer"></div>');
  const { document } = dom.window;
  const container = document.getElementById('viewerContainer')!;
  for (let page = 1; page <= 2; page++) {
    const element = document.createElement('div');
    element.className = 'page';
    element.dataset.pageNumber = String(page);
    const layer = document.createElement('div');
    layer.className = 'textLayer';
    for (let line = 0; line < 35; line++) {
      const span = document.createElement('span');
      span.textContent =
        line % 7 === 0
          ? `The neutron signal varies across experiment ${page} and observation ${line}.`
          : `A measured response and reference observation for page ${page} line ${line}.`;
      const top = 25 + line * 18;
      span.getBoundingClientRect = () => ({
        x: 30,
        y: top,
        left: 30,
        top,
        right: 600,
        bottom: top + 14,
        width: 570,
        height: 14,
        toJSON: () => ({}),
      });
      layer.appendChild(span);
    }
    element.appendChild(layer);
    container.appendChild(element);
  }
  const rangePrototype = Object.getPrototypeOf(document.createRange()) as Range;
  Object.defineProperty(rangePrototype, 'getBoundingClientRect', {
    configurable: true,
    value(this: Range) {
      return this.startContainer.parentElement?.getBoundingClientRect();
    },
  });
  Object.defineProperty(rangePrototype, 'getClientRects', {
    configurable: true,
    value(this: Range) {
      const span = this.startContainer.parentElement?.getBoundingClientRect();
      if (!span) return [];
      const left = span.left + this.startOffset * 7;
      const right = span.left + this.endOffset * 7;
      return [{ left, top: span.top, right, bottom: span.bottom }];
    },
  });
  return dom.window;
}

function pdfItem(str: string, x: number, bottom: number, width: number, size = 10) {
  return { str, width, fontName: 'f1', transform: [size, 0, 0, size, x, bottom + size * 0.2] };
}

function makePdfFixture(window: Window) {
  const counts = { text: 0, operators: 0, opened: 0, destroyed: 0 };
  const pages = Array.from({ length: 16 }, (_, index) => {
    const items = Array.from({ length: 14 }, (__, line) =>
      pdfItem(
        `Ordinary page ${index + 1} prose line ${line + 1} describes experimental observations.`,
        50,
        760 - line * 9,
        465,
        8,
      ),
    );
    const figure = index % 4 === 1;
    if (figure) {
      items.push(
        pdfItem(`Figure ${index + 1}: Reference and reconstructed observations.`, 50, 390, 500),
      );
      items.push(pdfItem('(a)', 60, 600, 20, 9), pdfItem('(b)', 380, 600, 20, 9));
    }
    return {
      view: [0, 0, 600, 800],
      getTextContent: async () => {
        counts.text++;
        return { items, styles: {} };
      },
      getOperatorList: async () => {
        counts.operators++;
        const panels = figure
          ? [
              [50, 420, 210, 620],
              [370, 420, 550, 620],
            ]
          : [];
        return { fnArray: panels.map(() => 1), argsArray: panels.map((bounds) => [2, [], bounds]) };
      },
      cleanup: () => true,
    };
  });
  const module = {
    OPS: { constructPath: 1, fill: 2 },
    GlobalWorkerOptions: { workerSrc: '' },
    getDocument: () => {
      counts.opened++;
      return {
        promise: Promise.resolve({
          numPages: pages.length,
          getPage: async (number: number) => {
            const page = pages[number - 1];
            if (!page) throw new Error(`Unexpected PDF page ${number}`);
            return page;
          },
        }),
        destroy: async () => {
          counts.destroyed++;
        },
      };
    },
  };
  const owner = {
    Function: function () {
      return () => module;
    },
  };
  const pdf = {
    numPages: pages.length,
    fingerprints: ['performance-pdf', null],
    getData: async () => new Uint8Array([12, 34]),
  };
  Reflect.set(window, 'PDFViewerApplication', {
    pdfDocument: pdf,
    pdfViewer: { _getVisiblePages: () => ({ views: [{ id: 1 }, { id: 2 }] }) },
  });
  const reader = {
    _window: owner,
    _internalReader: { _primaryView: { _iframeWindow: window } },
    itemID: 21,
  } as unknown as ReaderRuntime;
  return { reader, counts };
}

function lifecycleCycle(reader: ReaderRuntime, window: PdfWindow, scans: number): number {
  let ready = 0;
  let released = 0;
  let keys = 0;
  // Deliberately pass the host's opaque handle through the DOM timer port.
  let active = false;
  const timerWindow = {
    setInterval(callback: () => void, ms: number) {
      active = true;
      return setInterval(callback, ms);
    },
    clearInterval(id: number) {
      active = false;
      clearInterval(id);
    },
  } as unknown as PdfWindow;
  const lifecycle = new ReaderViewLifecycle({
    reader,
    timerWindow,
    onKeyDown: () => {
      keys++;
    },
    onKeyUp: () => {},
    onPointerDown: () => {},
    onBlur: () => {},
    onSelectionChange: () => {},
    onScroll: () => {},
    onResize: () => {},
    onReady: () => {
      ready++;
    },
    releaseView: () => {
      released++;
    },
    syncHostBridge: () => {},
  });
  lifecycle.start();
  for (let i = 0; i < scans; i++) lifecycle.sync();
  const event = new window.document.defaultView!.KeyboardEvent('keydown', {
    key: 'j',
    bubbles: true,
  });
  window.dispatchEvent(event);
  lifecycle.dispose();
  assert.equal(active, false, 'retired view still owns its polling timer');
  window.dispatchEvent(event);
  assert.equal(ready, 1);
  assert.equal(released, 1);
  assert.equal(keys, 1);
  return ready + released + keys;
}

export async function reading(measure: Measure): Promise<void> {
  const previousComponents = Object.getOwnPropertyDescriptor(globalThis, 'Components');
  Object.defineProperty(globalThis, 'Components', {
    configurable: true,
    value: {
      utils: {
        isDeadWrapper: () => false,
        cloneInto: (value: unknown) => value,
        waiveXrays: (value: unknown) => value,
      },
    },
  });
  const window = makeTextWindow();
  const pdfWindow = window as unknown as PdfWindow;
  const { reader, counts } = makePdfFixture(window);
  const warm = new ReaderLocalLayout(reader);
  try {
    const initial = await warm.figures();
    const captions = initial.filter((region) => region.kind === 'caption').length;
    const images = initial.filter((region) => region.kind === 'image').length;
    assert.equal(captions, 4);
    assert.equal(images, 8);
    assert.equal(counts.text, 16);
    assert.equal(counts.operators, 4);
    const initialChecksum = captions * 100 + images;
    const beforeWarm = { ...counts };
    assert.strictEqual(await warm.figures(), initial);
    assert.deepEqual(counts, beforeWarm);
    assert.equal(lifecycleCycle(reader, pdfWindow, 2), 3);

    await measure('reader.view.initialize', () => lifecycleCycle(reader, pdfWindow, 0));
    await measure('reader.view.repeated-teardown', () => {
      let checksum = 0;
      for (let i = 0; i < 20; i++) checksum += lifecycleCycle(reader, pdfWindow, 8);
      return checksum;
    });
    await measure('reader.figures.cold', async () => {
      const layout = new ReaderLocalLayout(reader);
      try {
        const regions = await layout.figures();
        const result =
          regions.filter((region) => region.kind === 'caption').length * 100 +
          regions.filter((region) => region.kind === 'image').length;
        assert.equal(result, initialChecksum);
        return result;
      } finally {
        layout.dispose();
      }
    });
    await measure('reader.figures.warm', async () => {
      const regions = await warm.figures();
      assert.strictEqual(regions, initial);
      return initialChecksum;
    });

    let activated = '';
    const flash = new ReaderFlash({
      isCurrent: (candidate) => candidate === pdfWindow,
      captureView: () => () => true,
      themeRoot: () => () => {},
      language: () => 'en',
      activate: (_intent, _view, target) => {
        activated = target.start.textNode.data.slice(target.start.offset, target.end.offset);
      },
      showStatus: (message) => {
        throw new Error(`Flash status: ${message}`);
      },
      debug: (message) => {
        throw new Error(message);
      },
    });
    const flashSequence = (): number => {
      activated = '';
      flash.open(pdfWindow, 'visual-start');
      assert(flash.isOpen);
      const input = window.document.querySelector<HTMLInputElement>(
        '[data-zotero-neo-flash-input="1"]',
      );
      if (!input) throw new Error('Flash input unavailable');
      input.value = 'neutr';
      input.dispatchEvent(new window.Event('input', { bubbles: true }));
      const first = window.document.querySelectorAll('[data-zotero-neo-flash-hint="1"]').length;
      input.value = 'neutron';
      input.dispatchEvent(new window.Event('input', { bubbles: true }));
      const second = window.document.querySelectorAll('[data-zotero-neo-flash-hint="1"]').length;
      assert.equal(first, 10);
      assert.equal(second, 10);
      flash.handleKey(
        new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }),
        pdfWindow,
      );
      assert.equal(activated, 'neutron');
      assert(!flash.isOpen);
      assert.equal(window.document.querySelector('[data-zotero-neo-flash-input="1"]'), null);
      return first * 100 + second + activated.length;
    };
    try {
      assert.equal(flashSequence(), 1017);
      await measure('reader.flash.visible-query-select', flashSequence);
    } finally {
      flash.dispose();
    }
  } finally {
    warm.dispose();
    window.close();
    if (previousComponents) Object.defineProperty(globalThis, 'Components', previousComponents);
    else Reflect.deleteProperty(globalThis, 'Components');
  }
}
