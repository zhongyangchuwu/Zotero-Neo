import type { PaperJumpPin, PaperPinRaster } from '../../src/core/paper-port.ts';
import type { Box } from './model.ts';
import type { PdfSource } from './pdf.ts';

/** Rasterizes this one region only; no foreign PDF proxy or DOM node enters the dock. */
export function detachedPinSource(
  page: NonNullable<PaperJumpPin['detachedPage']>,
  box: Box,
  raster: PaperPinRaster,
): Pick<PdfSource, 'project' | 'render'> {
  const unit = page.userUnit ?? 1;
  const quarterTurn = page.rotation % 180 !== 0;
  const x = (box[2] - box[0]) * unit;
  const y = (box[3] - box[1]) * unit;
  const width = quarterTurn ? y : x;
  const height = quarterTurn ? x : y;
  const origin: Box = [0, 0, width, height];
  const longEdge = Math.max(width, height);
  return {
    async project() {
      return origin;
    },
    async render(_page, _box, scale, { signal, dpr = window.devicePixelRatio || 1 } = {}) {
      signal?.throwIfAborted();
      const png = Promise.withResolvers<ArrayBuffer>();
      const cancel = () => {
        png.reject(signal?.reason);
        raster(0);
      };
      signal?.addEventListener('abort', cancel, { once: true });
      let bytes: ArrayBuffer;
      try {
        raster(longEdge * scale * dpr, (data) => {
          if (data) png.resolve(data);
          else png.reject(new Error('The source PDF could not be rendered.'));
        });
        bytes = await png.promise;
      } finally {
        signal?.removeEventListener('abort', cancel);
      }
      signal?.throwIfAborted();
      const image = await createImageBitmap(new Blob([bytes], { type: 'image/png' }));
      try {
        signal?.throwIfAborted();
        const canvas = document.createElement('canvas');
        const context = canvas.getContext('2d', { alpha: false });
        if (!context) throw new Error('A 2D canvas is required to display the PDF.');
        canvas.width = image.width;
        canvas.height = image.height;
        canvas.style.width = `${width * scale}px`;
        canvas.style.height = `${height * scale}px`;
        context.drawImage(image, 0, 0);
        return canvas;
      } finally {
        image.close();
      }
    },
  };
}
