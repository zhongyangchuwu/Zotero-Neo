import { PaperQueue } from '../core/paper-queue';

// A renderer may keep its PDF warm between visible crops. Another renderer or a
// scan has to retire that snapshot *before* reading the next attachment.
const documents = new PaperQueue();
let idle: (() => void) | undefined;

export function forgetPreview(release: () => void) {
  if (idle === release) idle = undefined;
}

export function withIndexPdf<T>(signal: AbortSignal, run: () => Promise<T>): Promise<T> {
  return withPdf(signal, undefined, run);
}

export function withPdf<T>(
  signal: AbortSignal,
  release: (() => void) | undefined,
  run: () => Promise<T>,
): Promise<T> {
  return documents.run(
    signal,
    () => {},
    async () => {
      if (idle !== release) idle?.();
      idle = release;
      return run();
    },
  );
}
