import { expect, test } from '@playwright/test';

function fixturePdf() {
  const first = '10 10 10 10 re f\nBT /F1 16 Tf 20 40 Td (Borrowed page) Tj ET\n';
  const second = 'BT /F1 16 Tf 20 40 Td (Host still alive) Tj ET\n';
  const stream = (content) => `<< /Length ${content.length} >>\nstream\n${content}endstream`;
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 /MediaBox [0 0 120 80] /Resources << /Font << /F1 5 0 R >> >> >>',
    '<< /Type /Page /Parent 2 0 R /Contents 6 0 R >>',
    '<< /Type /Page /Parent 2 0 R /Contents 7 0 R >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    stream(first),
    stream(second),
  ];
  let pdf = '%PDF-1.4\n';
  const offsets = ['0000000000 65535 f \n'];
  for (const [index, object] of objects.entries()) {
    offsets.push(`${String(pdf.length).padStart(10, '0')} 00000 n \n`);
    pdf += `${index + 1} 0 obj\n${object}\nendobj\n`;
  }
  return `${pdf}xref\n0 ${offsets.length}\n${offsets.join('')}trailer\n<< /Size ${offsets.length} /Root 1 0 R >>\nstartxref\n${pdf.length}\n%%EOF\n`;
}

test('a borrowed PDF releases its own work without closing the viewer PDF', async ({ page }) => {
  test.setTimeout(15_000);
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.route('**/borrow-pdf-test', (route) =>
    route.fulfill({ contentType: 'text/html', body: '<!doctype html><title>Borrow PDF</title>' }),
  );
  await page.goto('/borrow-pdf-test');

  const result = await page.evaluate(async (fixture) => {
    const [{ getDocument, GlobalWorkerOptions }, { borrowPdf }] = await Promise.all([
      import('/node_modules/pdfjs-dist/build/pdf.mjs'),
      import('/borrow-pdf.ts'),
    ]);
    GlobalWorkerOptions.workerSrc = '/node_modules/pdfjs-dist/build/pdf.worker.min.mjs';
    const loading = getDocument({
      data: new TextEncoder().encode(fixture),
      standardFontDataUrl: new URL('/pdfjs/standard_fonts/', location.href).href,
    });
    const scope = new AbortController();
    try {
      const doc = await loading.promise;
      const borrowed = borrowPdf(doc, scope.signal);
      const info = await borrowed.info(0);
      await borrowed.info(1);
      const crop = [10, 10, 20, 20];
      const projected = await borrowed.project(0, crop);
      const roundTrip = await borrowed.unproject(0, projected);
      const text = (await borrowed.text(0)).map(({ text }) => text).join(' ');
      const first = await borrowed.render(0, crop, 2, { dpr: 1 });
      const firstContext = first.getContext('2d');
      firstContext.fillStyle = 'red';
      firstContext.fillRect(0, 0, first.width, first.height);
      const cachedCopy = await borrowed.render(0, crop, 2, { dpr: 1 });

      const hostPage = await doc.getPage(1);
      const { promise: paused, resolve: pause } = Promise.withResolvers();
      const render = hostPage.render.bind(hostPage);
      let cancelledCanvas;
      // Park the actual PDF.js render so the source must cancel it to settle.
      hostPage.render = (parameters) => {
        const task = render(parameters);
        cancelledCanvas = parameters.canvas;
        task.onContinue = () => pause();
        return task;
      };
      const pendingRender = borrowed.render(0, crop, 3, { dpr: 1 }).then(
        () => 'completed',
        (error) => error.name,
      );
      await paused;
      delete hostPage.render;

      const viewport = hostPage.getViewport({ scale: 1 });
      const hostCanvas = document.createElement('canvas');
      hostCanvas.width = viewport.width;
      hostCanvas.height = viewport.height;
      const hostRender = hostPage.render({ canvas: hostCanvas, viewport }).promise.then(
        () => 'completed',
        (error) => error.name,
      );
      const pendingText = borrowed.text(1).then(
        () => 'completed',
        (error) => error.name,
      );
      // The second page is in memory. Let its text stream start without waiting
      // for a worker message that could complete it.
      for (let i = 0; i < 20; i++) {
        if (borrowed.stats.activeTextReads) break;
        await Promise.resolve();
      }
      const active = borrowed.stats;
      scope.abort();
      await borrowed.destroy();
      const closed = borrowed.stats;
      const renderResult = await pendingRender;
      const textResult = await pendingText;
      const afterClose = await borrowed.info(0).then(
        () => 'completed',
        (error) => error.name,
      );

      const hostResult = await hostRender;
      const hostText = (await (await doc.getPage(2)).getTextContent()).items
        .map(({ str }) => str)
        .filter(Boolean)
        .join(' ');
      return {
        info,
        projected,
        roundTrip,
        text,
        cachedSize: [cachedCopy.width, cachedCopy.height],
        cachedPixel: Array.from(cachedCopy.getContext('2d').getImageData(8, 8, 1, 1).data),
        active,
        cancelledSize: [cancelledCanvas.width, cancelledCanvas.height],
        closed,
        renderResult,
        textResult,
        afterClose,
        hostText,
        hostResult,
        hostPixel: Array.from(hostCanvas.getContext('2d').getImageData(15, 65, 1, 1).data),
      };
    } finally {
      scope.abort();
      await loading.destroy();
    }
  }, fixturePdf());
  expect(errors).toEqual([]);

  expect(result).toEqual({
    info: { pageIndex: 0, box: [0, 0, 120, 80], rotation: 0 },
    projected: [10, 60, 20, 70],
    roundTrip: [10, 10, 20, 20],
    text: 'Borrowed page',
    cachedSize: [20, 20],
    cachedPixel: [0, 0, 0, 255],
    cancelledSize: [0, 0],
    active: {
      cacheEntries: 1,
      cachedPixels: 400,
      activeRenders: 1,
      activeTextReads: 1,
      pages: 2,
      closed: false,
    },
    closed: {
      cacheEntries: 0,
      cachedPixels: 0,
      activeRenders: 0,
      activeTextReads: 0,
      pages: 0,
      closed: true,
    },
    renderResult: 'AbortError',
    textResult: 'AbortError',
    hostResult: 'completed',
    afterClose: 'AbortError',
    hostText: 'Host still alive',
    hostPixel: [0, 0, 0, 255],
  });
});
