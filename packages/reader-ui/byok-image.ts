import type { Box } from './model.ts';
import type { PdfSource } from './pdf.ts';
import { ByokError, PNG_PREFIX } from './byok-provider.ts';

export const MAX_PNG_EDGE = 1600;
// Limit the wire representation, including base64 expansion, not just the PNG Blob.
export const MAX_ENCODED_PNG_BYTES = 2 * 1024 * 1024;

export type ByokPng = {
  image: string;
  width: number;
  height: number;
  pngBytes: number;
  encodedBytes: number;
};

export async function preparePreviewPng(
  render: (longEdge: number) => Promise<Blob>,
  signal: AbortSignal,
): Promise<ByokPng> {
  const maxEdge = 2048;
  for (const longEdge of [maxEdge, 1536, 1024]) {
    signal.throwIfAborted();
    const blob = await render(longEdge);
    signal.throwIfAborted();
    const encodedBytes = PNG_PREFIX.length + 4 * Math.ceil(blob.size / 3);
    if (encodedBytes > MAX_ENCODED_PNG_BYTES) continue;
    if (blob.type !== 'image/png' || blob.size < 24)
      throw new ByokError('Could not prepare a PNG for this equation.');
    // Read dimensions from IHDR without allocating pixels or producing a second image.
    const header = new DataView(await blob.slice(0, 24).arrayBuffer());
    if (
      header.getUint32(0) !== 0x89504e47 ||
      header.getUint32(4) !== 0x0d0a1a0a ||
      header.getUint32(8) !== 13 ||
      header.getUint32(12) !== 0x49484452
    )
      throw new ByokError('Could not prepare a PNG for this equation.');
    const width = header.getUint32(16);
    const height = header.getUint32(20);
    if (!width || !height || Math.max(width, height) > maxEdge)
      throw new ByokError('The PNG dimensions exceed the provider preview limit.');
    const image = await dataUrl(blob, signal);
    if (image.length === encodedBytes)
      return { image, width, height, pngBytes: blob.size, encodedBytes };
    throw new ByokError('Could not prepare a PNG for this equation.');
  }
  throw new ByokError('Could not prepare an equation PNG within the encoded size limit.');
}

function toPng(canvas: HTMLCanvasElement): Promise<Blob> {
  return new Promise((resolve, reject) => {
    canvas.toBlob((blob) => {
      if (blob?.size && blob.type === 'image/png') resolve(blob);
      else reject(new ByokError('Could not encode a PNG for this page.'));
    }, 'image/png');
  });
}

function dataUrl(blob: Blob, signal: AbortSignal): Promise<string> {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    const reader = new FileReader();
    const cancel = () => reader.abort();
    signal.addEventListener('abort', cancel, { once: true });
    const done = () => {
      signal.removeEventListener('abort', cancel);
      if (signal.aborted) {
        reject(signal.reason);
      } else if (typeof reader.result === 'string' && reader.result.startsWith(PNG_PREFIX)) {
        resolve(reader.result);
      } else {
        reject(new ByokError('Could not encode a PNG for this page.'));
      }
    };
    reader.addEventListener('loadend', done, { once: true });
    reader.readAsDataURL(blob);
  });
}

/** Pick a bounded scale before allocating any canvas, then measure the actual encoded payload. */
export async function preparePng(
  pdf: Pick<PdfSource, 'info' | 'project' | 'render'>,
  pageIndex: number,
  box: Box | null,
  signal: AbortSignal,
  resolution: 'standard' | 'long-edge' = 'standard',
) {
  const page = await pdf.info(pageIndex);
  const view = await pdf.project(pageIndex, page.box);
  const crop = box ? await pdf.project(pageIndex, box) : view;
  const cropWidth = Math.min(crop[2], view[2]) - Math.max(crop[0], view[0]);
  const cropHeight = Math.min(crop[3], view[3]) - Math.max(crop[1], view[1]);
  const edge = Math.max(cropWidth, cropHeight);
  if (!(cropWidth > 0 && cropHeight > 0 && Number.isFinite(edge)))
    throw new ByokError('The selected crop is outside the PDF page.');
  // Leave one pixel for viewport rounding in PdfSource.render().
  const boundedScale = (MAX_PNG_EDGE - 1) / edge;
  let scale = resolution === 'long-edge' ? boundedScale : Math.min(2, boundedScale);
  for (let attempt = 0; attempt < 5; attempt++) {
    signal.throwIfAborted();
    const canvas = await pdf.render(pageIndex, box, scale, { dpr: 1, signal });
    const { width, height } = canvas;
    let blob: Blob;
    try {
      signal.throwIfAborted();
      if (!width || !height || Math.max(width, height) > MAX_PNG_EDGE)
        throw new ByokError('The PNG dimensions exceed the provider preview limit.');
      blob = await toPng(canvas);
    } finally {
      canvas.width = canvas.height = 0;
    }
    signal.throwIfAborted();
    const encodedBytes = PNG_PREFIX.length + 4 * Math.ceil(blob.size / 3);
    if (encodedBytes <= MAX_ENCODED_PNG_BYTES) {
      const image = await dataUrl(blob, signal);
      signal.throwIfAborted();
      if (image.length === encodedBytes)
        return { image, width, height, pngBytes: blob.size, encodedBytes, view };
      throw new ByokError('Could not encode a PNG for this page.');
    }
    scale *= Math.min(0.75, 0.9 * Math.sqrt(MAX_ENCODED_PNG_BYTES / encodedBytes));
  }
  throw new ByokError('Could not prepare a PNG within the encoded size limit.');
}
